const COMBO_SELECT = 'SELECT c.id, c.installation_id, c.sku, c.barcode, c.current_revision, r.name, r.unit_id, r.unit_code_snapshot, r.unit_name_snapshot, r.tax_basis, r.is_active, r.image_key, r.created_at, r.created_by FROM shared.product_combos c JOIN shared.product_combo_revisions r ON r.installation_id=c.installation_id AND r.combo_id=c.id AND r.revision=c.current_revision';

export async function listCombos(client, { installationId, search, limit, offset, activeOnly = false }) {
  return (await client.query(COMBO_SELECT + ' WHERE c.installation_id=$1 AND (NOT $5::boolean OR r.is_active) AND (c.sku ILIKE $2 OR r.name ILIKE $2 OR c.barcode ILIKE $2) ORDER BY c.sku, c.id LIMIT $3 OFFSET $4', [installationId, '%' + search + '%', limit, offset, activeOnly])).rows;
}

export async function getCombo(client, { installationId, id, forUpdate = false }) {
  const row = (await client.query(COMBO_SELECT + ' WHERE c.installation_id=$1 AND c.id=$2' + (forUpdate ? ' FOR UPDATE OF c' : ''), [installationId, id])).rows[0];
  if (!row) return null;
  const components = (await client.query('SELECT * FROM shared.product_combo_components WHERE installation_id=$1 AND combo_id=$2 AND revision=$3 ORDER BY position', [installationId, id, row.current_revision])).rows;
  return { ...row, components };
}

export async function getUnit(client, { installationId, id }) {
  return (await client.query('SELECT id, code, name, unit_kind, allows_fractional, is_active FROM shared.units_of_measure WHERE installation_id=$1 AND id=$2', [installationId, id])).rows[0] ?? null;
}

const PHYSICAL_COMPONENT_SELECT = 'SELECT v.id, v.sku, v.name, v.unit_id, v.conversion_to_base, v.is_active AS variant_is_active, v.is_sellable, ' +
    'p.is_active AS product_is_active, p.is_orderable AS product_is_orderable, p.is_inventory_managed, ' +
    'u.code AS unit_code, u.name AS unit_name, u.is_active AS unit_is_active, u.allows_fractional, ' +
    'base.base_count, base.base_variant_id, base.base_conversion, base.base_unit_active, base.base_allows_fractional ' +
    'FROM shared.product_variants v JOIN shared.products p ON p.installation_id=v.installation_id AND p.id=v.product_id ' +
    'LEFT JOIN shared.units_of_measure u ON u.installation_id=v.installation_id AND u.id=v.unit_id ' +
    'LEFT JOIN LATERAL (SELECT count(*)::int AS base_count, (array_agg(b.id ORDER BY b.id))[1] AS base_variant_id, ' +
    '(array_agg(b.conversion_to_base ORDER BY b.id))[1] AS base_conversion, bool_and(bu.is_active IS TRUE) AS base_unit_active, bool_and(bu.allows_fractional IS TRUE) AS base_allows_fractional ' +
    'FROM shared.product_variants b LEFT JOIN shared.units_of_measure bu ON bu.installation_id=b.installation_id AND bu.id=b.unit_id ' +
    'WHERE b.installation_id=v.installation_id AND b.product_id=v.product_id AND b.is_inventory_base AND b.is_active) base ON true ' +
    'WHERE v.installation_id=$1';

export async function getPhysicalComponents(client, { installationId, variantIds }) {
  return (await client.query(PHYSICAL_COMPONENT_SELECT + ' AND v.id=ANY($2::uuid[])',
    [installationId, variantIds],
  )).rows;
}

export async function searchPhysicalComponents(client, { installationId, search, limit, offset }) {
  // Never search the combo identifier table; a component is a physical SKU.
  return (await client.query(PHYSICAL_COMPONENT_SELECT +
    ' AND p.is_active AND p.is_orderable AND p.is_inventory_managed AND v.is_active AND v.is_sellable' +
    ' AND u.is_active AND v.conversion_to_base > 0 AND base.base_count=1' +
    ' AND base.base_variant_id IS NOT NULL AND base.base_unit_active AND base.base_conversion=1' +
    " AND ($2='' OR strpos(lower(concat_ws(' ', v.sku, v.name, p.code, p.name)), lower($2))>0" +
    " OR EXISTS (SELECT 1 FROM shared.product_barcodes pb WHERE pb.installation_id=v.installation_id AND pb.variant_id=v.id AND pb.is_active AND strpos(lower(pb.normalized_barcode),lower($2))>0))" +
    ' ORDER BY v.sku,v.id LIMIT $3 OFFSET $4',
    [installationId, search, limit, offset],
  )).rows;
}

