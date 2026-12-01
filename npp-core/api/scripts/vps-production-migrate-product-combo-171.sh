#!/usr/bin/env bash
# Run only from the owner-gated workflow, on the DB VPS. No application deploy.
set -euo pipefail

emit_transaction() {
  local sqlfile="$1"
  cat <<'SQL'
BEGIN ISOLATION LEVEL REPEATABLE READ;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '10min';
LOCK TABLE shared.schema_migrations IN ACCESS EXCLUSIVE MODE;
LOCK TABLE shared.products, shared.product_variants, shared.product_barcodes IN SHARE ROW EXCLUSIVE MODE;
DO $check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM shared.schema_migrations WHERE id = '170_manual_inbound_confirmation_terminal_state')
     OR NOT EXISTS (SELECT 1 FROM shared.schema_migrations WHERE id = '145_company_runtime_privileges') THEN
    RAISE EXCEPTION 'Migration 170 or runtime privilege prerequisite missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'npp_company_runtime')
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mcp_runtime') THEN
    RAISE EXCEPTION 'Expected production runtime roles missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'npp_company_runtime' AND rolcanlogin
  ) OR EXISTS (
    SELECT 1 FROM pg_roles AS r
    WHERE (r.rolname = 'npp_company_runtime'
           OR pg_has_role('npp_company_runtime', r.oid, 'MEMBER'))
      AND (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole
           OR r.rolcreatedb OR r.rolreplication OR left(r.rolname, 3) = 'pg_')
  ) THEN
    RAISE EXCEPTION 'Company runtime role is elevated or cannot login';
  END IF;
END
$check$;
CREATE TEMP VIEW migration_171_protected AS
SELECT
  (SELECT count(*) FROM shared.products) AS products,
  (SELECT count(*) FROM shared.product_variants) AS variants,
  (SELECT count(*) FROM shared.product_barcodes) AS barcodes,
  (SELECT count(*) FROM shared.price_lists) AS price_lists,
  (SELECT count(*) FROM sales.sales_orders) AS orders,
  (SELECT count(*) FROM sales.sales_order_versions) AS versions,
  (SELECT count(*) FROM sales.sales_order_version_lines) AS lines,
  (SELECT count(*) FROM sales.sales_order_fulfillment_demands) AS demands,
  (SELECT count(*) FROM inventory.inventory_balances) AS balances,
  (SELECT coalesce(sum(total), 0) FROM sales.sales_order_versions) AS order_total,
  (SELECT coalesce(sum(line_total), 0) FROM sales.sales_order_version_lines) AS line_total,
  (SELECT coalesce(sum(on_hand_quantity), 0) FROM inventory.inventory_balances) AS stock;
CREATE TEMP TABLE migration_171_before ON COMMIT DROP AS SELECT * FROM migration_171_protected;
SELECT NOT EXISTS (SELECT 1 FROM shared.schema_migrations WHERE id = '171_product_combo_foundation') AS apply_new \gset
\if :apply_new
SQL
  cat "$sqlfile"
  cat <<'SQL'

INSERT INTO shared.schema_migrations (id) VALUES ('171_product_combo_foundation');
DO $check$
BEGIN
  IF EXISTS (SELECT 1 FROM shared.product_combos)
     OR EXISTS (SELECT 1 FROM shared.product_combo_revisions)
     OR EXISTS (SELECT 1 FROM shared.product_combo_components)
     OR EXISTS (SELECT 1 FROM shared.product_combo_price_items)
     OR EXISTS (SELECT 1 FROM shared.combo_catalog_identifiers WHERE owner_kind <> 'PRODUCT') THEN
    RAISE EXCEPTION 'Unexpected initial combo data';
  END IF;
  IF EXISTS (
    SELECT installation_id, identifier FROM shared.combo_catalog_identifiers
    EXCEPT
    SELECT installation_id, upper(btrim(identifier)) FROM (
      SELECT installation_id, code AS identifier FROM shared.products
      UNION SELECT installation_id, sku FROM shared.product_variants
      UNION SELECT installation_id, normalized_barcode FROM shared.product_barcodes
    ) old_catalog
  ) THEN
    RAISE EXCEPTION 'Unexpected backfill identifier';
  END IF;
END
$check$;
\endif
DO $check$
DECLARE
  table_name text;
  privilege_name text;
