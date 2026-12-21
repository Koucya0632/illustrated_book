import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import postgres from "postgres";
import { creditConfig, CreditError } from "../lib/credits/policy";
import type { CreditBalance, CreditTransaction } from "../lib/credits/wallet";
import { migrateCreditSchema } from "../lib/credits/schema";
import { migrateAssistantSchema } from "../lib/assistant/schema";
import type { AssistantUsageRecord } from "../lib/assistant/usage";
import { localized, routeOf, sceneById } from "../lib/scene-walk/content";
import type { WalkList, WalkState } from "../lib/scene-walk/contracts";
import type { SceneWalkModel, WalkTurn, WalkTurnRequest } from "../lib/scene-walk/model";
import { ModelFailure, type TopicChatModel } from "../lib/topic-chat/model";
import { createSceneSource } from "../lib/scene-walk/scene-source";
import { encodePackage, type RawScene } from "../lib/scenes/package";
import { publishedPackage } from "./fixtures/scenes/published-package";
import { catalogFor, publishCatalog, rollback as realRollback, saveDraft } from "../lib/scenes/releases";
import { migrateSceneReleaseSchema } from "../lib/scenes/schema";
import { createSceneWalkHandler, SCENE_WALK_PRICING, type SceneWalkAction } from "../lib/scene-walk/service";
import { migrateTopicChatSchema } from "../lib/topic-chat/schema";
import { createTopicChatHandler } from "../lib/topic-chat/service";
import { createTopicChatStore, type TopicChatStore } from "../lib/topic-chat/store";

const rollback: typeof realRollback = async (db, id, upload) => {
  let readObject: ((file: string) => Promise<Buffer>) | undefined;
  return realRollback(db, id, async pkg => {
    await upload(pkg);
    const encoded = encodePackage(pkg);
    const fixture = publishedPackage(pkg.scene);
    readObject = file => file === encoded.file ? Promise.resolve(encoded.body) : fixture.readObject(file);
  }, file => {
    if (!readObject) throw new Error("package not uploaded");
    return readObject(file);
  });
};

const databaseUrl = process.env.CREDIT_TEST_DATABASE_URL;

const usage = { inputTokens: 3000, outputTokens: 400 };
const konbini = sceneById("konbini-checkout")!;
const bento = routeOf(konbini, "bento")!;
const fits = (questionId: string) => `${questionId}:fits`;
const misheard = (questionId: string) => `${questionId}:misheard`;

/**
 * Moira by script: each line asks the next 問句 the route has not asked yet,
 * with one 回應 that fits and two that do not, and closes once all were asked.
 */
function scriptedModel() {
  const turns: WalkTurnRequest[] = [];
  let expressed = 0, failNext = false;
  const model: SceneWalkModel = {
    async turn(request) {
      turns.push(request);
      if (failNext) {
        failNext = false;
        throw new ModelFailure("assistant_unavailable", usage);
      }
      const next = request.ledger.remaining[0];
      const previousFits = request.task.kind === "opening" ? "n/a" : "yes";
      const option = (text: string) => ({ label: text, answer: { text, translation: "t" } });
      const value: WalkTurn = next
        ? {
          line: { text: `ask:${next}`, translation: "t" }, questionId: next,
          options: [option(fits(next)), option(misheard(next)), option(`${next}:other`)], optionFits: [true, false, false],
          example: { text: fits(next) }, closing: false, previousFits,
        }
        : { line: { text: "ありがとうございました", translation: "t" }, options: [], optionFits: [], closing: true, previousFits };
      return { value, usage };
    },
    async express(request) {
      expressed++;
      return { value: { text: `ex:${request.idea}` }, usage };
    },
  };
  return { model, turns, expressed: () => expressed, failNext: () => { failNext = true; } };
}

function fakeWallet(start: number) {
  let available = start, failNext = false;
  const charges = new Map<string, number>();
  const balance = (): CreditBalance => ({ available, reconciliationRequired: false } as CreditBalance);
  return {
    charges,
    available: () => available,
    /** The next charge fails the way a database error would: not a CreditError. */
    failNext: () => { failNext = true; },
    wallet: {
      readWallet: async () => balance(),
      transact: async <T>(_account: unknown, run: (scope: CreditTransaction) => Promise<T>) => {
        if (failNext) {
          failNext = false;
          throw new Error("wallet unreachable");
        }
        let pendingKey = "", pendingAmount = 0;
        const scope = {
          reserve: async (key: string, amount: number) => {
            if (charges.has(key)) throw new CreditError("idempotency_conflict");
            pendingKey = key; pendingAmount = amount;
            return { operationKey: key, amount, state: "reserved" };
          },
          settle: async () => {
            charges.set(pendingKey, pendingAmount);
            available -= pendingAmount;
            return { operationKey: pendingKey, amount: pendingAmount, state: "committed", wallet: balance() };
          },
        } as unknown as CreditTransaction;
        return run(scope);
      },
    },
  };
}

