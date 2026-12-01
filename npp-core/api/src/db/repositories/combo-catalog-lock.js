// Use the same transaction lock as migration 171's identifier guard.
// Call on the existing transaction client before locking catalog rows.
export async function lockComboCatalogWrites(client, installationId) {
  await client.query('SELECT shared.lock_combo_catalog_writes($1)', [installationId]);
}
