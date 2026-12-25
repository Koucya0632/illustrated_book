// A free account's own 自製圖鑑 cards against real PostgreSQL
// (run by scripts/test-credits-integration.mjs).
//
// THE RED LINES:
//   - A free account studies its newest 3 cards and no more: the study gate
//     lets 自製圖鑑 through, so the slot cap is the only thing holding the rest.
//   - The themes the app is told about follow the account's stored pick, read
//     from the real column.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import tls from "node:tls";
import postgres from "postgres";
import { creditConfig } from "../lib/credits/policy";
import { migrateCreditSchema } from "../lib/credits/schema";
import { createCreditWallet } from "../lib/credits/wallet";

const databaseUrl = process.env.CREDIT_TEST_DATABASE_URL;

const TABLES = ["profiles", "user_settings", "user_atlas_images", "user_atlas_recognition_jobs", "user_atlas_candidates",
  "user_atlas_items", "user_atlas_ai_usage", "user_entitlements", "user_entitlement_grants", "user_lifetime_entitlements",
  "atlas_public_items", "atlas_saves"];

/** The real DDL from scripts/migrate.ts for the tables above, in order. */
function ddl(): string[] {
  const migration = readFileSync(new URL("../scripts/migrate.ts", import.meta.url), "utf8");
  const start = migration.indexOf("const DDL = [");
  const body = migration.slice(start, migration.indexOf("\n];", start));
  return [...body.matchAll(/`([\s\S]*?)`/g)].map((m) => m[1]).filter((s) =>
    TABLES.some((t) => new RegExp(`\\b${t}\\b`).test(s)) && !s.includes("${") && !/POLICY|auth\.uid|storage\./.test(s));
}

/** lib/db.ts always asks for TLS and the test database has none: end TLS here. */
async function withTls(target: URL) {
  const dir = mkdtempSync(join(tmpdir(), "tuji-tls-"));
  const made = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
    "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "pipe" });
  assert.equal(made.status, 0, String(made.stderr));
  const key = readFileSync(join(dir, "key.pem")), cert = readFileSync(join(dir, "cert.pem"));
  rmSync(dir, { recursive: true, force: true });
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("data", () => {
      socket.write("S");
      const client = new tls.TLSSocket(socket, { isServer: true, key, cert });
      const database = net.connect(Number(target.port), target.hostname);
      client.on("error", () => database.destroy());
      database.on("error", () => client.destroy());
      client.pipe(database).pipe(client);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(target);
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as net.AddressInfo).port);
  return {
    url: url.href,
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("a free account studies its own newest 3 cards", { skip: !databaseUrl }, async (t) => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(databaseUrl!).hostname));
  const front = await withTls(new URL(databaseUrl!));
  Object.assign(process.env, {
    DATABASE_URL: front.url, MEMBERSHIP_POLICY: "v2",
    AI_CREDITS_MODE: "live", AI_CREDITS_ENVIRONMENT: "sandbox", AI_CREDITS_MONTHLY_ENABLED: "true",
    AI_CREDITS_CHECK_IN_ENABLED: "true", AI_CREDITS_REPLACE_LEGACY_ENABLED: "true",
    AI_CREDITS_TRIAL_STARTS_AT: "2026-01-01T00:00:00Z",
  });
  const { getAtlasEntitlement, getLockedAtlasItemIds, getMembershipAccess } = await import("../lib/atlas/entitlement");
  const { getSql } = await import("../lib/db");
  const { canStudyCard } = await import("../lib/study-membership");
  const sql = postgres(databaseUrl!, { max: 5, onnotice: () => {} });
  try {
    await sql`CREATE SCHEMA IF NOT EXISTS auth`;
    await sql`CREATE TABLE IF NOT EXISTS auth.users (id UUID PRIMARY KEY)`;
    await sql`CREATE TABLE IF NOT EXISTS words (id TEXT PRIMARY KEY)`;
    await sql`CREATE TABLE IF NOT EXISTS study_logs (user_id UUID NOT NULL, created_at TIMESTAMPTZ NOT NULL)`;
    for (const statement of ddl()) {
      try {
        await sql.unsafe(statement);
      } catch {
        // Statements about tables this test leaves out; checked below.
      }
    }
    await migrateCreditSchema(sql);
    for (const table of TABLES) {
      const [row] = await sql<{ ok: boolean }[]>`SELECT to_regclass(${table}) IS NOT NULL AS ok`;
      assert.ok(row.ok, `missing ${table}`);
    }

    const wallet = createCreditWallet(sql, () => new Date(), () => creditConfig());
    /** An account that has claimed its 試用點數, with `count` cards, oldest first. */
    async function account(count: number) {
      const id = randomUUID();
      await sql`INSERT INTO auth.users (id) VALUES (${id})`;
      await sql`INSERT INTO profiles (id, username) VALUES (${id}, ${"TJ" + id.slice(0, 8)}) ON CONFLICT (id) DO NOTHING`;
      await wallet.readWallet({ userId: id, environment: "sandbox" });
      const items: string[] = [];
      for (let n = 0; n < count; n++) {
        const image = randomUUID(), item = randomUUID();
        await sql`INSERT INTO user_atlas_images (id, user_id, status, original_path, thumb_path, recognition_path, mime_type, byte_size, sha256)
          VALUES (${image}, ${id}, 'cards_ready', 'o.webp', 't.webp', 'r.webp', 'image/webp', 10, ${image})`;
        await sql`INSERT INTO user_atlas_items (id, user_id, image_id, target_language, primary_label, lemma, display_zh_hant, correction_source, created_at)
          VALUES (${item}, ${id}, ${image}, 'ja', 'lantern', ${"提灯" + n}, '燈籠', 'candidate', ${new Date(Date.UTC(2026, 10, 1 + n))})`;
        items.push(item);
      }
      return { id, items };
    }

    await t.test("three cards are all open; a fourth locks the oldest", async () => {
      const three = await account(3);
      assert.deepEqual(await getLockedAtlasItemIds(three.id), []);
      assert.equal(canStudyCard(await getMembershipAccess(three.id), { source: "custom" }), true);
      const five = await account(5);
      assert.deepEqual((await getLockedAtlasItemIds(five.id)).sort(), five.items.slice(0, 2).sort());
    });

    await t.test("a refunded 永久會員 keeps the newest three", async () => {
      const { id, items } = await account(5);
      await sql`INSERT INTO user_lifetime_entitlements (user_id, source, product_id, original_transaction_id)
        VALUES (${id}, 'appstore', 'app.tuji.lifetime', ${"t" + id})`;
      assert.deepEqual(await getLockedAtlasItemIds(id), []);
      await sql`UPDATE user_lifetime_entitlements SET revoked_at = now() WHERE user_id = ${id}`;
      assert.deepEqual((await getLockedAtlasItemIds(id)).sort(), items.slice(0, 2).sort());
    });

    await t.test("the app is told about 自製圖鑑 unless that would hide the free themes", async () => {
      const { id } = await account(1);
      const told = async () => (await getAtlasEntitlement(id)).membership.studyableCategories;
      assert.ok((await told())?.includes("custom"), "no saved pick");
      await sql`INSERT INTO user_settings (user_id, study_categories) VALUES (${id}, 'campus,community,custom')`;
      assert.ok((await told())?.includes("custom"));
      await sql`UPDATE user_settings SET study_categories = 'bathroom,custom,kitchen' WHERE user_id = ${id}`;
      const themes = await told();
      assert.ok(themes?.includes("fruits") && !themes.includes("custom"));
    });
  } finally {
    await sql.end();
    await getSql()?.end();
    await front.close();
  }
});
