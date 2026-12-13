import { regionalCatalogueActive } from "@/lib/australian-word-variants";
import { explicitAtlasSearchRoute } from "@/lib/explicit-atlas-search-route";
// Word search. The result set is scoped to a learning direction — the SQL
// resolves ids, then filters them against `getAllCardWords(lang, direction)` —
// so 搜尋日文 and 搜尋英文 return different rows for the same query.
//
// That scope comes from `?lang=` / `?learning=` when the caller sends them, and
// from the caller's stored settings when it does not. Reading only the stored
// settings, as this route used to, had two consequences: a client that had just
// switched 學習語言 kept getting the old direction's rows until its debounced
// settings POST landed, and the response varied per user while the handler
// asked for `Cache-Control: public` — an invitation for a shared cache to hand
// one user's language slice to another. Next strips the directives off a
// searchParam-reading handler but kept the bare `public`, so the grant was live
// in production and the s-maxage that was supposed to bound it was not.
//
// Successful responses are shared-cacheable only when both language parameters
// are present; failures use no-store so an outage cannot be cached.

import { searchCardWordsAsync } from "@/lib/data";
import { AUSTRALIAN_RENTAL_WORDS, legacyRentalWordVisible } from "@/lib/australian-categories";
import { dbEnabled } from "@/lib/db";
import { getCurrentUserId } from "@/lib/current-user";
import { getSettings } from "@/lib/users-db";
import { DEFAULT_SETTINGS } from "@/lib/settings";
import {
  CATALOGUE_CLIENT_CACHE,
  CATALOGUE_EDGE_CACHE,
  hasExplicitLanguageScope,
  readLang,
  readLearningDirection,
} from "@/lib/cache-headers";
import { NextResponse } from "next/server";
import { parseIntParam } from "@/lib/http/int-param";

export const runtime = "nodejs";
// Per-user settings can still influence the payload (a caller that sends no
// `learning`), so the route must run dynamically rather than be prerendered.
export const dynamic = "force-dynamic";

async function readCallerSettings() {
  const userId = await getCurrentUserId();
  return userId ? await getSettings(userId) : DEFAULT_SETTINGS;
}

export async function GET(req: Request) {
  const blocked = await explicitAtlasSearchRoute(req);
  if (blocked) return blocked;
  const url = new URL(req.url);
  const q = (url.searchParams.get("q") ?? "").trim();
  // Ceiling matches DAILY_GOAL_MAX-style upper bound: SearchClient's "顯示
  // 更多" path may bump limit by 50 each click up to 200.
  const limit = parseIntParam(url.searchParams.get("limit"), 50, { max: 200 });

  if (!q) {
    return NextResponse.json({ results: [], query: "", limit }, regionalCatalogueActive
      ? { headers: { "Cache-Control": "no-store", "Vercel-CDN-Cache-Control": "no-store" } }
      : undefined);
  }

  try {
    // Only look the user up when the request did not say. Shipped iOS builds
    // (≤1.0.4) and any old link send neither param and must keep working.
    const settings = hasExplicitLanguageScope(req)
      ? DEFAULT_SETTINGS
      : await readCallerSettings();

    const direction = readLearningDirection(req, settings.learningDirection);
    if (direction === "zh-ja" && !dbEnabled()) throw new Error("Japanese catalogue requires the database");
    const candidates = await searchCardWordsAsync(
      q,
      { limit, excludeIds: legacyRentalWordVisible(AUSTRALIAN_RENTAL_WORDS[0], req.url) ? [] : AUSTRALIAN_RENTAL_WORDS },
      readLang(req, settings.uiLang),
      direction,
    );
    const results = candidates.filter((word) => legacyRentalWordVisible(word.id, req.url));
    return NextResponse.json({ results, query: q, limit }, {
      headers: regionalCatalogueActive
        ? { "Cache-Control": "no-store", "Vercel-CDN-Cache-Control": "no-store" }
        : hasExplicitLanguageScope(req)
        ? { "Cache-Control": CATALOGUE_CLIENT_CACHE, "Vercel-CDN-Cache-Control": CATALOGUE_EDGE_CACHE }
        : { "Cache-Control": "private, max-age=60" },
    });
  } catch (err) {
    console.warn("[api/search] failed", err);
    return NextResponse.json({ error: "search failed" }, { status: 503, headers: { "Cache-Control": "no-store", "Vercel-CDN-Cache-Control": "no-store" } });
  }
}
