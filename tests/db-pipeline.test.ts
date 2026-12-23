import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import tls from "node:tls";
import test, { after, before } from "node:test";

// Stands in for Supabase's transaction-mode pooler. Every query is answered with
// no rows, a few milliseconds later. A query sent on a connection whose previous
// query is still unanswered never gets its answer, and neither does anything
// after it: supabase/supavisor#1239. Inside a transaction there is no such limit.
async function lossyPooler() {
  const dir = mkdtempSync(join(tmpdir(), "db-pipeline-"));
  const made = spawnSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
    "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
  ], { stdio: "pipe" });
  assert.equal(made.status, 0, String(made.stderr));
  const key = readFileSync(join(dir, "key.pem"), "utf8");
  const cert = readFileSync(join(dir, "cert.pem"), "utf8");
  rmSync(dir, { recursive: true, force: true });

  const message = (type: string, body = Buffer.alloc(0)) => {
    const head = Buffer.alloc(5);
    head.write(type, 0);
    head.writeInt32BE(4 + body.length, 1);
    return Buffer.concat([head, body]);
  };
  const int32 = (n: number) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
  const sockets = new Set<net.Socket>();
  const statements: { connection: number; text: string }[] = [];
  let connections = 0;

  function serve(client: tls.TLSSocket) {
    const id = ++connections;
    let buffer = Buffer.alloc(0);
    let started = false;
    let unanswered = 0;
    let inTransaction = false;
    let lost = false;
    let current = "";
    let parameters = 0;
    // Replies leave in the order the messages came; finishing a query takes 5 ms.
    let replies = Promise.resolve();

    const reply = (...messages: Buffer[]) => {
      if (!lost) replies = replies.then(() => { client.write(Buffer.concat(messages)); });
    };
    const begins = (text: string) => {
      current = text.trim();
      statements.push({ connection: id, text: current });
      if (unanswered > 0 && !inTransaction) lost = true;
    };
    const finish = () => {
      if (lost) return;
      const command = current.split(" ")[0].toUpperCase();
      unanswered++;
      replies = replies.then(() => delay(5)).then(() => {
        unanswered--;
        if (command === "BEGIN") inTransaction = true;
        if (command === "COMMIT" || command === "ROLLBACK") inTransaction = false;
        client.write(Buffer.concat([message("C", Buffer.from(`${command} 0\0`)), ready()]));
      });
    };
    const ready = () => message("Z", Buffer.from(inTransaction ? "T" : "I"));

    client.on("data", (data) => {
      buffer = Buffer.concat([buffer, data]);
      if (!started) {
        const length = buffer.readInt32BE(0);
        if (buffer.length < length) return;
        buffer = buffer.subarray(length);
        started = true;
        reply(message("R", int32(0)), ready());
      }
      while (buffer.length > 4) {
        const length = buffer.readInt32BE(1) + 1;
        if (buffer.length < length) return;
        const type = String.fromCharCode(buffer[0]);
        const body = buffer.subarray(5, length);
        buffer = buffer.subarray(length);
        if (type === "Q") {
          begins(body.toString("utf8", 0, body.length - 1));
          finish();
        } else if (type === "P") {
          const end = body.indexOf(0, 1);
          begins(body.toString("utf8", 1, end));
          parameters = body.readInt16BE(end + 1);
          reply(message("1"));
        } else if (type === "D") {
          const types = Array.from({ length: parameters }, () => int32(25));
          reply(message("t", Buffer.concat([Buffer.from([0, parameters]), ...types])), message("n"));
        } else if (type === "B") {
          reply(message("2"));
        } else if (type === "S") {
          finish();
        }
      }
    });
    client.on("error", () => {});
  }

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.once("data", () => {
      socket.write("S");
      serve(new tls.TLSSocket(socket, { isServer: true, key, cert }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `postgres://u:p@127.0.0.1:${(server.address() as net.AddressInfo).port}/d`,
    statements,
    connections: () => connections,
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

let pooler: Awaited<ReturnType<typeof lossyPooler>>;
let sql: NonNullable<ReturnType<typeof import("../lib/db").getSql>>;

before(async () => {
  pooler = await lossyPooler();
  process.env.DATABASE_URL = pooler.url;
  sql = (await import("../lib/db")).getSql()!;
  // The hang needs every connection open and in use, so open them all first.
  await Promise.all(fillPool());
});
after(async () => {
  await sql.end({ timeout: 0 });
  await pooler.close();
});

async function unansweredAfter(ms: number, work: Record<string, PromiseLike<unknown>>): Promise<string[]> {
  const waiting = new Set(Object.keys(work));
  const all = Promise.all(Object.entries(work).map(async ([name, query]) => { await query; waiting.delete(name); }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([all, new Promise((resolve) => { timer = setTimeout(resolve, ms); })]);
  clearTimeout(timer);
  return [...waiting];
}

// A query is sent once something awaits it; execute() sends it now, ahead of what the test starts next.
const fillPool = () => Array.from({ length: 15 }, (_, n) => sql`SELECT ${n}::int AS filler`.execute());

test("a query started right after one without parameters is answered when the pool is full", { timeout: 10_000 }, async () => {
  const filler = Promise.all(fillPool());
  const waiting = await unansweredAfter(2_000, {
    now: sql`SELECT now()`,
    entitlement: sql`SELECT ${"user"}::text AS entitlement`,
    count: sql.unsafe("SELECT 1"),
    items: sql`SELECT ${"user"}::text AS items`,
  });
  assert.deepEqual(waiting, []);
  await filler;
});

test("a transaction started while the pool is full runs on one connection and commits", { timeout: 10_000 }, async () => {
  pooler.statements.length = 0;
  const filler = Promise.all(fillPool());
  const now = sql`SELECT now()`.execute();
  const waiting = await unansweredAfter(2_000, {
    now,
    transaction: sql.begin(async (tx) => {
      await Promise.all([tx`SELECT 1 AS first_in_tx`, tx`SELECT ${2}::int AS second_in_tx`]);
    }),
  });
  assert.deepEqual(waiting, []);
  await filler;
  const begin = pooler.statements.find((s) => /^begin/i.test(s.text));
  const used = pooler.statements.filter((s) => /in_tx/.test(s.text)).map((s) => s.connection);
  assert.deepEqual(used, [begin?.connection, begin?.connection]);
  assert.ok(pooler.statements.some((s) => /^commit/i.test(s.text) && s.connection === begin?.connection));
});

test("the pool still runs 15 queries side by side", () => {
  assert.equal(pooler.connections(), 15);
});
