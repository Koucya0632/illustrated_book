import { parseAtlasScopeWrite, type AtlasScopeSettings, type AtlasScopeWrite } from "./atlas-scope-settings";

interface Dependencies {
  enabled: () => boolean;
  authenticatedUser: () => Promise<string | null>;
  read: (userId: string) => Promise<AtlasScopeSettings | null>;
  write: (userId: string, input: AtlasScopeWrite) => Promise<AtlasScopeSettings | null>;
}

const headers = { "Cache-Control": "no-store", "Vercel-CDN-Cache-Control": "no-store" };
const reply = (body: unknown, status = 200) => Response.json(body, { status, headers });

/** Separate scope settings never modify the legacy full-settings endpoint. */
export function createAtlasScopeSettingsHandlers(deps: Dependencies) {
  async function user() {
    const id = await deps.authenticatedUser();
    if (!id) return { response: reply({ error: "unauthorized" }, 401) } as const;
    if (!deps.enabled()) return { response: reply({ error: "unavailable" }, 404) } as const;
    return { id } as const;
  }
  return {
    async GET() {
      try {
        const identity = await user();
        if (identity.response) return identity.response;
        return reply({ subject: identity.id, scope: await deps.read(identity.id) });
      } catch {
        return reply({ error: "unavailable" }, 503);
      }
    },
    async PUT(req: Request) {
      try {
        const identity = await user();
        if (identity.response) return identity.response;
        let body: unknown;
        try { body = await req.json(); } catch { return reply({ error: "invalid body" }, 400); }
        const input = parseAtlasScopeWrite(body);
        if (!input) return reply({ error: "invalid scope" }, 400);
        // The subject from authentication alone authorizes the DB access.
        // Reject a request captured under another account before touching DB.
        if (input.intendedSubject.toLowerCase() !== identity.id.toLowerCase()) return reply({ error: "subject mismatch" }, 403);
        const { destination, learningDirection, expectedRevision } = input;
        const scope = await deps.write(identity.id, { destination, learningDirection, expectedRevision });
        return scope ? reply({ subject: identity.id, scope }) : reply({ error: "conflict" }, 409);
      } catch {
        return reply({ error: "unavailable" }, 503);
      }
    },
  };
}
