/** Bound the entire public read, including streaming. A failure must abort publication. */
export async function readPublicSceneObject(
  url: string,
  fetcher: typeof fetch = fetch,
  timeoutMs = 10_000,
  maxBytes = 5_000_000,
): Promise<Buffer> {
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("scene object read timed out"));
    }, timeoutMs);
  });
  const read = async (): Promise<Buffer> => {
    const response = await fetcher(url, { cache: "no-store", redirect: "error", signal: controller.signal });
    if (controller.signal.aborted) {
      if (response.body) void response.body.cancel().catch(() => {});
      throw new Error("scene object read aborted");
    }
    if (!response.ok) throw new Error(`cannot read scene object: HTTP ${response.status}`);
    const length = response.headers.get("content-length");
    if (length !== null && /^\d+$/.test(length) && Number(length) > maxBytes) throw new Error("scene object exceeds the allowed size");
    if (!response.body) throw new Error("scene object has no response body");
    reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    for (;;) {
      const next = await reader.read();
      if (controller.signal.aborted) throw new Error("scene object read aborted");
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes) throw new Error("scene object exceeds the allowed size");
      chunks.push(Buffer.from(next.value));
    }
    return Buffer.concat(chunks, size);
  };
  try {
    return await Promise.race([read(), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort();
    // Cancellation must not itself extend the transaction if a transport stalls.
    if (reader) void reader.cancel().catch(() => {});
  }
}
