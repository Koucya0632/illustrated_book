// 跟著 Moira 去旅遊: the destinations, their maps and 景點, localized via
// `?lang=` (lib/travel/destinations.ts). Public and CDN-cacheable like
// /api/categories — nothing here depends on who is asking; which spots this
// account may study is the client's to decide from `free` and its membership.
//
// A learner gets only their own 地區's (`?destination=`, or the one
// `?learning=` stands for): the spots name its places and the words are met
// there in its language. A 地區 with none answers an empty list, which is also
// what a client reads as "show no entry". Only 日本 has any today.
//
// A spot is `open` when the dictionary serves all of its words, so publishing
// the last word opens it on the next revalidation.

import { getAllCardWords } from "@/lib/data";
import type { UiLang } from "@/lib/settings";
import { DEFAULT_DESTINATION, learningDirectionFor } from "@/lib/destinations";
import { publicJson, readDestinationScope, readLang } from "@/lib/cache-headers";
import { FREE_STUDY_SPOTS } from "@/lib/study-membership";
import { TRAVEL_DESTINATIONS, localizeTravelDestinations } from "@/lib/travel/destinations";

export const runtime = "nodejs";
export const revalidate = 300;

export async function GET(req: Request) {
  const lang = readLang(req) as UiLang;
  const place = readDestinationScope(req) ?? DEFAULT_DESTINATION;
  const here = TRAVEL_DESTINATIONS.filter((d) => d.id === place);
  if (here.length === 0) return publicJson({ destinations: [] }, req);
  const words = await getAllCardWords(lang, learningDirectionFor(place));
  const destinations = localizeTravelDestinations(
    lang,
    new Set(words.map((w) => w.id)),
    FREE_STUDY_SPOTS,
    here,
  );
  return publicJson({ destinations }, req);
}
