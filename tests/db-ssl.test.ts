import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import tls from "node:tls";
import test from "node:test";
import postgres from "postgres";
import { dbSsl, SUPABASE_ROOT_CA } from "../lib/db-ssl";

// A self-signed certificate made for this run, so no private key lives in the repository.
function selfSigned(): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), "db-ssl-"));
  try {
    const made = spawnSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=db.example.supabase.co",
      "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
    ], { stdio: "pipe" });
    assert.equal(made.status, 0, String(made.stderr));
    return { key: readFileSync(join(dir, "key.pem"), "utf8"), cert: readFileSync(join(dir, "cert.pem"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// A Postgres ErrorResponse refusing the login (SQLSTATE 28P01).
function refuseLogin(): Buffer {
  const fields = Buffer.from("SFATAL\0VFATAL\0C28P01\0Mpassword authentication failed\0\0");
  const head = Buffer.alloc(5);
  head.write("E", 0);
  head.writeInt32BE(4 + fields.length, 1);
  return Buffer.concat([head, fields]);
}

// Answers Postgres's SSLRequest, counts the TLS handshakes that complete, and
// refuses the login that follows. A clear error ends the client's query; a bare
// hang-up makes postgres.js reconnect without end on Node 22.
async function fakeDatabase() {
  const { key, cert } = selfSigned();
  let handshakes = 0;
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => {
      socket.write("S");
      const secure = new tls.TLSSocket(socket, { isServer: true, key, cert });
      secure.on("secure", () => { handshakes++; });
      secure.once("data", () => secure.end(refuseLogin()));
      secure.on("error", () => socket.destroy());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    handshakes: () => handshakes,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// Connects to the fake database with the TLS settings dbSsl gives for `url`.
async function connect(port: number, url: string): Promise<unknown> {
  const sql = postgres({ host: "127.0.0.1", port, user: "u", password: "p", database: "d", ssl: dbSsl(url), connect_timeout: 3 });
  try {
    await sql`SELECT 1`;
    return null;
  } catch (error) {
    return error;
  } finally {
    await sql.end({ timeout: 0 });
  }
}

const SUPABASE_URL = "postgres://postgres.ref:pw@aws-1-ap-northeast-1.pooler.supabase.com:6543/postgres";

test("a remote database whose certificate the Supabase CA did not sign is refused", { timeout: 10_000 }, async () => {
  const db = await fakeDatabase();
  try {
    const error = (await connect(db.port, SUPABASE_URL)) as { code?: string } | null;
    assert.equal(db.handshakes(), 0);
    assert.match(String(error?.code), /SELF_SIGNED|UNABLE_TO_VERIFY/);
  } finally {
    await db.close();
  }
});

test("a database on this machine still accepts its own certificate", { timeout: 10_000 }, async () => {
  const db = await fakeDatabase();
  try {
    // The login is refused only after TLS is up, so 28P01 means the certificate was accepted.
    for (const url of ["postgres://u:p@127.0.0.1:5432/d", "postgres://u:p@localhost:5432/d", "postgres://u:p@[::1]:5432/d"]) {
      const error = (await connect(db.port, url)) as { code?: string } | null;
      assert.equal(error?.code, "28P01", url);
    }
    assert.equal(db.handshakes(), 3);
  } finally {
    await db.close();
  }
});

test("the bundled Supabase CA is a CA certificate valid for at least another year", () => {
  const ca = new X509Certificate(SUPABASE_ROOT_CA);
  assert.equal(ca.ca, true);
  assert.match(ca.subject, /Supabase/);
  assert.ok(new Date(ca.validTo).getTime() > Date.now() + 365 * 24 * 3600 * 1000, `expires ${ca.validTo}`);
});

// Finished one-off releases whose exact bytes are pinned by sha256 in committed release
// evidence under docs/releases; editing one breaks that plan's verification and rollback.
// They still pass "require". Do not add to this list: a new script uses dbSsl.
const FROZEN = new Set([
  "scripts/correct-winter-postal-2026-10-kudasai-v2.mjs",
  "scripts/prepare-travel-tokyo-2026-11-publish-plan.mjs",
  "scripts/prepare-winter-checkout-2026-10.mjs",
  "scripts/prepare-winter-food-2026-10.mjs",
  "scripts/prepare-winter-postal-2026-10.mjs",
  "scripts/prepare-winter-warmth-2026-11.mjs",
]);

// postgres.js's "require" encrypts without checking who answers. Scripts are often made by
// copying an older one, so this keeps the weak setting from coming back.
test("every script that opens a database connection goes through dbSsl", () => {
  const weak = /ssl\s*:[^,}\n]*["'](?:require|prefer|allow)["']|rejectUnauthorized\s*:\s*false/;
  const problems: string[] = [];
  for (const dir of ["scripts", "evals"]) {
    for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
      if (![".ts", ".mts", ".js", ".mjs", ".cjs"].includes(extname(name))) continue;
      const file = join(dir, name);
      if (FROZEN.has(file)) continue;
      const source = readFileSync(file, "utf8");
      if (weak.test(source)) problems.push(`${file}: unverified ssl setting`);
      else if (/\bpostgres\(/.test(source) && !source.includes("dbSsl(")) problems.push(`${file}: postgres() without dbSsl`);
    }
  }
  assert.deepEqual(problems, []);
});
