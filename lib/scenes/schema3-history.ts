import type postgres from "postgres";

export type Schema3HistoryRow = {
  scene_id: string;
  revision: number;
  status: string;
  invalid_questions: number;
  metadata_matches: boolean;
};

/** Read only; results describe this connection's snapshot, not its identity or other databases. */
export async function inspectSchema3History(sql: postgres.Sql) {
  return sql.begin("read only", async tx => {
    const [context] = await tx<{ database: string; read_only: string; observed_at: Date; available: boolean }[]>`
      SELECT current_database() AS database, current_setting('transaction_read_only') AS read_only,
        current_timestamp AS observed_at, to_regclass('public.scene_releases') IS NOT NULL AS available`;
    if (context.read_only !== "on") throw new Error("read-only transaction required");
    if (!context.available) return { ...context, rows: [] as Schema3HistoryRow[] };
    const rows = await tx<Schema3HistoryRow[]>`
      SELECT scene_id, revision, status,
        CASE WHEN jsonb_typeof(package #> '{scene,questions}') IS DISTINCT FROM 'array' THEN -1
        ELSE (SELECT count(*)::int FROM jsonb_array_elements(package #> '{scene,questions}') AS q
          WHERE CASE WHEN jsonb_typeof(q -> 'wordIds') IS DISTINCT FROM 'array' THEN true
            ELSE EXISTS (SELECT 1 FROM jsonb_array_elements(q -> 'wordIds') AS word
              WHERE jsonb_typeof(word) IS DISTINCT FROM 'string') END) END AS invalid_questions,
        COALESCE((package #> '{scene,schemaVersion}') = to_jsonb(schema_version), false) AS metadata_matches
      FROM public.scene_releases WHERE schema_version = 3 ORDER BY scene_id, revision`;
    return { ...context, rows };
  });
}
