import { readFileSync } from "node:fs";
import type { Sql, TransactionSql } from "postgres";
import { sha256 } from "./catalogue/publish/plan";
import { requireScopedSrsGeneration } from "./scoped-srs-generation";

const installedTables = [
  "atlas_reviewed_practice_cues", "atlas_scoped_answer_receipts", "atlas_scoped_answer_recoveries",
  "atlas_scoped_queue_releases", "atlas_srs_card_events", "atlas_srs_owners", "atlas_srs_reset_events",
  "atlas_srs_word_events", "user_atlas_scope_settings",
];

export function readScopedAtlasSchemaBundle() {
  const files = [
    "../scripts/drafts/user-atlas-scope-settings.sql",
    "../scripts/migrations/20261213_reviewed_practice_cues.sql",
    "../scripts/migrations/20261213_scoped_queue_releases.sql",
    "../docs/drafts/scoped-srs-owner/20261213_scoped_srs_install.sql",
    "../docs/drafts/scoped-srs-owner/20261214_authenticated_delete_fence.sql",
  ];
  const statements = files.map(path => readFileSync(new URL(path, import.meta.url), "utf8"));
  const digests = files.map((file,index) => [file,sha256(statements[index])]);
  // The standalone SRS SQL uses an outer transaction. The installer owns the
  // transaction containing all five files and the final schema check.
  const boundary = /^(--[^\n]*\n)BEGIN;\n([\s\S]*?)\nCOMMIT;\s*$/;
  if (!boundary.test(statements[3])) throw Error("Unexpected SRS migration transaction wrapper");
  statements[3] = statements[3].replace(boundary, "$1$2");
  return {statements, digests};
}

const parentReferences = [
  ["public.user_cards", "auth.users", ["user_id"], ["id"]],
  ["public.user_words", "auth.users", ["user_id"], ["id"]],
  ["public.user_entitlements", "auth.users", ["user_id"], ["id"]],
  ["public.user_entitlement_grants", "auth.users", ["user_id"], ["id"]],
  ["public.user_lifetime_entitlements", "auth.users", ["user_id"], ["id"]],
  ["public.credit_accounts", "auth.users", ["user_id"], ["id"]],
  ["public.credit_user_policies", "public.credit_accounts", ["user_id", "environment"], ["user_id", "environment"]],
] as const;

