// 走一遍's request handling — /api/scene-walk. Moira plays the other person in
// a 場面 the server has released (./scene-source); the app sends only the scene
// id and the version it has, so the paid endpoints cannot be made to write
// anything else.
//
// It shares 主題對話's store, request-id rules and shell (../topic-chat/shell).
// An answer that gets Moira's next line is the one paid step, priced by its
// tokens between a floor and a ceiling and charged only once it is saved. The
// opening, 幫我表達 (two free between answers) and the 回顧 are free; the 回顧
// is worked out from the tags on stored messages (./progress), not by the model.

import { randomUUID } from "node:crypto";
import type { AssistantUsage } from "../assistant/pricing";
import { CreditError } from "../credits/policy";
import {
  TOPIC_CHAT_FREE_ASSISTS, TopicChatError, uiLanguage as uiLanguages,
  type ChatOffer, type TopicChatErrorCode, type UiLanguage,
} from "../topic-chat/contracts";
import { ModelFailure, type Generated } from "../topic-chat/model";
import type { TopicChatDependencies } from "../topic-chat/service";
import {
  beginTurn, chargeTurn, chatErrorResponse, crossSiteRejection, NO_STORE, openChatSession, readBody, UUID,
  type ChatSession,
} from "../topic-chat/shell";
import type { ChatRow, MessageRow } from "../topic-chat/store";
import { localized, partnerOf, routeOf, type WalkRoute, type WalkScene } from "./content";
import {
  walkEndInput, walkExpressInput, walkOpeningInput, walkReplyInput, walkStartInput, walkStopInput,
  type WalkList, type WalkMessage, type WalkState, type WalkSummary, type WalkTurnBody, type WalkUserBody,
} from "./contracts";
import type { SceneWalkModel, WalkTranscriptLine, WalkTurnRequest } from "./model";
import { answeredTag, pickRoute, walkLedger, walkRecap } from "./progress";
import type { SceneSource } from "./scene-source";

export const SCENE_WALK_PRICING = { version: "scene-walk-2026-12", minPoints: 1, maxPoints: 5 } as const;

/** How many messages a state carries and a turn's ledger reads; a walk is a few dozen. */
const STATE_MESSAGES = 200;
/** How many lines of the conversation a prompt sees. */
const PROMPT_LINES = 24;
/** Walks listed, and how far back route rotation looks on one scene. */
const LIST_LIMIT = 50;

export interface SceneWalkDependencies extends Pick<TopicChatDependencies,
  "currentUserId" | "config" | "wallet" | "store" | "rateLimit" | "record" | "reportError" | "newId"> {
  enabled: () => boolean;
  model: () => SceneWalkModel;
  scenes: () => SceneSource;
  hasLifetime: (userId: string) => Promise<boolean>;
}

export type SceneWalkAction =
  | { action: "list" } | { action: "start" }
  | { action: "read" | "delete"; walkId: string }
  | { action: "opening" | "reply" | "express" | "stop" | "end"; walkId: string };

const headers = NO_STORE;

function uiLanguageOf(request: Request): UiLanguage {
  const parsed = uiLanguages.safeParse(new URL(request.url).searchParams.get("uiLanguage"));
  return parsed.success ? parsed.data : "zh-Hant";
}

const turnOf = (row: MessageRow) => row.body as unknown as WalkTurnBody;
const answerOf = (row: MessageRow) => row.body as unknown as WalkUserBody;

/** Built field by field, so what only the server reads (optionFits, questionId, answered) never leaves it. */
function toMessage(row: MessageRow): WalkMessage {
  const base = { id: row.id, createdAt: row.createdAt.toISOString() };
  if (row.kind === "ai") {
    const { line, options, example, closing } = turnOf(row);
    return { ...base, kind: "ai", ai: { line, options, ...(example ? { example } : {}), closing } };
  }
  const { text, support } = answerOf(row);
  return { ...base, kind: "user", user: { text, support } };
}

const latestAi = (messages: MessageRow[]) => messages.findLast(m => m.kind === "ai");
/**
 * Whether Moira's latest line closed the walk. A walk is ended as that line
 * lands, but an earlier build ended it only after charging, so one can still be
 * active under it; the next answer or start ends it.
 */
const closedBy = (latest: MessageRow | undefined) => latest !== undefined && turnOf(latest).closing;

