import { randomUUID } from 'node:crypto';
import { lockComboCatalogWrites } from './combo-catalog-lock.js';

export async function setFulfillmentWriteContext(client) {
  await client.query(
    "SELECT set_config('npp.sales_fulfillment_write_context', 'fulfillment_service', true)",
  );
}

export async function getFulfillmentSettings(client, { installationId }) {
  const result = await client.query(
    `SELECT allow_backorder
       FROM shared.sales_order_settings
      WHERE installation_id = $1`,
    [installationId],
  );
  return Object.freeze({
    allowBackorder: result.rows[0]?.allow_backorder !== false,
  });
}

// Catalog writers lock the parent product before changing variant identity;
// multi-product imports also take the catalog gate. Hold the same gate and
// share locks on parent products and every sibling variant in stable order.
// This prevents policy/base changes during confirmation and demand writes,
// while permitting FK key-share checks by stock operations.
export async function lockComboFulfillmentCatalog(client, {
  installationId,
  salesOrderId,
  versionNumber,
}) {
  await lockComboCatalogWrites(client, installationId);
  const products = await client.query(
    `SELECT product.id
       FROM shared.products product
      WHERE product.installation_id = $1
        AND EXISTS (
          SELECT 1
            FROM sales.sales_order_versions version
            JOIN sales.sales_order_version_lines line
              ON line.installation_id = version.installation_id
             AND line.sales_order_version_id = version.id
            JOIN shared.product_variants variant
              ON variant.installation_id = line.installation_id
             AND variant.id = line.variant_id
           WHERE version.installation_id = $1
             AND version.sales_order_id = $2
             AND version.version_number = $3
             AND variant.product_id = product.id
        )
      ORDER BY product.id
      FOR SHARE OF product`,
    [installationId, salesOrderId, versionNumber],
  );
  const ids = products.rows.map(row => row.id);
  if (ids.length) {
    await client.query(
      `SELECT variant.id
         FROM shared.product_variants variant
        WHERE variant.installation_id = $1
          AND variant.product_id = ANY($2::uuid[])
        ORDER BY variant.product_id, variant.id
        FOR SHARE OF variant`,
      [installationId, ids],
    );
  }
}

export async function getConfirmedFulfillmentInput(client, {
  installationId,
  salesOrderId,
  versionNumber,
}) {
  const result = await client.query(
    `SELECT
       so.id AS sales_order_id,
       so.fulfillment_status,
       sov.id AS sales_order_version_id,
       sov.version_number,
       sov.warehouse_id,
       line.id AS sales_order_line_id,
       line.line_number,
       line.variant_id AS sales_variant_id,
       line.sku_snapshot,
       line.base_quantity AS ordered_base_quantity,
       line.pricing_trace_snapshot,
       selected_variant.product_id,
       product.is_inventory_managed,
       ARRAY(
         SELECT base_variant.id
           FROM shared.product_variants base_variant
          WHERE base_variant.installation_id = line.installation_id
            AND base_variant.product_id = selected_variant.product_id
            AND base_variant.is_inventory_base = true
            AND base_variant.is_active = true
          ORDER BY base_variant.id
       ) AS base_variant_ids
      FROM sales.sales_orders so
      JOIN sales.sales_order_versions sov
        ON sov.installation_id = so.installation_id
       AND sov.sales_order_id = so.id
       AND sov.version_number = $3
       AND sov.version_status = 'confirmed'
      JOIN sales.sales_order_version_lines line
        ON line.installation_id = sov.installation_id
       AND line.sales_order_version_id = sov.id
      JOIN shared.product_variants selected_variant
        ON selected_variant.installation_id = line.installation_id
       AND selected_variant.id = line.variant_id
      JOIN shared.products product
        ON product.installation_id = selected_variant.installation_id
       AND product.id = selected_variant.product_id
     WHERE so.installation_id = $1
       AND so.id = $2
       AND so.status = 'confirmed'
     ORDER BY line.line_number ASC`,
    [installationId, salesOrderId, versionNumber],
  );
  return result.rows;
}

