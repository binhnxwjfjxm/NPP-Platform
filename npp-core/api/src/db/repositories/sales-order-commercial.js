import { savedPriceTrace } from '../../services/sales-order-saved-price.js';

function rows(result) {
  return Array.isArray(result?.rows) ? result.rows : [];
}

export async function getActiveSalesChannel(client, { installationId, id }) {
  const result = await client.query(
    `SELECT id, code, name, is_active
       FROM shared.sales_channels
      WHERE installation_id = $1 AND id = $2 AND is_active = true
      LIMIT 1`,
    [installationId, id],
  );
  return rows(result)[0] ?? null;
}

export async function listActiveSalesChannels(client, { installationId }) {
  const result = await client.query(
    `SELECT id, code, name
       FROM shared.sales_channels
      WHERE installation_id = $1 AND is_active = true
      ORDER BY code ASC, id ASC`,
    [installationId],
  );
  return rows(result);
}

export async function getDefaultSalesChannelId(client, { installationId }) {
  const result = await client.query(
    `SELECT channel.id AS default_sales_channel_id
       FROM shared.sales_order_settings AS settings
       LEFT JOIN shared.sales_channels AS channel
         ON channel.installation_id = settings.installation_id
        AND channel.id = settings.default_sales_channel_id
        AND channel.is_active = true
      WHERE settings.installation_id = $1
      LIMIT 1`,
    [installationId],
  );
  return rows(result)[0]?.default_sales_channel_id ?? null;
}

function provenance(trace) {
  const rules = trace.filter((step) => step?.kind === 'RULE');
  const last = rules.at(-1) ?? trace.find((step) => step?.kind === 'BASE') ?? null;
  return {
    priceListId: last?.priceListId ?? null,
    priceRuleId: last?.itemId ?? null,
  };
}

async function applyCustomerDeliveryAddressSnapshot(client, {
  installationId,
  salesOrderId,
  versionNumber,
}) {
  const result = await client.query(
    `UPDATE sales.sales_order_versions AS version
        SET customer_address_snapshot = CASE
              WHEN version.customer_id IS NULL THEN version.customer_address_snapshot
              WHEN version.customer_address_snapshot IS NULL
                AND version.customer_address_id IS NULL THEN NULL
              ELSE COALESCE(version.customer_address_snapshot, '{}'::jsonb)
                || jsonb_build_object(
                  'customerPhone', (
                    SELECT customer.phone
                      FROM shared.customers AS customer
                     WHERE customer.installation_id = version.installation_id
                       AND customer.id = version.customer_id
                     LIMIT 1
                  )
                )
                || CASE
                  WHEN version.customer_address_id IS NULL THEN '{}'::jsonb
                  ELSE jsonb_build_object(
                    'locationUrl', (
                      SELECT address.location_url
                        FROM shared.customer_addresses AS address
                       WHERE address.installation_id = version.installation_id
                         AND address.customer_id = version.customer_id
                         AND address.id = version.customer_address_id
                       LIMIT 1
                    )
                  )
                END
            END,
            updated_at = now()
      WHERE version.installation_id = $1
        AND version.sales_order_id = $2
        AND version.version_number = $3
        AND version.version_status = 'draft'
      RETURNING version.id`,
    [installationId, salesOrderId, versionNumber],
  );
  return result.rowCount === 1;
}

