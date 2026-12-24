// Keep Supabase's client roles off every public table.
//
// Supabase can expose the public schema over a REST API with the app's public
// (anon) key, and by default grants anon/authenticated every privilege on each
// new table. No client of ours reads or writes a table directly: the apps and
// the web go through the API, which connects as the owning role. So those two
// roles need nothing, and two layers say so:
//
//   - Row security on every table. The owner bypasses it; with no policy the
//     client roles are denied. In 2026-09, 23 tables lacked it, including
//     user_entitlement_grants and every study_logs partition (partitions don't
//     inherit the parent's when queried directly).
//   - No privileges at all, on what exists or on what is created next. The *_own
//     policies in scripts/migrate.ts only say whose rows they are; the rules for
//     what may be written live in the API. A table that ever needs direct client
//     access has to be exempted here, deliberately.
//
// Supabase Auth and Storage use other schemas and are not affected.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SqlExecutor = any;

const quoted = (name: string) => `public."${name.replace(/"/g, '""')}"`;

export function rlsLockdownStatement(table: string): string {
  return `ALTER TABLE ${quoted(table)} ENABLE ROW LEVEL SECURITY`;
}

const CLIENT_ROLES = "anon, authenticated";

/** Take every privilege in `public` from the client roles; returns the relations that had any. */
async function revokeClientPrivileges(sql: SqlExecutor): Promise<string[]> {
  const [{ present }] = await sql`
    SELECT count(*)::int = 2 AS present FROM pg_roles WHERE rolname IN ('anon', 'authenticated')
  `;
  if (!present) return []; // Not a Supabase database (local, CI).
  // What this role creates from now on, first, so nothing slips in between.
  for (const kind of ["TABLES", "SEQUENCES"]) {
    await sql.unsafe(`ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON ${kind} FROM ${CLIENT_ROLES}`);
  }
  // Only what this role may revoke: a relation an extension or Supabase owns
  // would fail the deploy.
  const rows = (await sql`
    SELECT c.relname AS name, c.relkind = 'S' AS is_sequence
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
       AND pg_has_role(c.relowner, 'USAGE')
       AND EXISTS (
         SELECT 1 FROM aclexplode(c.relacl) acl JOIN pg_roles r ON r.oid = acl.grantee
          WHERE r.rolname IN ('anon', 'authenticated')
       )
     ORDER BY c.relname
  `) as { name: string; is_sequence: boolean }[];
  for (const [kind, isSequence] of [["TABLE", false], ["SEQUENCE", true]] as const) {
    const names = rows.filter((r) => r.is_sequence === isSequence).map((r) => quoted(r.name));
    if (names.length) await sql.unsafe(`REVOKE ALL ON ${kind} ${names.join(", ")} FROM ${CLIENT_ROLES}`);
  }
  return rows.map((r) => r.name);
}

/** Returns what it had to lock down (empty when everything was already protected). */
export async function lockDownPublicTables(sql: SqlExecutor): Promise<string[]> {
  const rows = (await sql`
    SELECT c.relname AS name
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relkind IN ('r', 'p')
       AND NOT c.relrowsecurity
     ORDER BY c.relname
  `) as { name: string }[];
  for (const { name } of rows) {
    await sql.unsafe(rlsLockdownStatement(name));
  }
  const revoked = await revokeClientPrivileges(sql);
  return [...new Set([...rows.map((r) => r.name), ...revoked])].sort();
}
