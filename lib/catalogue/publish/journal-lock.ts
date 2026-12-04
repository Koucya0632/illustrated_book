import type postgres from "postgres";

type Sql = ReturnType<typeof postgres>;
const activeLockClients = new WeakSet<Sql>();

/** Use a dedicated connection for session-lock ownership and verify it before
 * mutating release state. The pool can reconnect after a dropped connection. */
export async function withPublishJournalLock<T>(
  lockSql: Sql,
  series: string,
  run: (assertHeld: () => Promise<void>) => Promise<T>,
): Promise<T> {
  if (lockSql.options.max !== 1) throw new Error("publisher requires a single-connection journal lock client");
  if (activeLockClients.has(lockSql)) throw new Error("release is locked by another publisher");
  activeLockClients.add(lockSql);
  // The pool can reconnect safely. Recheck the backend PID and lock after reconnect.
  const connection = lockSql;
  try {
    const [lock] = await connection`SELECT pg_try_advisory_lock(hashtext('tuji-release-journal'), hashtext(${series})) AS held,
      pg_backend_pid() AS pid`;
    if (!lock.held) throw new Error("release is locked by another publisher");
    try {
      const assertHeld = async () => {
        const [state] = await connection`SELECT pg_backend_pid() AS pid, EXISTS (
          SELECT 1 FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid() AND granted
            AND classid=(hashtext('tuji-release-journal')::bigint & 4294967295)::oid
            AND objid=(hashtext(${series})::bigint & 4294967295)::oid AND objsubid=2
        ) AS held`;
        if (state.pid !== lock.pid || !state.held) throw new Error("publisher journal lock was lost");
      };
      return await run(assertHeld);
    } finally {
      await connection`SELECT pg_advisory_unlock(hashtext('tuji-release-journal'), hashtext(${series}))`;
    }
  } finally {
    activeLockClients.delete(lockSql);
  }
}
