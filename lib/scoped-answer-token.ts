import { createHmac, timingSafeEqual } from "node:crypto";

export type ScopedAnswerGrant = {
  v: 1; subject: string; sessionId: string; destination: "japan" | "australia"; learning: "zh-en" | "zh-ja";
  ui: "zh-Hant" | "zh-Hans" | "en" | "ja"; scopeRevision: string; releaseRevision: string;
  cardId: number; wordId: string; expiresAt: number;
  grantId: string; cueRevision: string;
  ownerId?: string; cardEvents?: string; wordEvents?: string; resetEvents?: string;
  baselineWordSha256?: string;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function valid(v: ScopedAnswerGrant): boolean {
  return !!v && v.v === 1 && uuid.test(v.subject) && uuid.test(v.sessionId) && uuid.test(v.scopeRevision) && uuid.test(v.releaseRevision) && uuid.test(v.grantId) && uuid.test(v.cueRevision) &&
    ["japan", "australia"].includes(v.destination) && ["zh-en", "zh-ja"].includes(v.learning) &&
    ["zh-Hant", "zh-Hans", "en", "ja"].includes(v.ui) && Number.isSafeInteger(v.cardId) && v.cardId > 0 &&
    typeof v.wordId === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(v.wordId) && Number.isSafeInteger(v.expiresAt) &&
    (v.baselineWordSha256===undefined || (v.cueRevision===v.releaseRevision &&
      typeof v.baselineWordSha256==="string" && /^[a-f0-9]{64}$/.test(v.baselineWordSha256))) &&
    ((v.ownerId===undefined && v.cardEvents===undefined && v.wordEvents===undefined && v.resetEvents===undefined) || (typeof v.ownerId==="string" && uuid.test(v.ownerId) && typeof v.cardEvents==="string" && typeof v.wordEvents==="string" && typeof v.resetEvents==="string" && /^(0|[1-9][0-9]{0,18})$/.test(v.cardEvents) && /^(0|[1-9][0-9]{0,18})$/.test(v.wordEvents) && /^(0|[1-9][0-9]{0,18})$/.test(v.resetEvents)));
}
function key(secret: string): Buffer {
  const value = Buffer.from(secret, "base64url");
  if (value.length < 32 || value.toString("base64url") !== secret) throw Error("scoped signing key unavailable");
  return value;
}
export function hasScopedAnswerSigningKey(secret: string): boolean {
  try { key(secret); return true; } catch { return false; }
}
export function signScopedAnswerGrant(grant: ScopedAnswerGrant, secret: string): string {
  if (!valid(grant)) throw Error("invalid grant");
  const body = Buffer.from(JSON.stringify(grant)).toString("base64url");
  return `${body}.${createHmac("sha256", key(secret)).update(body).digest("base64url")}`;
}
export function verifyScopedAnswerGrant(token: unknown, secret: string, now = Date.now(), allowExpired = false): ScopedAnswerGrant {
  if (typeof token !== "string" || token.length > 4096) throw Error("invalid grant");
  const parts = token.split(".");
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]+$/.test(parts[1])) throw Error("invalid grant");
  const expected = createHmac("sha256", key(secret)).update(parts[0]).digest();
  const actual = Buffer.from(parts[1], "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw Error("invalid grant");
  const parsed = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as ScopedAnswerGrant;
  if (!valid(parsed) || (!allowExpired && parsed.expiresAt <= now)) throw Error("invalid grant");
  return parsed;
}