type Json = WalkState & WalkList & Record<string, unknown>;

test("scene walk against isolated PostgreSQL", { skip: !databaseUrl }, async t => {
  // Never substitute DATABASE_URL.
  const url = new URL(databaseUrl!);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  assert.equal(url.pathname, "/tuji_credits_test");
  const sql = postgres(databaseUrl!, { max: 5, onnotice: () => {} });
  try {
    await sql`CREATE SCHEMA IF NOT EXISTS auth`;
    await sql`CREATE TABLE IF NOT EXISTS auth.users (id UUID PRIMARY KEY)`;
    await migrateCreditSchema(sql);
    await migrateAssistantSchema(sql);
    await migrateTopicChatSchema(sql);
    // Nothing released: every walk below plays the copy until a test releases something.
    await sql.unsafe("DROP TABLE IF EXISTS scene_releases, scene_index");
    await migrateSceneReleaseSchema(sql);
    const store = createTopicChatStore(sql);

    /** A fresh person, a scripted Moira and a wallet, and a way to call the API as them. */
    async function harness(options: { points?: number; lifetime?: boolean; store?: TopicChatStore } = {}) {
      const userId = randomUUID();
      await sql`INSERT INTO auth.users (id) VALUES (${userId})`;
      const control = scriptedModel();
      const wallet = fakeWallet(options.points ?? 100);
      const records: AssistantUsageRecord[] = [];
      const errors: unknown[] = [];
      // Looks at the database every time, so a test need not wait a minute for a release.
      let clock = 0;
      const scenes = createSceneSource(sql, { now: () => (clock += 61_000) });
      const shared = {
        currentUserId: async () => userId,
        config: () => creditConfig({ AI_CREDITS_MODE: "live", AI_CREDITS_ENVIRONMENT: "sandbox" }),
        enabled: () => true,
        wallet: () => wallet.wallet,
        store: () => options.store ?? store,
        rateLimit: async () => {},
        record: async (entry: AssistantUsageRecord) => { records.push(entry); },
        reportError: (error?: unknown) => { errors.push(error); },
      };
      const handle = createSceneWalkHandler({
        ...shared, model: () => control.model, hasLifetime: async () => options.lifetime ?? false,
        scenes: () => scenes,
      });
      const topicChat = createTopicChatHandler({
        ...shared, model: () => ({}) as TopicChatModel, loadTopic: async () => null, topicNames: async () => new Map(),
      });
      const call = async (method: string, path: string, route: SceneWalkAction, body?: unknown) => {
        const response = await handle(new Request(`http://localhost${path}`, {
          method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
        }), route);
        const text = await response.text();
        return { status: response.status, text, json: JSON.parse(text) as Json };
      };
      const start = (over: Record<string, unknown> = {}) => call("POST", "/api/scene-walk", { action: "start" }, {
        requestId: randomUUID(), uiLanguage: "zh-Hant", sceneId: "konbini-checkout", sceneRevision: 1,
        entry: "done", fresh: false, ...over,
      });
      const post = (walkId: string, action: "opening" | "reply" | "express" | "stop" | "end", body: unknown) =>
        call("POST", `/api/scene-walk/${walkId}/${action}`, { action, walkId }, body);
      const read = (walkId: string) => call("GET", `/api/scene-walk/${walkId}?uiLanguage=zh-Hant`, { action: "read", walkId });
      const lastAi = (state: WalkState) => [...state.messages].reverse().find(m => m.kind === "ai")!;
      /** Taps the 回應 that fits, or the one that does not. */
      const reply = (state: WalkState, pick: "fits" | "misheard" = "fits", requestId: string = randomUUID(), replyTo = lastAi(state).id) => {
        const asked = lastAi(state).ai!.line.text.replace(/^ask:/, "");
        return post(state.walk.id, "reply", {
          requestId, uiLanguage: "zh-Hant", text: pick === "fits" ? fits(asked) : misheard(asked), replyTo, support: ["option"],
        });
      };
      const replies = () => control.turns.filter(request => request.task.kind === "reply").length;
      return { userId, control, wallet, records, errors, call, start, post, read, reply, replies, lastAi, topicChat };
    }

    await t.test("start: first walk takes route bento, opening is free", async () => {
      const h = await harness();
      const started = await h.start();
      assert.equal(started.status, 200);
      const { walk, messages } = started.json;
      assert.equal(walk.sceneId, "konbini-checkout");
      assert.equal(walk.routeId, "bento");
      assert.equal(walk.sceneTitle, "便利商店結帳");
      assert.equal(walk.routeTitle, "只買便當");
      assert.equal(walk.status, "active");
      assert.equal(started.json.partner, "clerk");
      assert.equal(started.json.intent, localized(bento.intent, "zh-Hant"));
      assert.deepEqual(messages.map(m => m.kind), ["ai"]);
      assert.equal(messages[0].ai!.line.text, `ask:${bento.questions[0]}`);
      assert.equal(started.json.needsOpening, false);
      assert.equal(started.json.assistsLeft, 2);
      assert.deepEqual(started.json.offer, { minPoints: 1, maxPoints: 5, available: 100 });
      assert.equal(started.json.openingError, undefined);
      assert.equal(h.wallet.available(), 100);
      assert.equal(h.wallet.charges.size, 0);
      assert.equal(h.control.turns.length, 1);
      // The opening is free, but its tokens are recorded under the walk's price list.
      assert.deepEqual(h.records.map(r => [r.feature, r.pricingVersion, r.charged, r.inScope]),
        [["chat", SCENE_WALK_PRICING.version, 0, false]]);
    });

    await t.test("start again without fresh resumes the active walk", async () => {
      const h = await harness();
      const first = (await h.start()).json;
      const again = await h.start({ entry: "detail" });
      assert.equal(again.status, 200);
      assert.equal(again.json.walk.id, first.walk.id);
      assert.equal(again.json.messages.length, 1);
      assert.equal(h.control.turns.length, 1);
    });

    await t.test("start with fresh ends the old walk and takes route alcohol", async () => {
      const h = await harness();
      const first = (await h.start()).json;
      const second = await h.start({ fresh: true, entry: "again" });
      assert.equal(second.status, 200);
      assert.notEqual(second.json.walk.id, first.walk.id);
      assert.equal(second.json.walk.routeId, "alcohol");
      assert.equal(second.json.messages.length, 1);
      assert.equal((await h.read(first.walk.id)).json.walk.status, "ended");
      const row = await store.chat(h.userId, second.json.walk.id);
      assert.equal(row!.entry, "again");
      assert.equal(row!.sceneRoute, "alcohol");
    });

    await t.test("a retried start request id returns the same walk", async () => {
      const h = await harness();
      const requestId = randomUUID();
      const first = await h.start({ requestId, fresh: true });
      const retried = await h.start({ requestId, fresh: true });
      assert.equal(retried.status, 200);
      assert.equal(retried.json.walk.id, first.json.walk.id);
      assert.equal(retried.json.walk.status, "active");
      assert.equal(retried.json.walk.routeId, "bento");
      assert.equal(h.control.turns.length, 1);
      const rows = await sql`SELECT count(*)::int AS n FROM topic_chats WHERE user_id = ${h.userId}`;
      assert.equal(rows[0].n, 1);
    });

    await t.test("two starts at once on one scene share one walk", async () => {
      const h = await harness();
      const [a, b] = await Promise.all([h.start(), h.start()]);
      assert.deepEqual([a.status, b.status], [200, 200]);
      assert.equal(a.json.walk.id, b.json.walk.id);
      const requestId = randomUUID();
      const [c, d] = await Promise.all([h.start({ requestId, fresh: true }), h.start({ requestId, fresh: true })]);
      assert.deepEqual([c.status, d.status], [200, 200]);
      assert.equal(c.json.walk.id, d.json.walk.id);
      assert.deepEqual(h.errors, []);
    });

    await t.test("a start lands on a walk another start made after it looked, and never ends it", async () => {
      // The held start reads the scene's walks, then waits there until the other start has made its walk.
      let hold: { reached: () => void; release: Promise<void> } | null = null;
      const slow: TopicChatStore = {
        ...store,
        async sceneChats(userId, options) {
          const rows = await store.sceneChats(userId, options);
          const held = hold;
          hold = null;
          if (held) {
            held.reached();
            await held.release;
          }
          return rows;
        },
      };
      async function race<T>(start: () => Promise<T>): Promise<[T, T]> {
        let release!: () => void;
        const reached = new Promise<void>(resolve => {
          hold = { reached: resolve, release: new Promise<void>(done => { release = done; }) };
        });
        const late = start();
        await reached;
        const early = await start();
        release();
        return [early, await late];
      }
      const h = await harness({ store: slow });
      const [a, b] = await race(() => h.start());
      assert.deepEqual([a.status, b.status], [200, 200]);
      assert.equal(b.json.walk.id, a.json.walk.id);
      assert.equal((await store.activeSceneChat(h.userId, "konbini-checkout"))!.id, a.json.walk.id);
      // 再走一次 twice: both looked at the walk above; the late one lands on the walk the early one made.
      const [c, d] = await race(() => h.start({ fresh: true }));
      assert.deepEqual([c.status, d.status], [200, 200]);
      assert.notEqual(c.json.walk.id, a.json.walk.id);
      assert.equal(d.json.walk.id, c.json.walk.id);
      assert.equal((await store.activeSceneChat(h.userId, "konbini-checkout"))!.id, c.json.walk.id);
      assert.deepEqual(h.errors, []);
    });

    await t.test("a start request id already used by a topic chat is not taken for a walk", async () => {
      const h = await harness();
      const requestId = randomUUID();
      await store.createChat({
        id: randomUUID(), userId: h.userId, direction: "zh-ja", topicId: "street", requestId,
        divider: { id: randomUUID(), kind: "topic", body: { name: "street" } },
      });
      const refused = await h.start({ requestId });
      assert.equal(refused.status, 409);
      assert.equal(refused.json.error, "request_stale");
      assert.equal(await store.activeSceneChat(h.userId, "konbini-checkout"), null);
    });

    await t.test("a failed opening is said, and opening again writes it once", async () => {
      const h = await harness();
      h.control.failNext();
      const started = await h.start();
      assert.equal(started.status, 200);
      assert.equal(started.json.openingError, "assistant_unavailable");
      assert.equal(started.json.needsOpening, true);
      assert.deepEqual(started.json.messages, []);
      const opening = () => h.post(started.json.walk.id, "opening", { requestId: randomUUID(), uiLanguage: "zh-Hant" });
      const opened = await opening();
      assert.equal(opened.status, 200);
      assert.equal(opened.json.openingError, undefined);
      assert.equal(opened.json.needsOpening, false);
      assert.equal((await opening()).json.messages.length, 1);
      assert.equal(h.control.turns.length, 2);
      assert.equal(h.wallet.charges.size, 0);
    });

    await t.test("a walk whose route or scene left the copy neither blocks start nor breaks the list", async () => {
      const h = await harness();
      const stale = (await h.start()).json.walk.id;
      // The copy was updated first: the route the active walk plays is gone.
      await sql`UPDATE topic_chats SET scene_route = 'gone' WHERE id = ${stale}`;
      const orphan = await store.createSceneChat({
        id: randomUUID(), userId: h.userId, sceneId: "gone-scene", sceneRevision: 1, routeId: "main", entry: "done", requestId: randomUUID(),
        replaces: null,
      });
      const list = await h.call("GET", "/api/scene-walk?uiLanguage=zh-Hant", { action: "list" });
      assert.equal(list.status, 200);
      assert.deepEqual(list.json.walks, []);
      // Ruling 6: such a walk cannot be read.
      const read = await h.read(stale);
      assert.equal(read.status, 404);
      assert.equal(read.json.error, "scene_unavailable");
      assert.equal((await h.read(orphan.id)).json.error, "scene_unavailable");
      const started = await h.start();
      assert.equal(started.status, 200);
      assert.notEqual(started.json.walk.id, stale);
      assert.equal(started.json.walk.routeId, "bento");
      assert.equal(started.json.messages.length, 1);
      assert.equal((await store.chat(h.userId, stale))!.status, "ended");
      const after = await h.call("GET", "/api/scene-walk?uiLanguage=zh-Hant", { action: "list" });
      assert.deepEqual(after.json.walks.map(w => w.id), [started.json.walk.id]);
    });

    await t.test("before anything is released, the server copy is walked at its own version only", async () => {
      const h = await harness();
      const started = await h.start({ sceneRevision: konbini.revision });
      assert.equal(started.status, 200);
      const row = await store.chat(h.userId, started.json.walk.id);
      assert.equal(row!.sceneRevision, 1);
      const refused = await h.start({ sceneRevision: 99, fresh: true });
      assert.equal(refused.status, 404);
      assert.equal(refused.json.error, "scene_unavailable");
    });

    await t.test("released scenes", async t => {
      const raw = JSON.parse(readFileSync("tests/fixtures/scenes/konbini-checkout.json", "utf8")) as RawScene;
      const title = { "zh-Hant": "場面", "zh-Hans": "场面", en: "Scenes" };
      /** Publishes konbini at `revision`, its first 問句 asked under a new id from the second one on. */
      const release = async (revision: number, change: Partial<RawScene> = {}) => {
        const text = JSON.stringify({ ...raw, revision, ...change });
        const scene = JSON.parse(revision > 1 ? text.replaceAll("konbini-checkout.heat", `konbini-checkout.heat-${revision}`) : text) as RawScene;
        const groups = [{ id: "konbini-cafe", title, scenes: [scene.id] }];
        const { candidate, readObject } = publishedPackage(scene);
        await saveDraft(sql, candidate, groups);
        await publishCatalog(sql, (await catalogFor(sql, "draft")).code!, undefined, readObject);
      };
      const revisionOf = async (userId: string, walkId: string) => (await store.chat(userId, walkId))!.sceneRevision;
      t.beforeEach(async () => { await sql`DELETE FROM scene_releases`; });
      t.after(async () => { await sql`DELETE FROM scene_releases`; });

      await t.test("a walk keeps the version it began with while a new one is published", async () => {
        const h = await harness();
        await release(1);
        const started = (await h.start()).json;
        assert.equal(started.messages[0].ai!.line.text, "ask:konbini-checkout.heat");
        await release(2);
        const replied = await h.reply(started);
        assert.equal(replied.status, 200);
        assert.equal(h.lastAi(replied.json).ai!.line.text, "ask:konbini-checkout.bag");
        assert.deepEqual(replied.json.recap, (await h.read(started.walk.id)).json.recap);
        assert.equal(await revisionOf(h.userId, started.walk.id), 1);
      });

      await t.test("a new walk plays the version the app has", async () => {
        await release(1);
        await release(2);
        for (const { has, plays } of [{ has: 1, plays: 1 }, { has: 2, plays: 2 }]) {
          const h = await harness();
          const started = (await h.start({ sceneRevision: has })).json;
          assert.equal(await revisionOf(h.userId, started.walk.id), plays, `the app has ${has}`);
          assert.equal(started.messages[0].ai!.line.text, plays === 1 ? "ask:konbini-checkout.heat" : "ask:konbini-checkout.heat-2");
        }
      });

      await t.test("a version the server never had cannot be walked", async () => {
        await release(1);
        const h = await harness();
        const refused = await h.start({ sceneRevision: 99 });
        assert.equal(refused.status, 404);
        assert.equal(refused.json.error, "scene_unavailable");
        assert.equal(h.control.turns.length, 0);
      });

      await t.test("an app on a version that was just rolled back walks that version", async () => {
        await release(1);
        await release(2);
        await rollback(sql, "konbini-checkout", async () => {});
        const h = await harness();
        const started = (await h.start({ sceneRevision: 2 })).json;
        assert.equal(await revisionOf(h.userId, started.walk.id), 2);
        assert.equal(started.messages[0].ai!.line.text, "ask:konbini-checkout.heat-2");
      });

      await t.test("a walk goes on after its scene is taken down; a new one cannot start", async () => {
        await release(1);
        const h = await harness();
        const started = (await h.start()).json;
        await rollback(sql, "konbini-checkout", async () => {});
        const replied = await h.reply(started);
        assert.equal(replied.status, 200);
        assert.equal(h.lastAi(replied.json).ai!.line.text, "ask:konbini-checkout.bag");
        const refused = await (await harness()).start();
        assert.equal(refused.status, 404);
        assert.equal(refused.json.error, "scene_unavailable");
      });

      await t.test("a scene that became a members' one is refused, whatever version the app names", async () => {
        await release(1);
        await release(2, { access: "lifetime" });
        const refused = await (await harness()).start({ sceneRevision: 1 });
        assert.equal(refused.status, 404);
        assert.equal(refused.json.error, "scene_unavailable");
        assert.equal((await (await harness({ lifetime: true })).start({ sceneRevision: 1 })).status, 200);
      });

      await t.test("an Australian scene cannot be walked", async () => {
        await release(1);
        // Simulate a historical published row from before the destination release gate.
        // New Australian releases are deliberately rejected by publishCatalog.
        const changed = await sql`UPDATE scene_releases
          SET destination = 'australia', package = jsonb_set(package, '{scene,destination}', '"australia"'::jsonb)
          WHERE scene_id = 'konbini-checkout' AND status = 'published' RETURNING scene_id`;
        assert.equal(changed.length, 1);
        const h = await harness();
        const refused = await h.start();
        assert.equal(refused.status, 404);
        assert.equal(refused.json.error, "scene_unavailable");
      });
    });

    await t.test("a lifetime scene for a free account is scene_unavailable", async () => {
      const free = await harness();
      const refused = await free.start({ sceneId: "cafe" });
      assert.equal(refused.status, 404);
      assert.equal(refused.json.error, "scene_unavailable");
      const rows = await sql`SELECT count(*)::int AS n FROM topic_chats WHERE user_id = ${free.userId}`;
      assert.equal(rows[0].n, 0);
      assert.equal(free.control.turns.length, 0);
      const member = await harness({ lifetime: true });
      const started = await member.start({ sceneId: "cafe" });
      assert.equal(started.status, 200);
      assert.equal(started.json.walk.routeId, "main");
    });

    await t.test("an unknown scene is scene_unavailable", async () => {
      const h = await harness();
      const refused = await h.start({ sceneId: "nope" });
      assert.equal(refused.status, 404);
      assert.equal(refused.json.error, "scene_unavailable");
      assert.equal(h.control.turns.length, 0);
    });

    await t.test("reply charges once, tags the answer and leaves options' fits off the wire", async () => {
      const h = await harness();
      const started = (await h.start()).json;
      const requestId = randomUUID();
      const sent = await h.reply(started, "misheard", requestId);
      assert.equal(sent.status, 200);
      const charged = sent.json.charged as number;
      assert.ok(charged >= 1 && charged <= 5, `charged ${charged}`);
      assert.equal(h.wallet.available(), 100 - charged);
      assert.equal(sent.json.offer.available, 100 - charged);
      assert.equal(sent.json.walk.spent, charged);
      assert.equal(sent.json.walk.answers, 1);
      assert.deepEqual(sent.json.messages.map(m => m.kind), ["ai", "user", "ai"]);
      assert.deepEqual(sent.json.messages[1].user, { text: misheard(bento.questions[0]), support: ["option"] });
      assert.equal(h.lastAi(sent.json).ai!.line.text, `ask:${bento.questions[1]}`);
      // The recap names its 問句; no message says which one it asks or answers, or which 回應 fits.
      const messages = JSON.stringify(sent.json.messages);
      for (const key of ["optionFits", "questionId", "answered", "previousFits"]) {
        assert.ok(!messages.includes(key), `${key} is on the wire`);
      }
      for (const key of ["optionFits", "answered", "previousFits"]) assert.ok(!sent.text.includes(key), `${key} is on the wire`);
      // The server keeps them: the answer is tagged as a miss on the 問句 it answered.
      const rows = await sql`SELECT kind, body FROM topic_chat_messages WHERE chat_id = ${started.walk.id} ORDER BY seq`;
      assert.deepEqual(rows[1].body.answered, { questionId: bento.questions[0], fits: false });
      assert.equal(rows[2].body.questionId, bento.questions[1]);
      assert.deepEqual(rows[2].body.optionFits, [true, false, false]);
      assert.ok(rows.every(row => !("previousFits" in row.body)));
      // The answer reaches the model once, as the task, not again in the conversation.
      const request = h.control.turns.at(-1)!;
      assert.deepEqual(request.task, { kind: "reply", answer: misheard(bento.questions[0]), support: ["option"] });
      assert.deepEqual(request.transcript, [{ speaker: "moira", text: `ask:${bento.questions[0]}`, questionId: bento.questions[0] }]);
      assert.deepEqual([...request.ledger.asked], [bento.questions[0]]);
      // Charged under the walk's own key and price list.
      assert.deepEqual([...h.wallet.charges.keys()], [`scene-walk:${requestId}`]);
      const paid = h.records.find(r => r.charged > 0)!;
      assert.deepEqual([paid.feature, paid.pricingVersion, paid.charged, paid.inScope], ["chat", SCENE_WALK_PRICING.version, charged, true]);
    });

    await t.test("the same reply request id twice charges once", async () => {
      const h = await harness();
      const started = (await h.start()).json;
      const requestId = randomUUID();
      const sent = await h.reply(started, "fits", requestId);
      const resent = await h.reply(started, "fits", requestId);
      assert.equal(resent.status, 200);
      assert.equal(resent.json.charged, 0);
      assert.equal(resent.json.messages.length, 3);
      assert.equal(resent.json.walk.spent, sent.json.charged);
      assert.equal(h.wallet.charges.size, 1);
      assert.equal(h.replies(), 1);
    });

    await t.test("a reply to an older line is message_outdated and charges nothing", async () => {
      const h = await harness();
      const started = (await h.start()).json;
      await h.reply(started);
      // A second device, or a second tap, answers the line the first one already did.
      const stale = await h.reply(started, "misheard");
      assert.equal(stale.status, 409);
      assert.equal(stale.json.error, "message_outdated");
      assert.equal(h.wallet.charges.size, 1);
      assert.equal(h.replies(), 1);
    });

    await t.test("4 points: reply is insufficient_credits before the model runs", async () => {
      const h = await harness({ points: 4 });
      const started = await h.start();
      // The opening is free, so it still comes out.
      assert.equal(started.status, 200);
      assert.equal(started.json.messages.length, 1);
      const refused = await h.reply(started.json);
      assert.equal(refused.status, 409);
      assert.deepEqual(refused.json, { error: "insufficient_credits", minPoints: 1, maxPoints: 5 } as unknown as Json);
      assert.equal(h.control.turns.length, 1);
      assert.equal(h.wallet.available(), 4);
      assert.equal(h.wallet.charges.size, 0);
      assert.equal((await h.read(started.json.walk.id)).json.messages.length, 1);
    });

    await t.test("express is free and limited to two between answers", async () => {
      const h = await harness();
      const started = (await h.start()).json;
      const express = (idea: string) => h.post(started.walk.id, "express", { requestId: randomUUID(), uiLanguage: "zh-Hant", idea });
      const first = await express("我要加熱");
      assert.equal(first.status, 200);
      assert.deepEqual(first.json.express, { text: "ex:我要加熱" });
      assert.equal(first.json.assistsLeft, 1);
      // 幫我表達 never becomes a line of the walk.
      assert.equal(first.json.messages.length, 1);
      assert.equal((await express("不用袋子")).json.assistsLeft, 0);
      const third = await express("我有卡");
      assert.equal(third.status, 409);
      assert.equal(third.json.error, "assist_limit");
      assert.equal(h.control.expressed(), 2);
      assert.equal(h.wallet.charges.size, 0);
      // An answer gives the two back.
      assert.equal((await h.reply(started)).json.assistsLeft, 2);
    });

    await t.test("a 幫我表達 resent after the walk ended gets its result back; a new one is refused", async () => {
      const h = await harness();
      const started = (await h.start()).json;
      const requestId = randomUUID();
      const express = (id: string) => h.post(started.walk.id, "express", { requestId: id, uiLanguage: "zh-Hant", idea: "我要加熱" });
      assert.equal((await express(requestId)).status, 200);
      await h.post(started.walk.id, "end", { requestId: randomUUID(), uiLanguage: "zh-Hant" });
      const resent = await express(requestId);
      assert.equal(resent.status, 200);
      assert.deepEqual(resent.json.express, { text: "ex:我要加熱" });
      assert.equal(resent.json.walk.status, "ended");
      const fresh = await express(randomUUID());
      assert.equal(fresh.status, 409);
      assert.equal(fresh.json.error, "chat_ended");
      assert.equal(h.control.expressed(), 1);
    });

    await t.test("a closing turn ends the walk and the recap is in the state", async () => {
      const h = await harness();
      let state = (await h.start()).json;
      let requestId = randomUUID();
      // One answer per 問句 of the route; the reply to the last one closes.
      for (const _ of bento.questions) {
        requestId = randomUUID();
        const sent = await h.reply(state, "fits", requestId);
        assert.equal(sent.status, 200);
        state = sent.json;
      }
      assert.equal(state.walk.status, "ended");
      assert.equal(h.lastAi(state).ai!.closing, true);
      assert.equal(state.needsOpening, false);
      const screens = new Set(konbini.questions.filter(q => q.kind === "screen").map(q => q.id));
      assert.deepEqual(state.recap.listening, bento.questions.filter(id => !screens.has(id))
        .map(questionId => ({ questionId, asked: true, understood: true })));
      assert.deepEqual(state.recap.screen, bento.questions.filter(id => screens.has(id))
        .map(questionId => ({ questionId, asked: true })));
      // The answer that closed it, resent, gets the same walk back and is not charged again.
      const charges = h.wallet.charges.size;
      const resent = await h.post(state.walk.id, "reply", {
        requestId, uiLanguage: "zh-Hant", text: fits(bento.questions.at(-1)!), replyTo: state.messages.at(-3)!.id, support: ["option"],
      });
      assert.equal(resent.status, 200);
      assert.equal(resent.json.charged, 0);
      assert.equal(resent.json.walk.status, "ended");
      assert.equal(h.wallet.charges.size, charges);
      // A new answer after the close is refused.
      const after = await h.reply(state);
      assert.equal(after.json.error, "chat_ended");
    });

    await t.test("the closing line ends the walk even when charging for it fails", async () => {
      const h = await harness();
      let state = (await h.start()).json;
      for (const _ of bento.questions.slice(0, -1)) state = (await h.reply(state)).json;
      h.wallet.failNext();
      const requestId = randomUUID();
      const failed = await h.reply(state, "fits", requestId);
      assert.equal(failed.status, 503);
      assert.equal(failed.json.error, "assistant_unavailable");
      const after = (await h.read(state.walk.id)).json;
      assert.equal(h.lastAi(after).ai!.closing, true);
      assert.equal(after.walk.status, "ended");
      // The resend gets the ended walk back; an answer to the closing line is refused and never reaches Moira.
      const resent = await h.reply(state, "fits", requestId);
      assert.equal(resent.status, 200);
      assert.equal(resent.json.walk.status, "ended");
      const late = await h.reply(after);
      assert.equal(late.status, 409);
      assert.equal(late.json.error, "chat_ended");
      assert.equal(h.replies(), bento.questions.length);
    });

    await t.test("a walk left active under its closing line is ended by the next answer or start", async () => {
      const h = await harness();
      let state = (await h.start()).json;
      for (const _ of bento.questions) state = (await h.reply(state)).json;
      const closed = state.walk.id;
      // As the earlier build could leave it: the closing line landed, the walk was not ended.
      const reopen = () => sql`UPDATE topic_chats SET status = 'active', ended_at = NULL WHERE id = ${closed}`;
      await reopen();
      const calls = h.control.turns.length, charges = h.wallet.charges.size;
      const late = await h.reply((await h.read(closed)).json);
      assert.equal(late.status, 409);
      assert.equal(late.json.error, "chat_ended");
      assert.equal((await h.read(closed)).json.walk.status, "ended");
      assert.equal(h.control.turns.length, calls);
      assert.equal(h.wallet.charges.size, charges);
      // A start that would resume it ends it and walks the next route instead.
      await reopen();
      const started = await h.start({ entry: "detail" });
      assert.equal(started.status, 200);
      assert.notEqual(started.json.walk.id, closed);
      assert.equal(started.json.walk.routeId, "alcohol");
      assert.equal(started.json.messages.length, 1);
      assert.equal((await h.read(closed)).json.walk.status, "ended");
    });

    await t.test("end is free and returns the recap", async () => {
      const h = await harness();
      const started = (await h.start()).json;
      const answered = (await h.reply(started)).json;
      const calls = h.control.turns.length;
      const ended = await h.post(started.walk.id, "end", { requestId: randomUUID(), uiLanguage: "zh-Hant" });
      assert.equal(ended.status, 200);
      assert.equal(ended.json.walk.status, "ended");
      assert.equal(ended.json.walk.spent, answered.walk.spent);
      assert.equal(h.wallet.charges.size, 1);
      assert.equal(h.control.turns.length, calls);
      assert.deepEqual(ended.json.recap.listening.slice(0, 2), [
        { questionId: bento.questions[0], asked: true, understood: true },
        { questionId: bento.questions[1], asked: true, understood: false },
      ]);
      assert.deepEqual(ended.json.recap.listening.slice(2).map(x => x.asked), [false, false]);
      // Ending twice is still the same walk.
      assert.equal((await h.post(started.walk.id, "end", { requestId: randomUUID(), uiLanguage: "zh-Hant" })).json.walk.status, "ended");
    });

    await t.test("stop, read and delete only reach the person's own walks", async () => {
      const h = await harness();
      const started = (await h.start()).json;
      assert.deepEqual((await h.post(started.walk.id, "stop", { requestId: randomUUID() })).json, { stopped: false });
      const topic = await store.createChat({
        id: randomUUID(), userId: h.userId, direction: "zh-ja", topicId: "street", requestId: randomUUID(),
        divider: { id: randomUUID(), kind: "topic", body: { name: "street" } },
      });
      assert.equal((await h.read(topic.id)).json.error, "chat_not_found");
      const other = await harness();
      assert.equal((await other.read(started.walk.id)).status, 404);
      assert.equal((await other.call("DELETE", `/api/scene-walk/${started.walk.id}`, { action: "delete", walkId: started.walk.id })).status, 404);
      assert.equal((await h.call("DELETE", `/api/scene-walk/${topic.id}`, { action: "delete", walkId: topic.id })).status, 404);
      const deleted = await h.call("DELETE", `/api/scene-walk/${started.walk.id}`, { action: "delete", walkId: started.walk.id });
      assert.deepEqual(deleted.json, { ok: true });
      assert.equal((await h.read(started.walk.id)).status, 404);
      assert.ok(await store.chat(h.userId, topic.id));
    });

    await t.test("walks are listed with the scene title; topic chat list still hides them", async () => {
      const h = await harness();
      const started = (await h.start()).json;
      const list = await h.call("GET", "/api/scene-walk?uiLanguage=zh-Hans", { action: "list" });
      assert.equal(list.status, 200);
      assert.deepEqual(list.json.walks.map(w => [w.id, w.sceneTitle, w.routeTitle, w.status]),
        [[started.walk.id, "便利店结账", "只买便当", "active"]]);
      assert.deepEqual(list.json.offer, { minPoints: 1, maxPoints: 5, available: 100 });
      const topicList = await h.topicChat(new Request("http://localhost/api/topic-chat?learningDirection=zh-ja"), { action: "list" });
      assert.equal(topicList.status, 200);
      const topics = await topicList.json() as { chats: unknown[]; active: string | null };
      assert.deepEqual(topics.chats, []);
      assert.equal(topics.active, null);
    });
  } finally {
    await sql.end();
  }
});
