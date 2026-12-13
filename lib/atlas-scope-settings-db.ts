import { randomUUID } from "node:crypto";
import type { Sql } from "postgres";
import type { AtlasScopeSettings, AtlasScopeWrite } from "./atlas-scope-settings";

interface ScopeRow { destination: AtlasScopeSettings["destination"]; learning_direction: AtlasScopeSettings["learningDirection"]; revision: string }
function mapped(row: ScopeRow): AtlasScopeSettings {
  return { destination: row.destination, learningDirection: row.learning_direction, revision: row.revision };
}

/** Callers supply a verified user ID and a server-owned database connection. */
export async function readAtlasScope(sql: Sql, userId: string): Promise<AtlasScopeSettings | null> {
  const rows = await sql<ScopeRow[]>`SELECT destination, learning_direction, revision::text AS revision
    FROM user_atlas_scope_settings WHERE user_id = ${userId}::uuid LIMIT 1`;
  return rows[0] ? mapped(rows[0]) : null;
}

/** Atomically create or compare-and-swap. A fresh UUID prevents version reuse. */
export async function writeAtlasScope(sql: Sql, userId: string, input: AtlasScopeWrite): Promise<AtlasScopeSettings | null> {
  const revision = randomUUID();
  const rows = input.expectedRevision === null
    ? await sql<ScopeRow[]>`INSERT INTO user_atlas_scope_settings (user_id, destination, learning_direction, revision)
        VALUES (${userId}::uuid, ${input.destination}, ${input.learningDirection}, ${revision}::uuid)
        ON CONFLICT (user_id) DO NOTHING RETURNING destination, learning_direction, revision::text AS revision`
    : await sql<ScopeRow[]>`UPDATE user_atlas_scope_settings
        SET destination = ${input.destination}, learning_direction = ${input.learningDirection}, revision = ${revision}::uuid, updated_at = now()
        WHERE user_id = ${userId}::uuid AND revision = ${input.expectedRevision}::uuid
        RETURNING destination, learning_direction, revision::text AS revision`;
  return rows[0] ? mapped(rows[0]) : null;
}