export async function hasActiveAllocationFacts(client, { installationId, salesOrderId }) {
  const result = await client.query(
    `SELECT EXISTS (
       SELECT 1
         FROM sales.sales_order_fulfillment_demands demand
         JOIN sales.sales_order_fulfillment_allocations allocation
           ON allocation.installation_id = demand.installation_id
          AND allocation.fulfillment_demand_id = demand.id
        WHERE demand.installation_id = $1
          AND demand.sales_order_id = $2
          AND demand.state = 'ACTIVE'
          AND allocation.state <> 'RELEASED'
     ) AS blocked`,
    [installationId, salesOrderId],
  );
  return result.rows[0]?.blocked === true;
}

export async function lockFulfillmentScope(client, {
  installationId,
  warehouseId,
  baseVariantId,
}) {
  await client.query(
    'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    [`sales-fulfillment-scope:${installationId}:${warehouseId}:${baseVariantId}`],
  );
}

export async function getWarehouseAvailableQuantity(client, {
  installationId,
  warehouseId,
  baseVariantId,
  excludingSalesOrderId,
}) {
  const result = await client.query(
    `WITH inventory_scope AS (
       SELECT
         COALESCE(sum(balance.on_hand_quantity), 0)::numeric(30,12) AS on_hand,
         COALESCE(sum(balance.reserved_quantity), 0)::numeric(30,12) AS exact_reserved
       FROM inventory.inventory_balances balance
       WHERE balance.installation_id = $1
         AND balance.warehouse_id = $2
         AND balance.base_variant_id = $3
     ), fulfillment_scope AS (
       SELECT COALESCE(sum(
         demand.reserved_base_quantity - demand.allocated_base_quantity
       ), 0)::numeric(30,12) AS warehouse_reserved
       FROM sales.sales_order_fulfillment_demands demand
       WHERE demand.installation_id = $1
         AND demand.warehouse_id = $2
         AND demand.base_variant_id = $3
         AND demand.state = 'ACTIVE'
         AND demand.sales_order_id <> $4
     )
     SELECT greatest(
       inventory_scope.on_hand
       - inventory_scope.exact_reserved
       - fulfillment_scope.warehouse_reserved,
       0
     )::numeric(30,12)::text AS available_quantity
     FROM inventory_scope CROSS JOIN fulfillment_scope`,
    [installationId, warehouseId, baseVariantId, excludingSalesOrderId],
  );
  return result.rows[0]?.available_quantity ?? '0.000000000000';
}

export async function getWarehouseAvailableQuantities(client, {
  installationId,
  warehouseId,
  baseVariantIds,
  excludingSalesOrderId,
}) {
  if (!Array.isArray(baseVariantIds) || baseVariantIds.length === 0) return [];
  const result = await client.query(
    `WITH requested AS (
       SELECT DISTINCT unnest($3::uuid[]) AS base_variant_id
     ), inventory_scope AS (
       SELECT
         requested.base_variant_id,
         COALESCE(sum(balance.on_hand_quantity), 0)::numeric(30,12) AS on_hand,
         COALESCE(sum(balance.reserved_quantity), 0)::numeric(30,12) AS exact_reserved
       FROM requested
       LEFT JOIN inventory.inventory_balances balance
         ON balance.installation_id = $1
        AND balance.warehouse_id = $2
        AND balance.base_variant_id = requested.base_variant_id
       GROUP BY requested.base_variant_id
     ), fulfillment_scope AS (
       SELECT
         requested.base_variant_id,
         COALESCE(sum(
           demand.reserved_base_quantity - demand.allocated_base_quantity
         ), 0)::numeric(30,12) AS warehouse_reserved
       FROM requested
       LEFT JOIN sales.sales_order_fulfillment_demands demand
         ON demand.installation_id = $1
        AND demand.warehouse_id = $2
        AND demand.base_variant_id = requested.base_variant_id
        AND demand.state = 'ACTIVE'
        AND demand.sales_order_id <> $4
       GROUP BY requested.base_variant_id
     )
     SELECT
       inventory_scope.base_variant_id,
       greatest(
         inventory_scope.on_hand
         - inventory_scope.exact_reserved
         - fulfillment_scope.warehouse_reserved,
         0
       )::numeric(30,12)::text AS available_quantity
     FROM inventory_scope
     JOIN fulfillment_scope USING (base_variant_id)
     ORDER BY inventory_scope.base_variant_id`,
    [installationId, warehouseId, baseVariantIds, excludingSalesOrderId],
  );
  return result.rows ?? [];
}

