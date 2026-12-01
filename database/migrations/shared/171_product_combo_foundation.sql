-- A combo is a commercial catalog identity, never a physical product variant.
-- Additive migration: legacy stock, order lines and price item rows remain unchanged.
CREATE TABLE shared.product_combos (
  id uuid PRIMARY KEY,
  installation_id text NOT NULL CHECK (char_length(installation_id) BETWEEN 1 AND 128),
  sku text NOT NULL CHECK (sku ~ '^[A-Z0-9._-]{1,96}$'),
  barcode text NULL CHECK (barcode IS NULL OR (char_length(barcode) BETWEEN 1 AND 128 AND barcode = upper(btrim(barcode)))),
  current_revision bigint NOT NULL CHECK (current_revision > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL,
  UNIQUE (installation_id, id),
  UNIQUE (installation_id, sku),
  UNIQUE (installation_id, barcode)
);

CREATE TABLE shared.product_combo_revisions (
  installation_id text NOT NULL,
  combo_id uuid NOT NULL,
  revision bigint NOT NULL CHECK (revision > 0),
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 256),
  barcode text NULL CHECK (barcode IS NULL OR (char_length(barcode) BETWEEN 1 AND 128 AND barcode = upper(btrim(barcode)))),
  unit_id uuid NOT NULL,
  unit_code_snapshot text NOT NULL,
  unit_name_snapshot text NOT NULL,
  tax_basis text NOT NULL CHECK (tax_basis IN ('INCLUSIVE', 'EXCLUSIVE')),
  is_active boolean NOT NULL,
  image_key text NULL CHECK (image_key IS NULL OR image_key = 'app-customer/combos/' || combo_id::text || '.webp'),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL,
  PRIMARY KEY (installation_id, combo_id, revision),
  FOREIGN KEY (installation_id, combo_id) REFERENCES shared.product_combos (installation_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (installation_id, unit_id) REFERENCES shared.units_of_measure (installation_id, id) ON DELETE RESTRICT
);
ALTER TABLE shared.product_combos ADD CONSTRAINT product_combo_current_revision_fk
  FOREIGN KEY (installation_id, id, current_revision)
  REFERENCES shared.product_combo_revisions (installation_id, combo_id, revision)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE shared.product_combo_components (
  installation_id text NOT NULL,
  combo_id uuid NOT NULL,
  revision bigint NOT NULL,
  position integer NOT NULL CHECK (position BETWEEN 1 AND 50),
  variant_id uuid NOT NULL,
  base_variant_id uuid NOT NULL,
  sku_snapshot text NOT NULL,
  name_snapshot text NOT NULL,
  unit_id uuid NOT NULL,
  unit_code_snapshot text NOT NULL,
  unit_name_snapshot text NOT NULL,
  quantity_per_bundle numeric(20,6) NOT NULL CHECK (quantity_per_bundle > 0),
  conversion_to_base numeric(20,6) NOT NULL CHECK (conversion_to_base > 0),
  PRIMARY KEY (installation_id, combo_id, revision, position),
  UNIQUE (installation_id, combo_id, revision, variant_id),
  FOREIGN KEY (installation_id, combo_id, revision)
    REFERENCES shared.product_combo_revisions (installation_id, combo_id, revision) ON DELETE RESTRICT,
  FOREIGN KEY (installation_id, variant_id) REFERENCES shared.product_variants (installation_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (installation_id, base_variant_id) REFERENCES shared.product_variants (installation_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (installation_id, unit_id) REFERENCES shared.units_of_measure (installation_id, id) ON DELETE RESTRICT
);

-- These are price-list items for a different target kind, NOT another list,
-- scope hierarchy, or price engine. Old SKU-only readers never see combo IDs.
CREATE TABLE shared.product_combo_price_items (
  id uuid PRIMARY KEY,
  installation_id text NOT NULL,
  combo_id uuid NOT NULL,
  price_list_id uuid NOT NULL,
  adjustment_type text NOT NULL CHECK (adjustment_type IN ('FIXED_PRICE','PERCENT_DISCOUNT','AMOUNT_DISCOUNT','PERCENT_MARKUP','AMOUNT_MARKUP')),
  amount_minor bigint NULL CHECK (amount_minor IS NULL OR amount_minor BETWEEN 0 AND 99999999999999),
  rate_bps integer NULL CHECK (rate_bps IS NULL OR rate_bps BETWEEN 0 AND 1000000),
  min_quantity numeric(20,6) NOT NULL DEFAULT 0 CHECK (min_quantity >= 0 AND min_quantity = trunc(min_quantity)),
  max_quantity numeric(20,6) NULL CHECK (max_quantity IS NULL OR (max_quantity > min_quantity AND max_quantity = trunc(max_quantity))),
  effective_from timestamptz NULL,
  effective_to timestamptz NULL,
  source_kind text NOT NULL DEFAULT 'ADMIN' CHECK (source_kind = 'ADMIN'),
  source_key text NULL CHECK (source_key IS NULL),
  external_rule_code text NULL CHECK (external_rule_code IS NULL OR char_length(btrim(external_rule_code)) BETWEEN 1 AND 128),
  note text NULL CHECK (note IS NULL OR char_length(note) <= 2000),
  source_metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(source_metadata) = 'object'),
  is_active boolean NOT NULL DEFAULT true,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL,
  updated_by text NOT NULL,
  UNIQUE (installation_id, id),
  CHECK (effective_to IS NULL OR effective_from IS NULL OR effective_to > effective_from),
  CHECK (
    (adjustment_type IN ('FIXED_PRICE','AMOUNT_DISCOUNT','AMOUNT_MARKUP') AND amount_minor IS NOT NULL AND rate_bps IS NULL)
    OR (adjustment_type IN ('PERCENT_DISCOUNT','PERCENT_MARKUP') AND amount_minor IS NULL AND rate_bps IS NOT NULL)
  ),
  FOREIGN KEY (installation_id, combo_id) REFERENCES shared.product_combos (installation_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (installation_id, price_list_id) REFERENCES shared.price_lists (installation_id, id) ON DELETE RESTRICT
);
CREATE INDEX product_combo_price_resolution_idx
  ON shared.product_combo_price_items (installation_id, combo_id, is_active, price_list_id);
CREATE UNIQUE INDEX product_combo_price_rule_identity_idx
  ON shared.product_combo_price_items (installation_id, combo_id, price_list_id, adjustment_type, min_quantity, max_quantity, effective_from, effective_to)
  NULLS NOT DISTINCT;

-- Atomically arbitrate identifiers across old catalog and new catalog. Existing
-- product SKU/code/barcode overlap is preserved (same PRODUCT claim); a combo
-- may not claim any of those identifiers. Historical claims remain reserved.
-- AFTER triggers avoid claiming unsuccessful INSERT ... ON CONFLICT DO NOTHING.
LOCK TABLE shared.products, shared.product_variants, shared.product_barcodes IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE shared.combo_catalog_identifiers (
  installation_id text NOT NULL,
  identifier text NOT NULL CHECK (identifier = upper(btrim(identifier)) AND char_length(identifier) BETWEEN 1 AND 128),
  owner_kind text NOT NULL CHECK (owner_kind IN ('PRODUCT','COMBO')),
  combo_id uuid NULL,
  PRIMARY KEY (installation_id, identifier),
  CHECK ((owner_kind = 'COMBO') = (combo_id IS NOT NULL)),
  FOREIGN KEY (installation_id, combo_id) REFERENCES shared.product_combos (installation_id, id) ON DELETE RESTRICT
);
INSERT INTO shared.combo_catalog_identifiers (installation_id, identifier, owner_kind)
SELECT installation_id, upper(btrim(identifier)), 'PRODUCT'
FROM (
  SELECT installation_id, code AS identifier FROM shared.products
  UNION
  SELECT installation_id, sku AS identifier FROM shared.product_variants
  UNION
  SELECT installation_id, normalized_barcode AS identifier FROM shared.product_barcodes
) AS existing_identifiers
ON CONFLICT DO NOTHING;

-- Serialize identifier-claiming catalog writes per installation, never
-- cross-installation reads, pricing, stock or sales operations. Application
-- entrypoints acquire this before taking product/variant rows FOR UPDATE.
CREATE FUNCTION shared.lock_combo_catalog_writes(p_installation_id text)
RETURNS void LANGUAGE plpgsql AS $catalog_lock$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('npp:combo-catalog:' || p_installation_id, 0));
END;
$catalog_lock$;

CREATE FUNCTION shared.claim_combo_catalog_identifier(
  p_installation_id text, p_identifier text, p_owner_kind text, p_combo_id uuid
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_identifier IS NULL THEN RETURN; END IF;
  PERFORM shared.lock_combo_catalog_writes(p_installation_id);
  INSERT INTO shared.combo_catalog_identifiers AS claimed (installation_id, identifier, owner_kind, combo_id)
  VALUES (p_installation_id, upper(btrim(p_identifier)), p_owner_kind, p_combo_id)
  ON CONFLICT (installation_id, identifier) DO UPDATE
    SET owner_kind = EXCLUDED.owner_kind
    WHERE claimed.owner_kind = EXCLUDED.owner_kind
      AND claimed.combo_id IS NOT DISTINCT FROM EXCLUDED.combo_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '23505', CONSTRAINT = 'combo_catalog_identifier_conflict',
      MESSAGE = 'Catalog identifier is already reserved';
  END IF;
END;
$$;
CREATE FUNCTION shared.guard_combo_catalog_identifier() RETURNS trigger LANGUAGE plpgsql AS $catalog_guard$
DECLARE
  claim_identifier text;
BEGIN
  IF TG_TABLE_NAME = 'product_combos' THEN
    IF TG_OP = 'UPDATE' THEN
      IF OLD.installation_id = NEW.installation_id AND OLD.sku = NEW.sku AND OLD.barcode IS NOT DISTINCT FROM NEW.barcode THEN RETURN NEW; END IF;
    END IF;
    -- Acquire normalized claims in one deterministic order even for swapped
    -- SKU/barcode pairs. A FOR loop fixes the order of lock acquisition.
    FOR claim_identifier IN
      SELECT DISTINCT upper(btrim(value)) COLLATE "C"
      FROM unnest(ARRAY[NEW.sku, NEW.barcode]) AS identifiers(value)
      WHERE value IS NOT NULL
      ORDER BY 1
    LOOP
      PERFORM shared.claim_combo_catalog_identifier(NEW.installation_id, claim_identifier, 'COMBO', NEW.id);
    END LOOP;
  ELSIF TG_TABLE_NAME = 'products' THEN
    IF TG_OP = 'UPDATE' THEN
      IF OLD.installation_id = NEW.installation_id AND OLD.code = NEW.code THEN RETURN NEW; END IF;
    END IF;
    PERFORM shared.claim_combo_catalog_identifier(NEW.installation_id, NEW.code, 'PRODUCT', NULL);
  ELSIF TG_TABLE_NAME = 'product_variants' THEN
    IF TG_OP = 'UPDATE' THEN
      IF OLD.installation_id = NEW.installation_id AND OLD.sku = NEW.sku THEN RETURN NEW; END IF;
    END IF;
    PERFORM shared.claim_combo_catalog_identifier(NEW.installation_id, NEW.sku, 'PRODUCT', NULL);
  ELSIF TG_TABLE_NAME = 'product_barcodes' THEN
    IF TG_OP = 'UPDATE' THEN
      IF OLD.installation_id = NEW.installation_id AND OLD.normalized_barcode = NEW.normalized_barcode THEN RETURN NEW; END IF;
    END IF;
    PERFORM shared.claim_combo_catalog_identifier(NEW.installation_id, NEW.normalized_barcode, 'PRODUCT', NULL);
  END IF;
  RETURN NEW;
END;
$catalog_guard$;
CREATE TRIGGER combo_catalog_product_claim AFTER INSERT OR UPDATE OF installation_id, code
ON shared.products FOR EACH ROW EXECUTE FUNCTION shared.guard_combo_catalog_identifier();
CREATE TRIGGER combo_catalog_variant_claim AFTER INSERT OR UPDATE OF installation_id, sku
ON shared.product_variants FOR EACH ROW EXECUTE FUNCTION shared.guard_combo_catalog_identifier();
CREATE TRIGGER combo_catalog_barcode_claim AFTER INSERT OR UPDATE OF installation_id, normalized_barcode
ON shared.product_barcodes FOR EACH ROW EXECUTE FUNCTION shared.guard_combo_catalog_identifier();
CREATE TRIGGER combo_catalog_combo_claim AFTER INSERT OR UPDATE OF installation_id, sku, barcode
ON shared.product_combos FOR EACH ROW EXECUTE FUNCTION shared.guard_combo_catalog_identifier();

-- No sales-order or inventory mutation, and no production activation here.
