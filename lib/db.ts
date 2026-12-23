// Postgres connection for direct SQL — Supabase exposes a standard Postgres
// endpoint via the connection pooler. We use `postgres` (porsager/postgres)
// because it works in Node runtime without long-lived connections that don't
// suit serverless functions.

import postgres from "postgres";
import { oneQueryPerConnection } from "./db-pipeline";
import { dbSsl } from "./db-ssl";
import { watchTransactions, type TransactionWatch } from "./db-watch";

let cached: ReturnType<typeof postgres> | null = null;
let transactions: TransactionWatch | null = null;

export function getSql(): ReturnType<typeof postgres> | null {
  if (cached) return cached;
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  const pool = postgres(url, {
    // 15 connections per Fluid Compute worker. The /study/queue route
    // fans out 4 helpers in parallel, one of which itself fans out
    // internal counts — peak intra-request concurrency is ~7. At max=5
    // (the previous value) two simultaneous users would deadlock and
    // hit the 60s function timeout (504 in logs). Supabase's transaction-
    // mode pooler comfortably handles 15 per worker and we still stay
    // well under its global ceiling.
    max: 15,
    idle_timeout: 20,
    connect_timeout: 10,
    // Supabase requires TLS; dbSsl also checks the certificate (lib/db-ssl.ts).
    ssl: dbSsl(url),
    // Disable prepared statements — Supabase transaction-mode pooler doesn't
    // support them across requests.
    prepare: false,
    // Auto-parse JSONB (PG type 3802) and JSON (PG type 114). Without this,
    // postgres-js returns them as raw strings and `.map`/`.length` blow up
    // in places that expect already-parsed arrays/objects.
    types: {
      json: {
        to: 114,
        from: [114, 3802],
        serialize: JSON.stringify,
        parse: JSON.parse,
      },
    },
  });
  // Log long-held and long-waiting transactions (lib/db-watch.ts). The timer
  // never keeps a process alive, and only runs inside the Next server.
  transactions = watchTransactions(pool as unknown as Parameters<typeof watchTransactions>[0]);
  if (process.env.NEXT_RUNTIME) setInterval(() => transactions?.check(), 15_000).unref();
  cached = oneQueryPerConnection(pool);
  return cached;
}

/** Open transactions on this instance's pool, for diagnostics (/api/health). */
export function dbTransactionSummary(): Record<string, unknown> | null {
  return transactions?.summary() ?? null;
}

export const dbEnabled = () => Boolean(process.env.DATABASE_URL);
