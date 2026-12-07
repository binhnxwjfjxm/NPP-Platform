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
-- DDL already requires this lock; acquire once before the snapshot, never
-- wait indefinitely for active sales transactions.
LOCK TABLE sales.sales_orders IN ACCESS EXCLUSIVE MODE;
DO $check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM shared.schema_migrations WHERE id = '171_product_combo_foundation')
     OR NOT EXISTS (SELECT 1 FROM shared.schema_migrations WHERE id = '145_company_runtime_privileges') THEN
    RAISE EXCEPTION 'Migration 171 or runtime privilege prerequisite missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'npp_company_runtime' AND rolcanlogin)
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mcp_runtime') THEN
    RAISE EXCEPTION 'Expected production runtime roles missing';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles r
    WHERE (r.rolname = 'npp_company_runtime' OR pg_has_role('npp_company_runtime', r.oid, 'MEMBER'))
      AND (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR left(r.rolname, 3) = 'pg_')
  ) THEN
    RAISE EXCEPTION 'Company runtime role is elevated';
  END IF;
END
$check$;
CREATE TEMP VIEW migration_172_protected AS
SELECT
  (SELECT count(*) FROM shared.employees) AS employees,
  (SELECT count(*) FROM shared.customers) AS customers,
  (SELECT count(*) FROM shared.users) AS users,
  (SELECT count(*) FROM sales.sales_orders) AS orders,
  (SELECT count(*) FROM sales.sales_order_versions) AS versions,
  (SELECT count(*) FROM sales.sales_order_version_lines) AS lines,
  (SELECT count(*) FROM sales.sales_order_fulfillment_demands) AS demands,
  (SELECT count(*) FROM inventory.inventory_balances) AS balances,
  (SELECT coalesce(sum(total), 0) FROM sales.sales_order_versions) AS order_total,
  (SELECT coalesce(sum(line_total), 0) FROM sales.sales_order_version_lines) AS line_total,
  (SELECT coalesce(sum(on_hand_quantity), 0) FROM inventory.inventory_balances) AS stock;
CREATE TEMP TABLE migration_172_before ON COMMIT DROP AS SELECT * FROM migration_172_protected;
SELECT NOT EXISTS (SELECT 1 FROM shared.schema_migrations WHERE id = '172_sales_order_employee_credit') AS apply_new \gset
\if :apply_new
SQL
  cat "$sqlfile"
  cat <<'SQL'

INSERT INTO shared.schema_migrations (id) VALUES ('172_sales_order_employee_credit');
DO $check$
BEGIN
  IF EXISTS (SELECT 1 FROM sales.sales_orders
             WHERE sales_credit_employee_id IS NOT NULL OR sales_credit_employee_source IS NOT NULL) THEN
    RAISE EXCEPTION 'Unexpected attribution of historical sales';
  END IF;
END
$check$;
\endif
DO $check$
BEGIN
  IF (SELECT count(*) FROM shared.schema_migrations WHERE id = '172_sales_order_employee_credit') <> 1 THEN
    RAISE EXCEPTION 'Migration registry verification failed';
  END IF;
  IF (SELECT count(*) FROM pg_constraint
      WHERE conrelid = 'sales.sales_orders'::regclass
        AND conname IN ('sales_orders_credit_employee_fk', 'sales_orders_credit_employee_shape')
        AND convalidated) <> 2
     OR (SELECT count(*) FROM pg_trigger
          WHERE tgrelid = 'sales.sales_orders'::regclass
            AND tgname = 'sales_orders_capture_employee_credit'
            AND tgfoid = to_regprocedure('sales.capture_sales_order_employee_credit()')
            AND NOT tgisinternal AND tgenabled IN ('O','A')) <> 1 THEN
    RAISE EXCEPTION 'Employee attribution constraints or trigger missing';
  END IF;
  IF NOT has_table_privilege('npp_company_runtime', 'sales.sales_orders', 'SELECT')
     OR NOT has_table_privilege('npp_company_runtime', 'sales.sales_orders', 'UPDATE')
     OR NOT has_table_privilege('npp_company_runtime', 'shared.customers', 'SELECT')
     OR NOT has_table_privilege('npp_company_runtime', 'shared.users', 'SELECT')
     OR NOT has_table_privilege('npp_company_runtime', 'shared.employees', 'SELECT')
     OR NOT has_function_privilege('npp_company_runtime', 'sales.capture_sales_order_employee_credit()', 'EXECUTE') THEN
    RAISE EXCEPTION 'Company runtime privilege missing';
  END IF;
  IF EXISTS (SELECT * FROM migration_172_before EXCEPT SELECT * FROM migration_172_protected)
     OR EXISTS (SELECT * FROM migration_172_protected EXCEPT SELECT * FROM migration_172_before) THEN
    RAISE EXCEPTION 'Protected business counts or totals changed';
  END IF;
END
$check$;
SET LOCAL ROLE npp_company_runtime;
SELECT sales_credit_employee_id, sales_credit_employee_source FROM sales.sales_orders LIMIT 0;
SELECT responsible_employee_id FROM shared.customers LIMIT 0;
SELECT employee_id FROM shared.users LIMIT 0;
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
backup="/var/backups/npp/migrations/$source_sha-$run_id-172.dump"
umask 077
log="$(mktemp /tmp/npp-migration-172-log.XXXXXXXX)"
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
    printf 'MIGRATION_172=FAILED STAGE=%s PRIVATE_DB_VPS_LOG=%s\n' "$stage" "$log" >&3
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
test "$(scalar "$db" "SELECT count(*) FROM shared.schema_migrations WHERE id='171_product_combo_foundation'")" = 1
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
