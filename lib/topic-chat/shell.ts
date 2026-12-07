// What 主題對話 and 走一遍 share: opening a person's session, reading a request
// body, refusing cross-site writes, charging a landed reply, beginning a
// generation, and turning errors into responses. Each caller passes its own
// pricing and charge key.

import { CreditError } from "../credits/policy";
import type { CreditAccount, CreditBalance, CreditTransaction } from "../credits/wallet";
import { readLimitedJson, RequestBodyTooLargeError } from "../request-body";
import { usagePoints, type AssistantUsage } from "../assistant/pricing";
import { TOPIC_CHAT_MAX_BODY_BYTES, TopicChatError, type RequestKind, type TopicChatErrorCode } from "./contracts";
import type { ChatRow, RequestRow, TopicChatStore } from "./store";
import type { TopicChatDependencies } from "./service";

export const NO_STORE = { "Cache-Control": "private, no-store" };
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface Wallet {
  readWallet(account: CreditAccount): Promise<CreditBalance>;
  transact<T>(account: CreditAccount, run: (scope: CreditTransaction) => Promise<T>): Promise<T>;
}

/** One request's view of the person: who, their wallet, and the chats they can reach. */
export interface ChatSession {
  userId: string;
  account: CreditAccount;
  wallet: Wallet;
  balance: CreditBalance;
  store: TopicChatStore;
}

export function errorStatus(code: TopicChatErrorCode): number {
  switch (code) {
    case "invalid_topic_chat_request": return 400;
    case "chat_not_found": return 404;
    case "scene_unavailable": return 404;
    case "rate_limited": return 429;
    case "assistant_unavailable": return 503;
    default: return 409;
  }
}

export async function openChatSession(
  deps: Pick<TopicChatDependencies, "config" | "enabled" | "wallet" | "store">, userId: string,
): Promise<ChatSession> {
  const config = deps.config(userId);
  if (config.mode !== "live" || !deps.enabled()) throw new CreditError("credits_disabled");
  const account: CreditAccount = { userId, environment: config.environment };
  const wallet = deps.wallet();
  // Also the membership gate: a wallet that is not on 罐頭點數 throws `credits_not_enrolled`.
  const balance = await wallet.readWallet(account);
  return { userId, account, wallet, balance, store: deps.store() };
}

export async function readBody<T>(request: Request, parse: (raw: unknown) => { success: true; data: T } | { success: false }): Promise<T> {
  let raw: unknown;
  try {
    raw = await readLimitedJson(request, TOPIC_CHAT_MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError || error instanceof SyntaxError) {
      throw new TopicChatError("invalid_topic_chat_request");
    }
    throw error;
  }
  const parsed = parse(raw);
  if (!parsed.success) throw new TopicChatError("invalid_topic_chat_request");
  return parsed.data;
}

/** A write from another site is refused with 403; anything else passes (null). */
export function crossSiteRejection(request: Request): Response | null {
  if (request.method === "GET") return null;
  const origin = request.headers.get("origin");
  if (request.headers.get("sec-fetch-site") === "cross-site" ||
      (origin !== null && origin !== new URL(request.url).origin)) {
    return Response.json({ error: "forbidden" }, { status: 403, headers: NO_STORE });
  }
  return null;
}

export function chatErrorResponse(
  error: unknown, pricing: { minPoints: number; maxPoints: number }, reportError: (error?: unknown) => void,
): Response {
  if (error instanceof TopicChatError) {
    const retry: Record<string, string> = error.retryAfterSeconds ? { "Retry-After": String(error.retryAfterSeconds) } : {};
    return Response.json({ error: error.code }, { status: errorStatus(error.code), headers: { ...NO_STORE, ...retry } });
  }
  if (error instanceof CreditError) {
    const status = error.code === "credits_disabled" ? 404 :
      ["credits_not_enrolled", "benefit_ineligible"].includes(error.code) ? 403 :
        error.code === "insufficient_credits" ? 409 : 503;
    return Response.json({ error: error.code, minPoints: pricing.minPoints, maxPoints: pricing.maxPoints },
      { status, headers: NO_STORE });
  }
  reportError(error);
  return Response.json({ error: "assistant_unavailable" }, { status: 503, headers: NO_STORE });
}

/** Charges a committed reply what its tokens cost, never more than the person holds. */
export async function chargeTurn(
  s: ChatSession, key: string, usage: AssistantUsage, pricing: Parameters<typeof usagePoints>[1],
): Promise<{ charged: number; available: number }> {
  const points = Math.min(usagePoints(usage, pricing), s.balance.available);
  if (points <= 0) return { charged: 0, available: s.balance.available };
  try {
    const settled = await s.wallet.transact(s.account, async scope => {
      await scope.reserve(key, points);
      return scope.settle(key, "commit");
    });
    return { charged: points, available: settled.wallet.available };
  } catch (error) {
    // The reply is saved and was paid for upstream; losing a point to a race
    // beats withholding it. A retry of a request already charged lands here too.
    if (error instanceof CreditError && ["insufficient_credits", "idempotency_conflict"].includes(error.code)) {
      return { charged: 0, available: s.balance.available };
    }
    throw error;
  }
}

/**
 * Begins a generation, or reports what became of an earlier send of the
 * same request id: "done" when it already landed, an error when it was
 * overtaken. Throws `chat_busy` when something else is being written.
 */
export async function beginTurn(s: ChatSession, chat: ChatRow, requestId: string, kind: RequestKind,
  anchor: string | null, payload: Record<string, unknown> | null): Promise<"started" | RequestRow> {
  const begun = await s.store.begin({
    requestId, chatId: chat.id, kind, topicVersion: chat.topicVersion, anchorMessageId: anchor, payload,
  });
  if (begun.state === "busy") throw new TopicChatError("chat_busy");
  if (begun.state === "started") return "started";
  const earlier = begun.request;
  if (earlier.status === "committed" || earlier.status === "pending") return earlier;
  throw new TopicChatError("request_stale");
}
