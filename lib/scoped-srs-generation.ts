import type { TransactionSql } from "postgres";

/** Configuration check, not proof against privileged historical tampering. */
export async function requireScopedSrsGeneration(tx:TransactionSql):Promise<void> {
  await tx`LOCK TABLE user_cards,user_words,atlas_srs_owners,atlas_srs_card_events,atlas_srs_word_events,atlas_srs_reset_events IN ACCESS SHARE MODE NOWAIT`;
  const [row]=await tx`SELECT
    current_setting('session_replication_role') AS replication_role,
    (SELECT count(*) FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgname='atlas_srs_card_event' AND t.tgenabled IN ('O','A') AND t.tgtype=29 AND t.tgrelid=to_regclass('user_cards') AND t.tgfoid=to_regprocedure('atlas_srs_record_card_event()')) AS card,
    (SELECT count(*) FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgname='atlas_srs_word_event' AND t.tgenabled IN ('O','A') AND t.tgtype=29 AND t.tgrelid=to_regclass('user_words') AND t.tgfoid=to_regprocedure('atlas_srs_record_word_event()')) AS word,
    (SELECT count(*) FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
      WHERE NOT t.tgisinternal AND t.tgname='atlas_srs_authenticated_delete_fence'
        AND t.tgenabled IN ('O','A') AND t.tgtype=10
        AND t.tgrelid IN (to_regclass('user_cards'),to_regclass('user_words'))
        AND p.oid=to_regprocedure('atlas_srs_fence_authenticated_delete()') AND p.prosecdef) AS delete_fence,
    (SELECT count(*) FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgname='atlas_srs_no_truncate' AND t.tgenabled IN ('O','A') AND t.tgtype=34 AND t.tgrelid IN (to_regclass('user_cards'),to_regclass('user_words')) AND t.tgfoid=to_regprocedure('atlas_srs_forbid_mutation()')) AS truncate_guard,
    (SELECT count(*) FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgname='atlas_srs_event_immutable' AND t.tgenabled IN ('O','A') AND t.tgtype=50 AND t.tgrelid IN (to_regclass('atlas_srs_card_events'),to_regclass('atlas_srs_word_events'),to_regclass('atlas_srs_reset_events')) AND t.tgfoid=to_regprocedure('atlas_srs_forbid_mutation()')) AS event_immutable,
    (SELECT count(*) FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgname='atlas_srs_event_delete_guard' AND t.tgenabled IN ('O','A') AND t.tgtype=11 AND t.tgrelid IN (to_regclass('atlas_srs_card_events'),to_regclass('atlas_srs_word_events'),to_regclass('atlas_srs_reset_events')) AND t.tgfoid=to_regprocedure('atlas_srs_guard_event_delete()')) AS event_delete,
    (SELECT count(*) FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgname='atlas_srs_owner_immutable' AND t.tgenabled IN ('O','A') AND t.tgtype=50 AND t.tgrelid=to_regclass('atlas_srs_owners') AND t.tgfoid=to_regprocedure('atlas_srs_forbid_mutation()')) AS owner_immutable,
    (SELECT count(*) FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgname='atlas_srs_owner_delete_guard' AND t.tgenabled IN ('O','A') AND t.tgtype=11 AND t.tgrelid=to_regclass('atlas_srs_owners') AND t.tgfoid=to_regprocedure('atlas_srs_guard_owner_delete()')) AS owner_delete,
    (SELECT count(*) FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgname='atlas_srs_owner_cleanup' AND t.tgenabled IN ('O','A') AND t.tgtype=9 AND t.tgdeferrable AND t.tginitdeferred AND t.tgrelid=to_regclass('atlas_srs_owners') AND t.tgfoid=to_regprocedure('atlas_srs_cleanup_owner()')) AS owner_cleanup,
    (SELECT count(*) FROM pg_constraint c WHERE c.contype='f' AND c.conrelid IN (to_regclass('user_cards'),to_regclass('user_words'),to_regclass('atlas_srs_owners'))
      AND c.confrelid=to_regclass('auth.users') AND c.confdeltype='c' AND c.convalidated AND NOT c.condeferrable
      AND c.conkey=ARRAY[(SELECT a.attnum FROM pg_attribute a WHERE a.attrelid=c.conrelid AND a.attname='user_id' AND NOT a.attisdropped)]::smallint[]
      AND c.confkey=ARRAY[(SELECT a.attnum FROM pg_attribute a WHERE a.attrelid=c.confrelid AND a.attname='id' AND NOT a.attisdropped)]::smallint[]
      AND (SELECT count(*) FROM pg_trigger t WHERE t.tgconstraint=c.oid AND t.tgrelid=c.conrelid AND t.tgenabled IN ('O','A'))=2
      AND (SELECT count(*) FROM pg_trigger t WHERE t.tgconstraint=c.oid AND t.tgrelid=c.confrelid AND t.tgenabled IN ('O','A'))=2) AS parent_fks`;
  if(row.replication_role!=="origin" || Number(row.parent_fks)!==3 || Number(row.card)!==1 || Number(row.word)!==1 || Number(row.delete_fence)!==2 || Number(row.truncate_guard)!==2 || Number(row.event_immutable)!==3 || Number(row.event_delete)!==3 || Number(row.owner_immutable)!==1 || Number(row.owner_delete)!==1 || Number(row.owner_cleanup)!==1)throw Error("SRS generation unavailable");
}