export async function applyCommercialSnapshot(client, {
  installationId,
  salesOrderId,
  versionNumber,
  channel,
  priceSelectionMode,
  documentDiscount,
  lines,
}) {
  const orderResult = await client.query(
    `UPDATE sales.sales_orders
        SET sales_channel_id = $3,
            updated_at = now()
      WHERE installation_id = $1 AND id = $2`,
    [installationId, salesOrderId, channel.id],
  );
  if (orderResult.rowCount !== 1) return false;

  const manualReasons = lines
    .filter((line) => line.manualReason)
    .map((line) => `Dòng ${line.lineNumber}: ${line.manualReason}`)
    .join('; ') || null;
  const versionResult = await client.query(
    `UPDATE sales.sales_order_versions
        SET sales_channel_id = $4,
            sales_channel_code_snapshot = $5,
            sales_channel_name_snapshot = $6,
            document_discount_mode = $7,
            document_discount_value = $8,
            document_discount_reason = $9,
            price_override_reason = $10,
            price_selection_mode = $11,
            updated_at = now()
      WHERE installation_id = $1
        AND sales_order_id = $2
        AND version_number = $3
        AND version_status = 'draft'
      RETURNING id`,
    [
      installationId,
      salesOrderId,
      versionNumber,
      channel.id,
      channel.code,
      channel.name,
      documentDiscount.mode,
      documentDiscount.value,
      documentDiscount.reason,
      manualReasons,
      priceSelectionMode,
    ],
  );
  const versionId = rows(versionResult)[0]?.id;
  if (!versionId) return false;
  const addressSnapshotApplied = await applyCustomerDeliveryAddressSnapshot(client, {
    installationId,
    salesOrderId,
    versionNumber,
  });
  if (!addressSnapshotApplied) return false;

  if (!Array.isArray(lines) || lines.length === 0) return true;
  const lineSnapshots = lines.map((line) => {
    const source = line.savedSnapshot ? line.priceSource : line.manualOverride
      ? 'MANUAL_OVERRIDE'
      : (line.priceSource === 'HISTORY_REFERENCE' ? 'HISTORY_REFERENCE' : 'PRICE_ENGINE');
    const trace = line.savedSnapshot?.trace ?? [
      {
        kind: 'RESOLUTION',
        resolutionFingerprint: line.fingerprint,
        channelId: channel.id,
      },
      ...line.systemTrace,
      ...(line.manualOverride
        ? [{
            kind: 'MANUAL_OVERRIDE',
            reason: line.manualReason ?? null,
            beforeUnitPriceMinor: line.systemUnitPriceMinor,
            afterUnitPriceMinor: line.finalUnitPriceMinor,
          }]
        : []),
    ];
    const ids = line.savedSnapshot ?? provenance(line.systemTrace);
    return {
      line_number: line.lineNumber,
      base_unit_price: line.baseUnitPriceMinor,
      system_unit_price: line.systemUnitPriceMinor,
      unit_price: line.finalUnitPriceMinor,
      price_source: source,
      price_list_id: ids.priceListId,
      price_rule_id: ids.priceRuleId,
      manual_override_reason: line.manualReason,
      pricing_trace_snapshot: trace,
    };
  });
  const lineResult = await client.query(
    `UPDATE sales.sales_order_version_lines AS target
        SET base_unit_price = snapshot.base_unit_price,
            system_unit_price = snapshot.system_unit_price,
            unit_price = snapshot.unit_price,
            price_source = snapshot.price_source,
            price_list_id = snapshot.price_list_id,
            price_rule_id = snapshot.price_rule_id,
            manual_override_reason = snapshot.manual_override_reason,
            pricing_trace_snapshot = snapshot.pricing_trace_snapshot,
            updated_at = now()
       FROM jsonb_to_recordset($3::jsonb) AS snapshot(
         line_number integer,
         base_unit_price numeric,
         system_unit_price numeric,
         unit_price numeric,
         price_source text,
         price_list_id uuid,
         price_rule_id uuid,
         manual_override_reason text,
         pricing_trace_snapshot jsonb
       )
      WHERE target.installation_id = $1
        AND target.sales_order_version_id = $2
        AND target.line_number = snapshot.line_number`,
    [installationId, versionId, JSON.stringify(lineSnapshots)],
  );
  return lineResult.rowCount === lines.length;
}

export async function getDraftCommercialSnapshot(client, {
  installationId,
  salesOrderId,
  versionNumber,
}) {
  const versionResult = await client.query(
    `SELECT version.id,
            version.version_number,
            version.customer_mode_snapshot,
            version.customer_id,
            version.currency_code,
            version.sales_channel_id,
            version.price_selection_mode,
            version.document_discount_mode,
            version.document_discount_value,
            version.document_discount_reason
       FROM sales.sales_order_versions AS version
      WHERE version.installation_id = $1
        AND version.sales_order_id = $2
        AND version.version_number = $3
        AND version.version_status = 'draft'
      LIMIT 1`,
    [installationId, salesOrderId, versionNumber],
  );
  const version = rows(versionResult)[0];
  if (!version) return null;
  const lineResult = await client.query(
    `SELECT line.id,
            line.line_number,
            line.variant_id,
            line.unit_id,
            line.ordered_quantity,
            trim_scale(line.base_unit_price)::text AS base_unit_price,
            trim_scale(line.system_unit_price)::text AS system_unit_price,
            line.unit_price,
            line.price_source,
            line.price_list_id,
            line.price_rule_id,
            line.manual_override_reason,
            line.pricing_trace_snapshot
       FROM sales.sales_order_version_lines AS line
      WHERE line.installation_id = $1
        AND line.sales_order_version_id = $2
      ORDER BY line.line_number ASC`,
    [installationId, version.id],
  );
  return { version, lines: rows(lineResult) };
}