/**
 * What of the conversation a prompt sees: its latest lines, oldest first. An
 * answer is stored only with the reply to it, so the one being replied to is never here.
 */
export function walkTranscript(messages: MessageRow[]): WalkTranscriptLine[] {
  return messages.flatMap((m): WalkTranscriptLine[] => {
    if (m.kind === "ai") {
      const { line, questionId } = turnOf(m);
      return [{ speaker: "moira", text: line.text, ...(questionId ? { questionId } : {}) }];
    }
    return m.kind === "user" ? [{ speaker: "you", text: answerOf(m).text }] : [];
  }).slice(-PROMPT_LINES);
}

type Play = { scene: WalkScene; route: WalkRoute };

const uniqueViolation = (error: unknown) => (error as { code?: string } | null)?.code === "23505";

export function createSceneWalkHandler(deps: SceneWalkDependencies) {
  const newId = deps.newId ?? randomUUID;

  /**
   * The scene and route a walk plays, in the version it began with; null once
   * the server no longer has them. Such a walk cannot be read, is left out of
   * the list, and an active one gives way to a new walk on the next start.
   */
  async function playOf(walk: ChatRow): Promise<Play | null> {
    const scene = await deps.scenes().at(walk.topicId, walk.sceneRevision);
    const route = scene && walk.sceneRoute ? routeOf(scene, walk.sceneRoute) : null;
    return scene && route ? { scene, route } : null;
  }

  async function playOrThrow(walk: ChatRow): Promise<Play> {
    const play = await playOf(walk);
    if (!play) throw new TopicChatError("scene_unavailable");
    return play;
  }

  const offerOf = (available: number): ChatOffer =>
    ({ minPoints: SCENE_WALK_PRICING.minPoints, maxPoints: SCENE_WALK_PRICING.maxPoints, available });

  function summary(walk: ChatRow, { scene, route }: Play, uiLanguage: UiLanguage): WalkSummary {
    return {
      id: walk.id, sceneId: scene.id, sceneTitle: localized(scene.title, uiLanguage),
      routeId: route.id, routeTitle: localized(route.title, uiLanguage),
      status: walk.status, createdAt: walk.createdAt.toISOString(), updatedAt: walk.updatedAt.toISOString(),
      answers: walk.answers, spent: walk.spent,
    };
  }

  async function walkOrThrow(s: ChatSession, walkId: string): Promise<ChatRow> {
    if (!UUID.test(walkId)) throw new TopicChatError("chat_not_found");
    const walk = await s.store.chat(s.userId, walkId);
    // A topic chat is not a 走一遍, whatever app is asking.
    if (!walk || walk.kind !== "scene") throw new TopicChatError("chat_not_found");
    return walk;
  }

  async function state(s: ChatSession, walkId: string, uiLanguage: UiLanguage, available: number): Promise<WalkState> {
    const walk = await walkOrThrow(s, walkId);
    const { scene, route } = await playOrThrow(walk);
    const [messages, pending, assists] = await Promise.all([
      s.store.messages(walk.id, STATE_MESSAGES), s.store.pending(walk.id), s.store.assistsSinceAnswer(walk.id),
    ]);
    return {
      walk: summary(walk, { scene, route }, uiLanguage),
      partner: partnerOf(scene),
      intent: localized(route.intent, uiLanguage),
      messages: messages.map(toMessage),
      ...(pending ? {
        pending: {
          requestId: pending.requestId, kind: pending.kind,
          ...(typeof pending.payload?.text === "string" ? { text: pending.payload.text } : {}),
        },
      } : {}),
      needsOpening: walk.status === "active" && !messages.some(m => m.kind === "ai"),
      assistsLeft: Math.max(0, TOPIC_CHAT_FREE_ASSISTS - assists),
      offer: offerOf(available),
      recap: walkRecap(scene, route, messages),
    };
  }

  async function record(s: ChatSession, requestId: string, usage: AssistantUsage, charged: number, inScope: boolean) {
    try {
      await deps.record({
        account: s.account, requestId, feature: "chat", pricingVersion: SCENE_WALK_PRICING.version,
        inScope, usage, charged,
      });
    } catch (error) {
      deps.reportError(error);
    }
  }

  /** A begun request over the rate limit is given back, so the same id can be sent again. */
  async function limit(s: ChatSession, requestId: string, bucket: "free" | "reply") {
    await deps.rateLimit(s.userId, bucket).catch(async error => {
      await s.store.fail(requestId);
      throw error;
    });
  }

  /** One model call for a begun request; a failure gives the request back, records its tokens and rethrows. */
  async function generate<T>(s: ChatSession, requestId: string, run: () => Promise<Generated<T>>): Promise<Generated<T>> {
    try {
      return await run();
    } catch (error) {
      await s.store.fail(requestId);
      if (error instanceof ModelFailure) await record(s, requestId, error.usage, 0, false);
      throw error;
    }
  }

  /**
   * Moira's next line — the opening, or the reply to an answer — after `begin`.
   * An answer is saved together with the reply, tagged with whether it answered
   * her last 問句; only then is it charged. The line that closes ends the walk
   * in the same write, so a failed charge cannot leave the walk open under it.
   */
  async function runTurn(s: ChatSession, walk: ChatRow, requestId: string, uiLanguage: UiLanguage,
    task: WalkTurnRequest["task"]) {
    let previous: MessageRow | undefined;
    const generated = await generate(s, requestId, async () => {
      const { scene, route } = await playOrThrow(walk);
      const messages = await s.store.messages(walk.id, STATE_MESSAGES);
      previous = latestAi(messages);
      return deps.model().turn({
        uiLanguage, scene, route, partner: partnerOf(scene),
        transcript: walkTranscript(messages), ledger: walkLedger(route, messages), task,
      });
    });
    // The model's judgement of the answer becomes the answer's tag; the line is stored without it.
    const { previousFits, ...line } = generated.value;
    let answer: WalkUserBody | undefined;
    if (task.kind === "reply") {
      const answered = answeredTag(previous && turnOf(previous), task.answer, task.support, previousFits);
      answer = { text: task.answer, support: task.support, ...(answered ? { answered } : {}) };
    }
    const landed = await s.store.commit({
      requestId, chatId: walk.id,
      messages: [
        ...(answer ? [{ id: newId(), kind: "user" as const, body: { ...answer } }] : []),
        { id: newId(), kind: "ai", body: { ...line } },
      ],
      end: line.closing,
    });
    const billable = landed && answer !== undefined;
    let charged = 0, available = s.balance.available;
    if (billable) ({ charged, available } = await chargeTurn(s, `scene-walk:${requestId}`, generated.usage, SCENE_WALK_PRICING));
    if (charged > 0) {
      // Only what the wallet took is counted, so a retry already charged adds nothing.
      await s.store.addSpent(walk.id, charged).catch(() => deps.reportError());
    }
    await record(s, requestId, generated.usage, charged, billable);
    return { charged, available };
  }

  /** Opens the walk; a failure leaves it waiting for an opening and says why. */
  async function open(s: ChatSession, walk: ChatRow, requestId: string, uiLanguage: UiLanguage): Promise<TopicChatErrorCode | undefined> {
    try {
      if (await beginTurn(s, walk, requestId, "opening", null, null) !== "started") return undefined;
      await limit(s, requestId, "free");
      await runTurn(s, walk, requestId, uiLanguage, { kind: "opening" });
      return undefined;
    } catch (error) {
      if (error instanceof TopicChatError) return error.code;
      throw error;
    }
  }

  /** The walk's state, opening it first if it has no line yet. */
  async function withOpening(s: ChatSession, walk: ChatRow, requestId: string, uiLanguage: UiLanguage) {
    const before = await state(s, walk.id, uiLanguage, s.balance.available);
    if (!before.needsOpening) return before;
    const openingError = await open(s, walk, requestId, uiLanguage);
    return { ...await state(s, walk.id, uiLanguage, s.balance.available), ...(openingError ? { openingError } : {}) };
  }

  /**
   * A scene this person may walk: released, in Japan (Moira walks in Japanese),
   * with a route, and a lifetime one only for lifetime members. It is the
   * version the app has, even one rolled back since, so both name the same
   * 問句; one the server never had is refused. Who may open it is what the
   * published version says.
   */
  async function sceneOrThrow(s: ChatSession, sceneId: string, revision: number): Promise<WalkScene> {
    const scene = await deps.scenes().at(sceneId, revision);
    const published = await deps.scenes().current(sceneId);
    if (!scene || !published || scene.destination !== "japan" || !scene.routes.length
      || (published.access === "lifetime" && !await deps.hasLifetime(s.userId))) {
      throw new TopicChatError("scene_unavailable");
    }
    return scene;
  }

  /** The walk this request id started, if any; an id that started a topic chat is stale. */
  async function startedBy(s: ChatSession, requestId: string): Promise<ChatRow | null> {
    const chat = await s.store.chatCreatedBy(s.userId, requestId);
    if (chat && chat.kind !== "scene") throw new TopicChatError("request_stale");
    return chat;
  }

  /**
   * Where a start lands: the walk this request id already started (a resend),
   * else the active walk on the scene unless a fresh one is asked for, the
   * server no longer has its route or its closing line has landed, else a new
   * walk on the next route (which ends the active one). A walk another start
   * made after this one looked wins the one-active-walk index, and this one
   * lands on it too: a start only ends the walk it saw.
   */
  async function walkFor(s: ChatSession, scene: WalkScene,
    input: { requestId: string; entry: "done" | "detail" | "again"; fresh: boolean }): Promise<ChatRow> {
    const resent = await startedBy(s, input.requestId);
    if (resent) return resent;
    const active = await s.store.activeSceneChat(s.userId, scene.id);
    if (active && !input.fresh && await playOf(active) && !closedBy(latestAi(await s.store.messages(active.id, PROMPT_LINES)))) return active;
    const walked = await s.store.sceneChats(s.userId, { sceneId: scene.id, limit: LIST_LIMIT });
    const route = pickRoute(scene, walked.flatMap(w => w.sceneRoute ? [{ routeId: w.sceneRoute, createdAt: w.createdAt }] : []));
    try {
      return await s.store.createSceneChat({
        id: newId(), userId: s.userId, sceneId: scene.id, sceneRevision: scene.revision,
        routeId: route.id, entry: input.entry, requestId: input.requestId, replaces: active?.id ?? null,
      });
    } catch (error) {
      if (!uniqueViolation(error)) throw error;
      const winner = await startedBy(s, input.requestId) ?? await s.store.activeSceneChat(s.userId, scene.id);
      if (!winner) throw error;
      return winner;
    }
  }

  const actions = {
    async list(request: Request, s: ChatSession) {
      const uiLanguage = uiLanguageOf(request);
      const walks = await s.store.sceneChats(s.userId, { limit: LIST_LIMIT });
      const plays = await Promise.all(walks.map(playOf));
      const list: WalkList = {
        walks: walks.flatMap((walk, index) => {
          const play = plays[index];
          return play ? [summary(walk, play, uiLanguage)] : [];
        }),
        offer: offerOf(s.balance.available),
      };
      return Response.json(list, { headers });
    },

    async start(request: Request, s: ChatSession) {
      const input = await readBody(request, raw => walkStartInput.safeParse(raw));
      const walk = await walkFor(s, await sceneOrThrow(s, input.sceneId, input.sceneRevision), input);
      return Response.json(await withOpening(s, walk, input.requestId, input.uiLanguage), { headers });
    },

    async read(request: Request, s: ChatSession, walkId: string) {
      return Response.json(await state(s, walkId, uiLanguageOf(request), s.balance.available), { headers });
    },

    async delete(_request: Request, s: ChatSession, walkId: string) {
      if (!UUID.test(walkId) || !await s.store.deleteChat(s.userId, walkId, "scene")) throw new TopicChatError("chat_not_found");
      return Response.json({ ok: true }, { headers });
    },

    async opening(request: Request, s: ChatSession, walkId: string) {
      const input = await readBody(request, raw => walkOpeningInput.safeParse(raw));
      const walk = await walkOrThrow(s, walkId);
      if (walk.status !== "active") throw new TopicChatError("chat_ended");
      return Response.json(await withOpening(s, walk, input.requestId, input.uiLanguage), { headers });
    },

    async reply(request: Request, s: ChatSession, walkId: string) {
      const input = await readBody(request, raw => walkReplyInput.safeParse(raw));
      const replyTo = input.replyTo.toLowerCase();
      const walk = await walkOrThrow(s, walkId);
      const known = await s.store.request(walkId, input.requestId);
      // A resend of an answer that landed gets the walk back, even when the reply to it closed the walk.
      if (known?.status !== "committed") {
        if (walk.status !== "active") throw new TopicChatError("chat_ended");
        const latest = latestAi(await s.store.messages(walkId, PROMPT_LINES));
        if (closedBy(latest)) {
          await s.store.endChat(s.userId, walkId);
          throw new TopicChatError("chat_ended");
        }
        if (s.balance.reconciliationRequired) throw new CreditError("credits_reconciliation_required");
        // The ceiling: an answer must never cost more than the person held when they sent it.
        if (s.balance.available < SCENE_WALK_PRICING.maxPoints) throw new CreditError("insufficient_credits");
        if (latest?.id !== replyTo) throw new TopicChatError("message_outdated");
      }
      const begun = await beginTurn(s, walk, input.requestId, "reply", replyTo, { text: input.text, support: input.support });
      let charged = 0, available = s.balance.available;
      if (begun === "started") {
        await limit(s, input.requestId, "reply");
        ({ charged, available } = await runTurn(s, walk, input.requestId, input.uiLanguage,
          { kind: "reply", answer: input.text, support: input.support }));
      }
      return Response.json({ ...await state(s, walkId, input.uiLanguage, available), charged }, { headers });
    },

    async express(request: Request, s: ChatSession, walkId: string) {
      const input = await readBody(request, raw => walkExpressInput.safeParse(raw));
      const walk = await walkOrThrow(s, walkId);
      const known = await s.store.request(walkId, input.requestId);
      // A resend of one that landed gets its result back, even after the walk ended.
      if (known?.status === "committed") {
        return Response.json({ ...await state(s, walkId, input.uiLanguage, s.balance.available), ...(known.result ?? {}) }, { headers });
      }
      if (walk.status !== "active") throw new TopicChatError("chat_ended");
      if (await s.store.assistsSinceAnswer(walkId) >= TOPIC_CHAT_FREE_ASSISTS) throw new TopicChatError("assist_limit");
      const { scene } = await playOrThrow(walk);
      const messages = await s.store.messages(walkId, PROMPT_LINES);
      const begun = await beginTurn(s, walk, input.requestId, "express", latestAi(messages)?.id ?? null, { text: input.idea });
      if (begun !== "started") {
        return Response.json({ ...await state(s, walkId, input.uiLanguage, s.balance.available), ...(begun.result ?? {}) }, { headers });
      }
      await limit(s, input.requestId, "free");
      const generated = await generate(s, input.requestId, () => deps.model().express({
        uiLanguage: input.uiLanguage, scene, partner: partnerOf(scene), transcript: walkTranscript(messages), idea: input.idea,
      }));
      // Kept on the request, not as a message, so a resend reads it back.
      const result = { express: generated.value };
      const landed = await s.store.commit({ requestId: input.requestId, chatId: walkId, messages: [], result });
      await record(s, input.requestId, generated.usage, 0, false);
      if (!landed) throw new TopicChatError("message_outdated");
      return Response.json({ ...await state(s, walkId, input.uiLanguage, s.balance.available), ...result }, { headers });
    },

    async stop(request: Request, s: ChatSession, walkId: string) {
      const input = await readBody(request, raw => walkStopInput.safeParse(raw));
      await walkOrThrow(s, walkId);
      return Response.json({ stopped: await s.store.stop(walkId, input.requestId) }, { headers });
    },

    async end(request: Request, s: ChatSession, walkId: string) {
      const input = await readBody(request, raw => walkEndInput.safeParse(raw));
      const walk = await walkOrThrow(s, walkId);
      // Whatever is still being written will not land, so it is never charged.
      if (walk.status === "active") await s.store.endChat(s.userId, walkId);
      return Response.json(await state(s, walkId, input.uiLanguage, s.balance.available), { headers });
    },
  };

  return async (request: Request, route: SceneWalkAction): Promise<Response> => {
    try {
      const userId = await deps.currentUserId();
      if (!userId) return Response.json({ error: "unauthorized" }, { status: 401, headers });
      const rejected = crossSiteRejection(request);
      if (rejected) return rejected;
      const s = await openChatSession(deps, userId);
      switch (route.action) {
        case "list": return await actions.list(request, s);
        case "start": return await actions.start(request, s);
        default: return await actions[route.action](request, s, route.walkId);
      }
    } catch (error) {
      return chatErrorResponse(error, SCENE_WALK_PRICING, deps.reportError);
    }
  };
}
