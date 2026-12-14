/**
 * Reads once and gives that answer for `ms`, so a busy minute costs one query.
 * The site sits behind Cloudflare, which does not cache the API, so nothing in
 * front of the process does this. A failed read is forgotten.
 *
 * `maxAge` asks for a younger answer than usual; 0 always reads again.
 */
export function remember<T>(read: () => Promise<T>, ms: number, now: () => number = Date.now) {
  let kept: { at: number; value: Promise<T> } | null = null;
  return (maxAge = ms): Promise<T> => {
    const asked = now();
    if (kept && asked - kept.at < maxAge) return kept.value;
    const reading = { at: asked, value: read() };
    kept = reading;
    reading.value.catch(() => { if (kept === reading) kept = null; });
    return reading.value;
  };
}
