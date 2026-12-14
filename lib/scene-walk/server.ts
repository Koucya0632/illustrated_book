import { aiErrorSummary } from "@/lib/assistant/error-summary";
import { getEffectiveEntitlement } from "@/lib/atlas/entitlement";
import { getCurrentUserIdFast } from "@/lib/current-user";
import { getSql } from "@/lib/db";
import { createAssistantUsageLog } from "../assistant/usage";
import { CreditError, userCreditConfig } from "../credits/policy";
import { createCreditWallet } from "../credits/wallet";
import { topicChatRateLimit } from "../topic-chat/server";
import { createTopicChatStore } from "../topic-chat/store";
import { createSceneWalkModel, type SceneWalkModel } from "./model";
import { createSceneSource, type SceneSource } from "./scene-source";
import { createSceneWalkHandler } from "./service";

/** Off unless switched on with 主題對話 and given a key — a deploy without any of them answers 404. */
const enabled = () => process.env.SCENE_WALK_ENABLED === "true" && process.env.TOPIC_CHAT_ENABLED === "true" &&
  Boolean(process.env.ANTHROPIC_API_KEY);

function sqlOrThrow() {
  const sql = getSql();
  if (!sql) throw new CreditError("credits_unavailable");
  return sql;
}

let model: SceneWalkModel | undefined;
let scenes: SceneSource | undefined;

export const handleSceneWalkRequest = createSceneWalkHandler({
  currentUserId: getCurrentUserIdFast,
  config: userCreditConfig,
  enabled,
  wallet: () => createCreditWallet(sqlOrThrow()),
  store: () => createTopicChatStore(sqlOrThrow()),
  model: () => (model ??= createSceneWalkModel()),
  scenes: () => (scenes ??= createSceneSource(sqlOrThrow())),
  hasLifetime: async userId => (await getEffectiveEntitlement(userId)).hasLifetime,
  rateLimit: topicChatRateLimit,
  record: entry => createAssistantUsageLog(sqlOrThrow())(entry),
  reportError: error => console.error("[scene-walk] request failed", aiErrorSummary(error)),
});
