// The 地區 a user can pick (lib/destinations.ts), named in `?lang=`. Public
// and CDN-cacheable: the list is the same for everyone and changes only with
// a deploy. Apps read it to draw the 圖鑑 picker and each 地區's titles; one
// whose `targetLanguage` an app cannot show is the app's to leave out.

import { localizeDestinations } from "@/lib/destinations";
import { publicJson, readLang } from "@/lib/cache-headers";

export const runtime = "nodejs";
export const revalidate = 300;

export async function GET(req: Request) {
  return publicJson({ destinations: localizeDestinations(readLang(req)) }, req, true);
}
