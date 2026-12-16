// GET /api/scenes and GET /api/scenes/draft. The routes only wire this up.

import { publicJson } from "../cache-headers";
import { publicObjectUrl } from "../storage/public-objects";
import type { SceneCatalog, SceneChannel } from "./releases";
import { remember } from "./remember";

// Other catalogues may be served an hour stale (CATALOGUE_EDGE_CACHE). This one
// may not: taking back a bad 場面 has to reach the apps in minutes.
const EDGE_CACHE = "public, s-maxage=60";
const PRIVATE = { "Cache-Control": "private, no-store", "Vercel-CDN-Cache-Control": "no-store" };

export interface ScenesDependencies {
  catalog(channel: SceneChannel): Promise<SceneCatalog>;
  currentUserId(): Promise<string | null>;
  /** SCENE_DRAFT_USER_IDS: account ids, comma separated. */
  draftUserIds(): string | undefined;
  logError(error: unknown): void;
  now?: () => number;
}

export function createScenesHandlers(deps: ScenesDependencies) {
  // Apps fetch `<filesBase>/<file>`; the files are named by their own sha256.
  const read = async (channel: SceneChannel) => ({
    filesBase: publicObjectUrl("scene-media", "files"), ...await deps.catalog(channel),
  });
  const published = remember(() => read("published"), 60_000, deps.now);
  const unavailable = (error: unknown) => {
    deps.logError(error);
    return Response.json({ error: "scenes_unavailable" }, { status: 503, headers: PRIVATE });
  };

  return {
    async published(request: Request): Promise<Response> {
      try {
        const response = publicJson(await published(), request, true);
        response.headers.set("Vercel-CDN-Cache-Control", EDGE_CACHE);
        return response;
      } catch (error) {
        return unavailable(error);
      }
    },

    async draft(_request: Request): Promise<Response> {
      const userId = await deps.currentUserId();
      if (!userId) return Response.json({ error: "unauthorized" }, { status: 401, headers: PRIVATE });
      const allowed = (deps.draftUserIds() ?? "").split(",").map(id => id.trim()).filter(Boolean);
      if (!allowed.includes(userId)) return Response.json({ error: "forbidden" }, { status: 403, headers: PRIVATE });
      try {
        return Response.json(await read("draft"), { headers: PRIVATE });
      } catch (error) {
        return unavailable(error);
      }
    },
  };
}