export async function copyCommercialSnapshotToDraft(client, {
  installationId,
  salesOrderId,
  fromVersionNumber,
  toVersionNumber,
}) {
  const header = await client.query(
    `UPDATE sales.sales_order_versions AS target
        SET sales_channel_id = source.sales_channel_id,
            sales_channel_code_snapshot = source.sales_channel_code_snapshot,
            sales_channel_name_snapshot = source.sales_channel_name_snapshot,
            price_selection_mode = source.price_selection_mode,
            document_discount_mode = source.document_discount_mode,
            document_discount_value = source.document_discount_value,
            document_discount_reason = source.document_discount_reason,
            price_override_reason = source.price_override_reason,
            updated_at = now()
       FROM sales.sales_order_versions AS source
      WHERE target.installation_id = $1
        AND target.sales_order_id = $2
        AND target.version_number = $4
        AND target.version_status = 'draft'
        AND source.installation_id = target.installation_id
        AND source.sales_order_id = target.sales_order_id
        AND source.version_number = $3`,
    [installationId, salesOrderId, fromVersionNumber, toVersionNumber],
  );
  if (header.rowCount !== 1) return false;
  const addressSnapshotApplied = await applyCustomerDeliveryAddressSnapshot(client, {
    installationId,
    salesOrderId,
    versionNumber: toVersionNumber,
  });
  if (!addressSnapshotApplied) return false;
  const lines = await client.query(
    `UPDATE sales.sales_order_version_lines AS target
        SET base_unit_price = source.base_unit_price,
            system_unit_price = source.system_unit_price,
            price_source = source.price_source,
            price_list_id = source.price_list_id,
            price_rule_id = source.price_rule_id,
            manual_override_reason = source.manual_override_reason,
            pricing_trace_snapshot = source.pricing_trace_snapshot,
            updated_at = now()
       FROM sales.sales_order_versions AS target_version,
            sales.sales_order_versions AS source_version,
            sales.sales_order_version_lines AS source
      WHERE target.installation_id = $1
        AND target_version.installation_id = target.installation_id
        AND target_version.id = target.sales_order_version_id
        AND target_version.sales_order_id = $2
        AND target_version.version_number = $4
        AND source_version.installation_id = target.installation_id
        AND source_version.sales_order_id = $2
        AND source_version.version_number = $3
        AND source.installation_id = target.installation_id
        AND source.sales_order_version_id = source_version.id
        AND source.line_number = target.line_number`,
    [installationId, salesOrderId, fromVersionNumber, toVersionNumber],
  );
  if (lines.rowCount === 0) return false;

  // A fresh amendment is an exact server-side copy, not a request for new prices.
  // Mark the copied facts so confirmation cannot substitute a split SKU's history.
  const snapshot = await getDraftCommercialSnapshot(client, {
    installationId, salesOrderId, versionNumber: toVersionNumber,
  });
  if (!snapshot || snapshot.lines.length !== lines.rowCount) return false;
  const traces = snapshot.lines.map((line) => ({
    id: line.id,
    trace: savedPriceTrace(snapshot.version, line, {
      sourceVersionNumber: String(fromVersionNumber), sourceLineNumber: Number(line.line_number),
    }),
  }));
  if (traces.some((line) => line.trace === null)) return false;
  const marked = await client.query(
    `UPDATE sales.sales_order_version_lines AS target
        SET pricing_trace_snapshot = saved.trace
       FROM jsonb_to_recordset($3::jsonb) AS saved(id uuid, trace jsonb)
      WHERE target.installation_id = $1
        AND target.sales_order_version_id = $2
        AND target.id = saved.id`,
    [installationId, snapshot.version.id, JSON.stringify(traces)],
  );
  return marked.rowCount === traces.length;
}

export async function loadCommercialFacts(client, { installationId, salesOrderId }) {
  const versionResult = await client.query(
    `SELECT version.sales_order_id,
            version.version_number,
            version.sales_channel_id,
            version.sales_channel_code_snapshot,
            version.sales_channel_name_snapshot,
            version.price_selection_mode,
            version.document_discount_mode,
            version.document_discount_value,
            version.document_discount_reason
       FROM sales.sales_order_versions AS version
      WHERE version.installation_id = $1 AND version.sales_order_id = $2
      ORDER BY version.version_number ASC`,
    [installationId, salesOrderId],
  );
  const lineResult = await client.query(
    `SELECT version.version_number,
            line.line_number,
            trim_scale(line.base_unit_price)::text AS base_unit_price,
            trim_scale(line.system_unit_price)::text AS system_unit_price,
            line.price_source,
            line.manual_override_reason,
            line.pricing_trace_snapshot
       FROM sales.sales_order_versions AS version
       JOIN sales.sales_order_version_lines AS line
         ON line.installation_id = version.installation_id
        AND line.sales_order_version_id = version.id
      WHERE version.installation_id = $1 AND version.sales_order_id = $2
      ORDER BY version.version_number ASC, line.line_number ASC`,
    [installationId, salesOrderId],
  );
  return { versions: rows(versionResult), lines: rows(lineResult) };
}