async function inspect(tx: TransactionSql) {
  const [context] = await tx`SELECT current_setting('session_replication_role') AS replication_role,
    has_schema_privilege('public','CREATE') AS public_create,
    to_regprocedure('auth.uid()') IS NOT NULL AS auth_uid,
    to_regclass('auth.sessions') IS NOT NULL AS auth_sessions`;
  if (context.replication_role !== "origin" || !context.public_create || !context.auth_uid || !context.auth_sessions) {
    throw Error("Scoped Atlas needs the normal PostgreSQL mode, public DDL access and the auth schema");
  }
  const [privileges] = await tx`SELECT
    has_function_privilege('auth.uid()','EXECUTE') AS uid,
    has_table_privilege('auth.users','SELECT') AND has_table_privilege('auth.users','UPDATE')
      AND has_table_privilege('auth.users','REFERENCES') AS parent,
    has_table_privilege('auth.sessions','SELECT') AND has_table_privilege('auth.sessions','UPDATE') AS sessions,
    has_table_privilege('public.words','REFERENCES') AS catalogue,
    has_table_privilege('public.user_cards','TRIGGER') AND has_table_privilege('public.user_words','TRIGGER') AS srs_triggers,
    NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('anon','authenticated')
      AND has_schema_privilege(oid,'public','CREATE')) AS public_schema_private`;
  if (Object.values(privileges).some(value => value !== true)) throw Error("Scoped Atlas schema prerequisites lack the necessary permissions");
  const refs = await tx`SELECT c.conrelid AS source, c.confrelid AS target,
      ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY AS k(n,pos)
        JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.n ORDER BY k.pos) AS source_cols,
      ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY AS k(n,pos)
        JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.n ORDER BY k.pos) AS target_cols
    FROM pg_constraint c WHERE c.contype='f' AND c.confdeltype='c' AND c.convalidated AND NOT c.condeferrable
      AND c.conrelid IN (SELECT to_regclass(source) FROM unnest(${parentReferences.map(([source]) => source)}::text[]) src(source))
      AND (SELECT count(*) FROM pg_trigger t WHERE t.tgconstraint=c.oid AND t.tgrelid=c.conrelid AND t.tgenabled IN ('O','A'))=2
      AND (SELECT count(*) FROM pg_trigger t WHERE t.tgconstraint=c.oid AND t.tgrelid=c.confrelid AND t.tgenabled IN ('O','A'))=2`;
  const ids = await tx`SELECT relation,to_regclass(relation)::oid AS oid
    FROM unnest(${[...new Set(parentReferences.flatMap(([source,target]) => [source,target]))]}::text[]) names(relation)`;
  const byName = new Map(ids.map(({relation,oid}) => [relation,String(oid)]));
  for (const [source,target,sourceCols,targetCols] of parentReferences) {
    if (!refs.some(ref => String(ref.source) === byName.get(source) && String(ref.target) === byName.get(target) &&
        JSON.stringify(ref.source_cols) === JSON.stringify(sourceCols) && JSON.stringify(ref.target_cols) === JSON.stringify(targetCols))) {
      throw Error(`Scoped Atlas requires the active account foreign key from ${source} to ${target}`);
    }
  }
  const tables = await tx`SELECT names.name, c.relkind, c.relrowsecurity,
      NOT EXISTS (SELECT 1 FROM pg_roles role WHERE role.rolname IN ('anon','authenticated')
        AND has_table_privilege(role.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) AS client_access_denied
    FROM unnest(${installedTables}::text[]) names(name)
    LEFT JOIN pg_class c ON c.oid=to_regclass('public.' || names.name)
    ORDER BY names.name`;
  const present = tables.filter(row => row.relkind !== null);
  if (present.length !== 0 && present.length !== installedTables.length) throw Error("Scoped Atlas schema is only partially installed");
  if (present.some(row => row.relkind !== "r" || !row.relrowsecurity || !row.client_access_denied)) {
    throw Error("Scoped Atlas tables do not meet the required access rules");
  }
  if (present.length) {
    await requireScopedSrsGeneration(tx);
    const [triggers] = await tx`SELECT count(*)::int AS configured FROM pg_trigger t
      WHERE NOT t.tgisinternal AND t.tgenabled IN ('O','A') AND (
        (t.tgrelid=to_regclass('public.atlas_reviewed_practice_cues') AND t.tgname='atlas_reviewed_practice_cue_immutable_trigger'
          AND t.tgtype=27 AND t.tgfoid=to_regprocedure('public.atlas_reviewed_practice_cue_immutable()')) OR
        (t.tgrelid=to_regclass('public.atlas_scoped_queue_releases') AND t.tgname='atlas_scoped_queue_release_immutable_trigger'
          AND t.tgtype=27 AND t.tgfoid=to_regprocedure('public.atlas_scoped_queue_release_immutable()')) OR
        (t.tgrelid=to_regclass('public.atlas_scoped_answer_receipts') AND t.tgname='atlas_scoped_receipt_immutable'
          AND t.tgtype=27 AND t.tgfoid=to_regprocedure('public.atlas_scoped_receipt_immutable()')) OR
        (t.tgrelid=to_regclass('public.atlas_scoped_answer_recoveries') AND t.tgname='atlas_scoped_recovery_delete_guard'
          AND t.tgtype=11 AND t.tgfoid=to_regprocedure('public.atlas_scoped_receipt_immutable()')))`;
    if (triggers.configured !== 4) throw Error("Scoped Atlas immutability triggers are unavailable");
  }
  return {installed: present.length === installedTables.length, tables: tables.map(row => ({name:row.name, present:row.relkind !== null}))};
}

/** Apply the pinned DDL on one connection with all checks in the transaction. */
export async function installScopedAtlasSchema(sql: Sql, statements: readonly string[], mode: "check" | "apply") {
  return sql.begin(async tx => {
    if (mode === "check") await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
    await tx`SET LOCAL search_path=public,pg_catalog`;
    await tx`SET LOCAL lock_timeout='750ms'`;
    await tx`SET LOCAL statement_timeout='15s'`;
    if (mode === "apply") {
      await tx`LOCK TABLE public.user_cards,public.user_words IN SHARE ROW EXCLUSIVE MODE NOWAIT`;
    }
    const before = await inspect(tx);
    if (mode === "check" || before.installed) return {...before, applied: false};
    if (statements.length !== 5) throw Error("Incomplete Scoped Atlas schema bundle");
    for (const statement of statements) await tx.unsafe(statement);
    const after = await inspect(tx);
    if (!after.installed) throw Error("Scoped Atlas schema installation did not complete");
    return {...after, applied: true};
  });
}
