import type { TransactionSql } from "postgres";

/** Candidate: fail closed unless all parent FKs needed to fence inserts exist. */
export async function lockScopedEntitlements(tx: TransactionSql, subject: string): Promise<void> {
  const parent = await tx`SELECT id FROM auth.users WHERE id=${subject}::uuid FOR UPDATE NOWAIT`;
  if (parent.length !== 1) throw Error("account unavailable");
  const [configuration] = await tx`SELECT to_regclass('credit_accounts') IS NOT NULL AS accounts,
    to_regclass('credit_user_policies') IS NOT NULL AS policies`;
  // A concurrently created optional policy table could otherwise appear after
  // this check. Until installation is coordinated, absent tables fail closed.
  if (!configuration.accounts || !configuration.policies) throw Error("credit schema unavailable");
  await tx`LOCK TABLE user_entitlements,user_entitlement_grants,user_lifetime_entitlements IN ACCESS SHARE MODE NOWAIT`;
  if (configuration.accounts) await tx`LOCK TABLE credit_accounts,credit_user_policies IN ACCESS SHARE MODE NOWAIT`;
  const [metadata] = await tx`SELECT current_setting('session_replication_role') AS role,
    (SELECT count(DISTINCT c.conrelid) FROM pg_constraint c WHERE c.contype='f' AND c.conrelid IN
      (to_regclass('user_entitlements'),to_regclass('user_entitlement_grants'),to_regclass('user_lifetime_entitlements'),to_regclass('credit_accounts'))
      AND c.confrelid=to_regclass('auth.users') AND c.confdeltype='c' AND c.convalidated AND NOT c.condeferrable
      AND c.conkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid=c.conrelid AND attname='user_id' AND NOT attisdropped)]::smallint[]
      AND c.confkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid=c.confrelid AND attname='id' AND NOT attisdropped)]::smallint[]
      AND (SELECT count(*) FROM pg_trigger t WHERE t.tgconstraint=c.oid AND t.tgrelid=c.conrelid AND t.tgenabled IN ('O','A'))=2
      AND (SELECT count(*) FROM pg_trigger t WHERE t.tgconstraint=c.oid AND t.tgrelid=c.confrelid AND t.tgenabled IN ('O','A'))=2) AS parents,
    (SELECT count(*) FROM pg_constraint c WHERE c.contype='f' AND c.conrelid=to_regclass('credit_user_policies')
      AND c.confrelid=to_regclass('credit_accounts') AND c.confdeltype='c' AND c.convalidated AND NOT c.condeferrable
      AND c.conkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid=c.conrelid AND attname='user_id' AND NOT attisdropped),
                         (SELECT attnum FROM pg_attribute WHERE attrelid=c.conrelid AND attname='environment' AND NOT attisdropped)]::smallint[]
      AND c.confkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid=c.confrelid AND attname='user_id' AND NOT attisdropped),
                          (SELECT attnum FROM pg_attribute WHERE attrelid=c.confrelid AND attname='environment' AND NOT attisdropped)]::smallint[]
      AND (SELECT count(*) FROM pg_trigger t WHERE t.tgconstraint=c.oid AND t.tgrelid=c.conrelid AND t.tgenabled IN ('O','A'))=2
      AND (SELECT count(*) FROM pg_trigger t WHERE t.tgconstraint=c.oid AND t.tgrelid=c.confrelid AND t.tgenabled IN ('O','A'))=2) AS credit_fk`;
  if (metadata.role !== "origin" || Number(metadata.parents) !== 4 || Number(metadata.credit_fk) !== 1)
    throw Error("entitlement fencing unavailable");
  await tx`SELECT user_id FROM user_entitlements WHERE user_id=${subject}::uuid FOR UPDATE NOWAIT`;
  await tx`SELECT user_id FROM user_entitlement_grants WHERE user_id=${subject}::uuid FOR UPDATE NOWAIT`;
  await tx`SELECT user_id FROM user_lifetime_entitlements WHERE user_id=${subject}::uuid FOR UPDATE NOWAIT`;
  if (configuration.accounts) {
    await tx`SELECT user_id FROM credit_accounts WHERE user_id=${subject}::uuid ORDER BY environment FOR UPDATE NOWAIT`;
    await tx`SELECT user_id FROM credit_user_policies WHERE user_id=${subject}::uuid ORDER BY environment FOR UPDATE NOWAIT`;
  }
}