BEGIN
  IF (SELECT count(*) FROM shared.schema_migrations WHERE id = '171_product_combo_foundation') <> 1 THEN
    RAISE EXCEPTION 'Migration registry verification failed';
  END IF;
  FOREACH table_name IN ARRAY ARRAY['product_combos','product_combo_revisions','product_combo_components','product_combo_price_items','combo_catalog_identifiers']
  LOOP
    IF to_regclass('shared.' || table_name) IS NULL THEN
      RAISE EXCEPTION 'Combo table missing';
    END IF;
    FOREACH privilege_name IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE']
    LOOP
      IF NOT has_table_privilege('npp_company_runtime', 'shared.' || table_name, privilege_name) THEN
        RAISE EXCEPTION 'Company runtime privilege missing';
      END IF;
    END LOOP;
    FOREACH privilege_name IN ARRAY ARRAY['INSERT','UPDATE','DELETE','TRUNCATE']
    LOOP
      IF has_table_privilege('mcp_runtime', 'shared.' || table_name, privilege_name) THEN
        RAISE EXCEPTION 'Unexpected MCP combo write privilege';
      END IF;
    END LOOP;
  END LOOP;
  IF NOT has_schema_privilege('npp_company_runtime', 'shared', 'USAGE')
     OR NOT has_function_privilege('npp_company_runtime', 'shared.lock_combo_catalog_writes(text)', 'EXECUTE')
     OR NOT has_function_privilege('npp_company_runtime', 'shared.claim_combo_catalog_identifier(text,text,text,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Company schema or function privileges missing';
  END IF;
  IF (SELECT count(*) FROM pg_trigger t
      JOIN (VALUES ('shared.products','combo_catalog_product_claim'),
                   ('shared.product_variants','combo_catalog_variant_claim'),
                   ('shared.product_barcodes','combo_catalog_barcode_claim'),
                   ('shared.product_combos','combo_catalog_combo_claim')) AS expected(relation_name, trigger_name)
        ON t.tgrelid = to_regclass(expected.relation_name) AND t.tgname = expected.trigger_name
      WHERE t.tgfoid = to_regprocedure('shared.guard_combo_catalog_identifier()')
        AND NOT t.tgisinternal AND t.tgenabled IN ('O','A')) <> 4 THEN
    RAISE EXCEPTION 'Catalog trigger verification failed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conrelid = 'shared.product_combos'::regclass
                   AND conname = 'product_combo_current_revision_fk'
                   AND convalidated AND condeferrable AND condeferred)
     OR (SELECT count(*) FROM pg_index WHERE indexrelid IN
            (to_regclass('shared.product_combo_price_resolution_idx'),
             to_regclass('shared.product_combo_price_rule_identity_idx'))
          AND indisvalid) <> 2 THEN
    RAISE EXCEPTION 'Combo constraint/index verification failed';
  END IF;
  IF EXISTS (
    SELECT installation_id, upper(btrim(identifier)) FROM (
      SELECT installation_id, code AS identifier FROM shared.products
      UNION SELECT installation_id, sku FROM shared.product_variants
      UNION SELECT installation_id, normalized_barcode FROM shared.product_barcodes
    ) old_catalog
    EXCEPT
    SELECT installation_id, identifier FROM shared.combo_catalog_identifiers WHERE owner_kind = 'PRODUCT'
  ) THEN
    RAISE EXCEPTION 'Catalog claim reconciliation failed';
  END IF;
  IF EXISTS (SELECT * FROM migration_171_before EXCEPT SELECT * FROM migration_171_protected)
     OR EXISTS (SELECT * FROM migration_171_protected EXCEPT SELECT * FROM migration_171_before) THEN
    RAISE EXCEPTION 'Protected business counts or totals changed';
  END IF;
END
$check$;
SET LOCAL ROLE npp_company_runtime;
SELECT count(*) FROM shared.product_combos;
RESET ROLE;
COMMIT;
SQL
}

# CI executes this exact SQL transaction against disposable PostgreSQL.
if [ "${1:-}" = --emit-transaction ]; then
  test "$#" = 2
  emit_transaction "$2"
  exit
fi

