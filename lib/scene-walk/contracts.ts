// 走一遍's wire contract — /api/scene-walk. The iOS and Android apps decode these
// types, so names and optionality are the contract.
//
// 走一遍 is Moira playing the other person in a 場面; it shares the topic chat's
// conversation store and request-id rules (see ../topic-chat/contracts).

import { z } from "zod";
import type { ChatOffer, ChatOption, ChatStatus, PendingRequest, TargetText } from "../topic-chat/contracts";
import { requestId, uiLanguage } from "../topic-chat/contracts";
import type { WalkPartner } from "./content";

export const WALK_SUPPORT_KINDS = ["subtitles", "slow", "example", "express", "option", "again"] as const;
export type WalkSupport = (typeof WALK_SUPPORT_KINDS)[number];
/** 「請再說一次」 is sent as this sentence; it is never counted as a miss. */
export const WALK_AGAIN_TEXT = "すみません、もう一度お願いします";

export const walkStartInput = z.object({
  requestId, uiLanguage,
  sceneId: z.string().regex(/^[a-z0-9-]{1,60}$/),
  sceneRevision: z.number().int().min(1),
  entry: z.enum(["done", "detail", "again"]),
  fresh: z.boolean(),
}).strict();
export const walkOpeningInput = z.object({ requestId, uiLanguage }).strict();
export const walkReplyInput = z.object({
  requestId, uiLanguage,
  text: z.string().trim().min(1).max(300),
  replyTo: z.string().uuid(),
  support: z.array(z.enum(WALK_SUPPORT_KINDS)).max(6),
}).strict();
export const walkExpressInput = z.object({ requestId, uiLanguage, idea: z.string().trim().min(1).max(300) }).strict();
export const walkStopInput = z.object({ requestId }).strict();
export const walkEndInput = z.object({ requestId, uiLanguage }).strict();

/** 存在 topic_chat_messages.body。optionFits 只在伺服器，送出前拿掉。 */
export interface WalkTurnBody {
  line: TargetText;
  questionId?: string;
  options: ChatOption[];
  optionFits: boolean[];
  example?: TargetText;
  closing: boolean;
}
/** answered 只在伺服器：這一回有沒有對上 Moira 上一句問的問句。 */
export interface WalkUserBody {
  text: string;
  support: WalkSupport[];
  answered?: { questionId: string; fits: boolean };
}
/** `questionId` is not sent: the app has no use for it, and it would hint which question this line asks. */
export interface WalkMessage {
  id: string;
  kind: "ai" | "user";
  createdAt: string;
  ai?: Omit<WalkTurnBody, "optionFits" | "questionId">;
  user?: Omit<WalkUserBody, "answered">;
}
export interface WalkRecap {
  /** 路線順序 */
  listening: { questionId: string; asked: boolean; understood: boolean }[];
  /** 「要看畫面的」 */
  screen: { questionId: string; asked: boolean }[];
}
export interface WalkSummary {
  id: string;
  sceneId: string;
  sceneTitle: string;
  routeId: string;
  routeTitle: string;
  status: ChatStatus;
  createdAt: string;
  updatedAt: string;
  answers: number;
  spent: number;
}
export interface WalkState {
  walk: WalkSummary;
  partner: WalkPartner;
  intent: string;
  messages: WalkMessage[];
  pending?: PendingRequest;
  needsOpening: boolean;
  assistsLeft: number;
  offer: ChatOffer;
  recap: WalkRecap;
}
export interface WalkList {
  walks: WalkSummary[];
  offer: ChatOffer;
}