export async function insertCombo(client, { installationId, id, sku, barcode, actorId }) {
  await client.query('INSERT INTO shared.product_combos (installation_id,id,sku,barcode,current_revision,created_by) VALUES ($1,$2,$3,$4,1,$5)', [installationId,id,sku,barcode,actorId]);
}

export async function insertRevision(client, { installationId, id, revision, data, actorId }) {
  await client.query(
    'INSERT INTO shared.product_combo_revisions (installation_id,combo_id,revision,name,barcode,unit_id,unit_code_snapshot,unit_name_snapshot,tax_basis,is_active,image_key,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
    [installationId,id,revision,data.name,data.barcode,data.unitId,data.unitCode,data.unitName,data.taxBasis,data.isActive,data.imageKey,actorId],
  );
  for (const [index, row] of data.components.entries()) {
    await client.query(
      'INSERT INTO shared.product_combo_components (installation_id,combo_id,revision,position,variant_id,base_variant_id,sku_snapshot,name_snapshot,unit_id,unit_code_snapshot,unit_name_snapshot,quantity_per_bundle,conversion_to_base) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)',
      [installationId,id,revision,index+1,row.variantId,row.baseVariantId,row.sku,row.name,row.unitId,row.unitCode,row.unitName,row.quantityPerBundle,row.conversionToBase],
    );
  }
}

export async function setCurrentRevision(client, { installationId, id, revision, barcode }) {
  await client.query('UPDATE shared.product_combos SET current_revision=$3, barcode=$4 WHERE installation_id=$1 AND id=$2', [installationId,id,revision,barcode]);
}

export async function listPriceItems(client, { installationId, id }) {
  return (await client.query('SELECT * FROM shared.product_combo_price_items WHERE installation_id=$1 AND combo_id=$2 ORDER BY price_list_id, created_at, id', [installationId,id])).rows;
}

export async function getPriceItem(client, { installationId, id, itemId, forUpdate = false }) {
  return (await client.query('SELECT * FROM shared.product_combo_price_items WHERE installation_id=$1 AND combo_id=$2 AND id=$3' + (forUpdate ? ' FOR UPDATE' : ''), [installationId,id,itemId])).rows[0] ?? null;
}

export async function insertPriceItem(client, { installationId, id, itemId, data, actorId }) {
  return (await client.query(
    'INSERT INTO shared.product_combo_price_items (installation_id,combo_id,id,price_list_id,adjustment_type,amount_minor,rate_bps,min_quantity,max_quantity,effective_from,effective_to,external_rule_code,note,source_metadata,is_active,created_by,updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$16) RETURNING *',
    [installationId,id,itemId,data.priceListId,data.adjustmentType,data.amountMinor,data.rateBps,data.minQuantity,data.maxQuantity,data.effectiveFrom,data.effectiveTo,data.externalRuleCode,data.note,data.sourceMetadata??{},data.isActive,actorId],
  )).rows[0];
}

export async function updatePriceItem(client, { installationId, id, itemId, data, actorId }) {
  return (await client.query(
    'UPDATE shared.product_combo_price_items SET amount_minor=$4,rate_bps=$5,min_quantity=$6,max_quantity=$7,effective_from=$8,effective_to=$9,external_rule_code=$10,note=$11,source_metadata=$12,is_active=$13,revision=revision+1,updated_at=clock_timestamp(),updated_by=$14 WHERE installation_id=$1 AND combo_id=$2 AND id=$3 RETURNING *',
    [installationId,id,itemId,data.amountMinor,data.rateBps,data.minQuantity,data.maxQuantity,data.effectiveFrom,data.effectiveTo,data.externalRuleCode,data.note,data.sourceMetadata??{},data.isActive,actorId],
  )).rows[0];
}