test "$#" = 4
mode="$1"
source_sha="$2"
run_id="$3"
sqlfile="$4"
[[ "$mode" = rehearse || "$mode" = apply ]]
[[ "$source_sha" =~ ^[0-9a-f]{40}$ ]]
[[ "$run_id" =~ ^[0-9]+_[0-9]+$ ]]
test -s "$sqlfile"
db=npp_production
rehearsal="npp_migration_rehearsal_$run_id"
backup="/var/backups/npp/migrations/$source_sha-$run_id-171.dump"
umask 077
log="$(mktemp /tmp/npp-migration-171-log.XXXXXXXX)"
exec 3>&1
exec >>"$log" 2>&1
stage=preflight
created=0
cleanup() {
  local status=$?
  if [ "$created" = 1 ]; then
    sudo -n -u postgres dropdb --if-exists "$rehearsal" || status=1
  fi
  if [ "$status" != 0 ]; then
    printf 'MIGRATION_171=FAILED STAGE=%s PRIVATE_DB_VPS_LOG=%s\n' "$stage" "$log" >&3
  else
    rm -f "$log"
  fi
  exit "$status"
}
trap cleanup EXIT
scalar() { sudo -n -u postgres psql -XAt -v ON_ERROR_STOP=1 -d "$1" -c "$2"; }
apply_transaction() {
  emit_transaction "$sqlfile" | sudo -n -u postgres psql -X -v ON_ERROR_STOP=1 -v VERBOSITY=terse -d "$1"
}

sudo -n true
for c in psql pg_dump pg_restore createdb dropdb sha256sum; do command -v "$c" >/dev/null; done
test "$(scalar postgres "SELECT count(*) FROM pg_database WHERE datname='$db'")" = 1
test "$(scalar "$db" "SELECT count(*) FROM shared.schema_migrations WHERE id='170_manual_inbound_confirmation_terminal_state'")" = 1
test "$(scalar postgres "SELECT count(*) FROM pg_stat_activity WHERE datname LIKE 'npp_migration_rehearsal_%'")" = 0
test "$(scalar postgres "SELECT count(*) FROM pg_database WHERE datname='$rehearsal'")" = 0
sudo -n install -d -o postgres -g postgres -m 0700 /var/backups/npp/migrations
test ! -e "$backup"
db_bytes="$(scalar postgres "SELECT pg_database_size('$db')")"
data_dir="$(scalar postgres 'SHOW data_directory')"
for dir in "$data_dir" /var/backups/npp/migrations; do
  free_kb="$(sudo -n df -Pk "$dir" | awk 'NR==2 {print $4}')"
  test "$((free_kb * 1024))" -gt "$((db_bytes * 2))"
done
printf 'DATABASE_PREFLIGHT=PASS SOURCE_SHA=%s\n' "$source_sha" >&3

stage=backup
sudo -n -u postgres pg_dump -Fc -d "$db" -f "$backup"
backup_bytes="$(sudo -n stat -c '%s' "$backup")"
test "$backup_bytes" -gt 0
checksum="$(sudo -n -u postgres sha256sum "$backup" | awk '{print $1}')"
[[ "$checksum" =~ ^[0-9a-f]{64}$ ]]
printf 'BACKUP_BYTES=%s BACKUP_SHA256=%s BACKUP_LOCATION=DB_VPS_LOCAL\n' "$backup_bytes" "$checksum" >&3

stage=restore
sudo -n -u postgres createdb --template=template0 "$rehearsal"
created=1
# Same cluster and roles: preserve owners and ACLs, never use --no-privileges.
scalar "$rehearsal" "REVOKE CONNECT ON DATABASE \"$rehearsal\" FROM PUBLIC, npp_company_runtime, mcp_runtime" >/dev/null
sudo -n -u postgres pg_restore --exit-on-error --dbname="$rehearsal" "$backup"
stage=rehearsal
apply_transaction "$rehearsal"
apply_transaction "$rehearsal"
sudo -n -u postgres dropdb "$rehearsal"
created=0
printf 'RESTORE_REHEARSAL=PASS REHEARSAL_RERUN_NOOP=PASS ROLE_AND_RECONCILIATION=PASS\n' >&3

if [ "$mode" = rehearse ]; then
  printf 'PRODUCTION_MIGRATION=NOT_RUN\n' >&3
  exit 0
fi

stage=production_transaction
# All checks, registry insert, and reconciliation occur before COMMIT, under
# one snapshot. Concurrent legitimate order/stock changes do not cause false diffs.
apply_transaction "$db"
printf 'PRODUCTION_TRANSACTION=COMMITTED\n' >&3
stage=production_rerun
apply_transaction "$db"
printf 'PRODUCTION_MIGRATION=VERIFIED PRODUCTION_RERUN_NOOP=PASS\n' >&3
