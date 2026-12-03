import { unstable_cache } from "next/cache";
import { getCategoriesFromDb } from "@/lib/categories-db";
import { getAllWords } from "@/lib/data";
import { compressedResponse } from "@/lib/http/compress";
import { SITE_URL, isPublicTopicCategory } from "@/lib/site";
import { renderSitemap, type SitemapEntry } from "@/lib/sitemap";
import { loadTravelSite } from "@/lib/travel/site";

// Compression follows each request's Accept-Encoding, so the response is built
// per request. The XML is cached for a day, as the metadata route's
// `revalidate = 86400` did: the catalogue changes a few times a week at most.
export const dynamic = "force-dynamic";

async function sitemapEntries(): Promise<SitemapEntry[]> {
  const [categories, words, travel] = await Promise.all([
    getCategoriesFromDb("zh-Hant"),
    getAllWords("zh-Hant"),
    loadTravelSite("zh-Hant"),
  ]);

  return [
    { url: SITE_URL, changeFrequency: "weekly", priority: 1 },
    ...categories
      .filter((c) => isPublicTopicCategory(c.id))
      .map((c) => ({
        url: `${SITE_URL}/category/${c.id}`,
        changeFrequency: "weekly" as const,
        priority: 0.8,
      })),
    ...words.map((w) => ({
      url: `${SITE_URL}/word/${encodeURIComponent(w.id)}`,
      changeFrequency: "monthly" as const,
      priority: 0.6,
      ...(w.imageUrl ? { images: [w.imageUrl] } : {}),
    })),
    // 跟著 Moira 去旅遊: only what has a page — a closed spot has none.
    ...(travel.cities.length > 0
      ? [{ url: `${SITE_URL}/travel`, changeFrequency: "weekly" as const, priority: 0.7 }]
      : []),
    ...travel.cities.flatMap((city) => [
      { url: `${SITE_URL}/travel/${city.id}`, changeFrequency: "weekly" as const, priority: 0.7 },
      ...city.spots
        .filter((spot) => spot.open)
        .map((spot) => ({
          url: `${SITE_URL}/travel/${city.id}/${spot.id}`,
          changeFrequency: "weekly" as const,
          priority: 0.8,
        })),
    ]),
    { url: `${SITE_URL}/support`, changeFrequency: "yearly", priority: 0.3 },
    { url: `${SITE_URL}/privacy`, changeFrequency: "yearly", priority: 0.1 },
    { url: `${SITE_URL}/terms`, changeFrequency: "yearly", priority: 0.1 },
  ];
}

const sitemapXml = unstable_cache(async () => renderSitemap(await sitemapEntries()), ["sitemap-xml"], {
  revalidate: 86400,
});

export async function GET(req: Request) {
  return compressedResponse(await sitemapXml(), req, {
    headers: {
      "Content-Type": "application/xml",
      "Cache-Control": "public, max-age=0, must-revalidate",
    },
  });
}
