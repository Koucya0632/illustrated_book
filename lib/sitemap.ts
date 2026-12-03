// XML for the public sitemap (app/sitemap.xml/route.ts).
//
// The sitemap was a `sitemap.ts` metadata route, but Next doesn't compress
// metadata routes, so its ~360 KB of XML left Cloud Run uncompressed on every
// crawl. A Route Handler can compress it (lib/http/compress.ts); this writes
// the same XML Next's resolveSitemap did (tests/sitemap.test.ts compares them).

/** The fields Tuji uses. Add one here and in renderSitemap together. */
export interface SitemapEntry {
  url: string;
  changeFrequency?: "always" | "hourly" | "daily" | "weekly" | "monthly" | "yearly" | "never";
  priority?: number;
  images?: string[];
}

export function renderSitemap(entries: SitemapEntry[]): string {
  const hasImages = entries.some((entry) => entry.images?.length);
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"';
  if (hasImages) xml += ' xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"';
  xml += ">\n";
  for (const entry of entries) {
    xml += `<url>\n<loc>${entry.url}</loc>\n`;
    for (const image of entry.images ?? []) {
      xml += `<image:image>\n<image:loc>${image}</image:loc>\n</image:image>\n`;
    }
    if (entry.changeFrequency) xml += `<changefreq>${entry.changeFrequency}</changefreq>\n`;
    if (typeof entry.priority === "number") xml += `<priority>${entry.priority}</priority>\n`;
    xml += "</url>\n";
  }
  return `${xml}</urlset>\n`;
}