export async function supersedeActiveDemands(client, {
  installationId,
  salesOrderId,
  actorId,
}) {
  const result = await client.query(
    `UPDATE sales.sales_order_fulfillment_demands
        SET state = 'SUPERSEDED', updated_at = now(), updated_by = $3
      WHERE installation_id = $1
        AND sales_order_id = $2
        AND state = 'ACTIVE'
      RETURNING id`,
    [installationId, salesOrderId, actorId],
  );
  return result.rows;
}

export async function cancelActiveDemands(client, {
  installationId,
  salesOrderId,
  actorId,
}) {
  const result = await client.query(
    `UPDATE sales.sales_order_fulfillment_demands
        SET state = 'CANCELLED', updated_at = now(), updated_by = $3
      WHERE installation_id = $1
        AND sales_order_id = $2
        AND state = 'ACTIVE'
      RETURNING id`,
    [installationId, salesOrderId, actorId],
  );
  return result.rows;
}

export async function insertFulfillmentDemand(client, data) {
  const result = await client.query(
    `INSERT INTO sales.sales_order_fulfillment_demands (
       id, installation_id, sales_order_id, sales_order_version_id,
       sales_order_line_id, line_number, warehouse_id, sales_variant_id,
       base_variant_id, sku_snapshot, ordered_base_quantity,
       reserved_base_quantity, backordered_base_quantity, state,
       created_by, updated_by
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'ACTIVE',$14,$14
     )
     RETURNING *`,
    [
      randomUUID(),
      data.installationId,
      data.salesOrderId,
      data.salesOrderVersionId,
      data.salesOrderLineId,
      data.lineNumber,
      data.warehouseId,
      data.salesVariantId,
      data.baseVariantId,
      data.sku,
      data.orderedBaseQuantity,
      data.reservedBaseQuantity,
      data.backorderedBaseQuantity,
      data.actorId,
    ],
  );
  return result.rows[0] ?? null;
}

export async function updateSalesOrderFulfillmentStatus(client, {
  installationId,
  salesOrderId,
  status,
  actorId,
}) {
  const result = await client.query(
    `UPDATE sales.sales_orders
        SET fulfillment_status = $3,
            updated_at = now(),
            updated_by = $4
      WHERE installation_id = $1
        AND id = $2
        AND status = 'confirmed'
      RETURNING id`,
    [installationId, salesOrderId, status, actorId],
  );
  return result.rows[0]?.id ?? null;
}

export async function loadFulfillmentProjection(client, {
  installationId,
  salesOrderId,
}) {
  const [orderResult, demandResult, settings] = await Promise.all([
    client.query(
      `SELECT fulfillment_status
         FROM sales.sales_orders
        WHERE installation_id = $1 AND id = $2`,
      [installationId, salesOrderId],
    ),
    client.query(
      `SELECT
         demand.id, demand.sales_order_version_id, demand.sales_order_line_id, demand.line_number,
         demand.warehouse_id, demand.sales_variant_id, demand.base_variant_id, demand.sku_snapshot,
         demand.ordered_base_quantity, demand.reserved_base_quantity,
         demand.backordered_base_quantity, demand.allocated_base_quantity,
         demand.picked_base_quantity, demand.packed_base_quantity, demand.issued_base_quantity,
         demand.cancelled_base_quantity, demand.state, demand.created_at, demand.updated_at,
         base_unit.code AS base_unit_code,
         base_unit.name AS base_unit_name
       FROM sales.sales_order_fulfillment_demands demand
       JOIN shared.product_variants base_variant
         ON base_variant.installation_id = demand.installation_id
        AND base_variant.id = demand.base_variant_id
       JOIN shared.units_of_measure base_unit
         ON base_unit.installation_id = base_variant.installation_id
        AND base_unit.id = base_variant.unit_id
       WHERE demand.installation_id = $1
         AND demand.sales_order_id = $2
         AND demand.state = 'ACTIVE'
       ORDER BY demand.line_number ASC`,
      [installationId, salesOrderId],
    ),
    getFulfillmentSettings(client, { installationId }),
  ]);

  return Object.freeze({
    status: orderResult.rows[0]?.fulfillment_status ?? 'unallocated',
    allowBackorder: settings.allowBackorder,
    lines: Object.freeze(demandResult.rows),
  });
}
