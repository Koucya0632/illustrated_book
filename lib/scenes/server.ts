import "server-only";
import { getCurrentUserIdFast } from "../current-user";
import { getSql } from "../db";
import { createScenesHandlers } from "./http";
import { catalogFor } from "./releases";

export const scenesHandlers = createScenesHandlers({
  async catalog(channel) {
    const sql = getSql();
    if (!sql) throw new Error("DATABASE_URL is not set");
    return await catalogFor(sql, channel);
  },
  currentUserId: getCurrentUserIdFast,
  draftUserIds: () => process.env.SCENE_DRAFT_USER_IDS,
  logError: error => console.error("[scenes]", error),
});
