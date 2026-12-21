// Explicitly supplied connection; never reads .env or writes to the database.
import postgres from "postgres";
import { dbSsl } from "../lib/db-ssl";
import { inspectSchema3History, schema3HistoryExitCode } from "../lib/scenes/schema3-history";

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is required; no connection was attempted");
    process.exitCode = 1;
    return;
  }
  let sql: ReturnType<typeof postgres> | undefined;
  try {
    sql = postgres(url, { ssl: dbSsl(url), prepare: false, max: 1, connect_timeout: 8, idle_timeout: 2 });
    const result = await inspectSchema3History(sql);
    console.log(JSON.stringify({ ...result, scope: "schema 3 rows and any metadata mismatches visible to this role; -1 means questions is not an array; target identity and visibility are not verified" }, null, 2));
    process.exitCode = schema3HistoryExitCode(result);
  } catch (error) {
    // Do not print URLs, credentials, database error text or server details.
    const code = (error as { code?: unknown })?.code;
    console.error("Read-only inspection failed", typeof code === "string" && /^[A-Z0-9_]{1,16}$/.test(code) ? code : "error");
    process.exitCode = 1;
  } finally {
    if (sql) {
      try { await sql.end({ timeout: 2 }); } catch { console.error("Connection close failed"); process.exitCode = 1; }
    }
  }
}
void main();
