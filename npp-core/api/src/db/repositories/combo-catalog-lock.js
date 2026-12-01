// Use the same transaction lock key as migration 171's identifier guard.
// Use PostgreSQL's native function so ordinary catalog writes also work before 171.
// Call on the existing transaction client before locking catalog rows.
export async function lockComboCatalogWrites(client, installationId) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('npp:combo-catalog:' || $1::text, 0))", [installationId]);
}
