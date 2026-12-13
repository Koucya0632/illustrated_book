import { getCurrentUserId } from "@/lib/current-user";
import { getSql } from "@/lib/db";
import { readAtlasScope, writeAtlasScope } from "@/lib/atlas-scope-settings-db";
import { createAtlasScopeSettingsHandlers } from "@/lib/atlas-scope-settings-handler";
import { scopedAtlasEnabled } from "@/lib/scoped-atlas-availability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const handlers = createAtlasScopeSettingsHandlers({
  enabled: scopedAtlasEnabled,
  authenticatedUser: getCurrentUserId,
  read: async (userId) => {
    const sql = getSql();
    if (!sql) throw new Error("database unavailable");
    return readAtlasScope(sql, userId);
  },
  write: async (userId, input) => {
    const sql = getSql();
    if (!sql) throw new Error("database unavailable");
    return writeAtlasScope(sql, userId, input);
  },
});

export const GET = handlers.GET;
export const PUT = handlers.PUT;
