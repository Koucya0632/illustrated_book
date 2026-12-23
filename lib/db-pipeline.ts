// One unanswered query per connection, outside transactions.
//
// When every pooled connection is in use, postgres.js sends the next query on a
// connection that is still waiting for an answer, if that earlier query has no
// parameters. Supabase's pooler (transaction mode) can lose the second answer
// (supabase/supavisor#1239): the query waits forever, and its connection never
// returns to the pool. /api/atlas/sync hit this on app launch, where
// `SELECT now()` is followed by the entitlement lookup.
//
// No postgres.js option turns this off: `max_pipeline: 1` still pairs two
// queries, and 0 breaks `sql.begin`. A query whose `onexecute` hook returns
// false keeps its connection to itself until it is answered; `sql.begin` relies
// on the same hook. It is not a documented option, so tests/db-pipeline.test.ts
// runs the shared pool against a pooler that loses answers this way.
//
// Queries inside a transaction may still share: the pooler holds one database
// connection for the whole transaction.

import type postgres from "postgres";

type Hooked = { options?: { onexecute?: (connection: unknown) => unknown } };

const keepConnection = () => false;

/** `sql` also builds identifiers and value lists, which have no query to mark. */
function alone<T>(built: T): T {
  if (built instanceof Promise) {
    const { options } = built as Hooked;
    if (options) options.onexecute ??= keepConnection;
  }
  return built;
}

export function oneQueryPerConnection<T extends postgres.Sql>(sql: T): T {
  return new Proxy(sql, {
    apply: (target, thisArg, args) => alone(Reflect.apply(target as (...a: unknown[]) => unknown, thisArg, args)),
    get(target, prop) {
      if (prop === "unsafe") return (...args: Parameters<postgres.Sql["unsafe"]>) => alone(target.unsafe(...args));
      return Reflect.get(target, prop);
    },
  });
}
