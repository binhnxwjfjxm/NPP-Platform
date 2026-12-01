# Issue #1342 — Combo sản phẩm, lô A

Baseline `main@45fe132f60f213022e7dc4e2b02836b012ab5577`. Source implementation on draft PR #1346; no production migration, deploy, or sale activation. CI, PostgreSQL tests and Codex must verify the final exact head.

## Design and invariants
- New typed combo identity in shared.product_combos, not an entry in shared.product_variants. Combo cannot be used as a regular stock, purchase or sale variant. All physical components are tenant-scoped real, sellable, inventory-managed SKUs with exactly one active base unit. No nested combos.
- Migration 171 adds versioned definitions, component snapshots, combo price-list target items and atomic normalized identifier arbitration. Existing product code/SKU/barcode overlap is preserved; combo codes may not overlap any ordinary catalog identifier. Historical code claims are reserved, including former barcodes. This is a deliberate compatibility/safety decision; backfill and trigger impact must pass rehearsal before any production migration.
- No wholesale/retail fixed price columns. Use an existing global BASE price list for one price for all channels/customers by default. Optional scoped rules reuse existing price lists, scope SQL, candidate ordering, canonical adjustment and stacking engine. New target-specific item table keeps old SKU readers, import/export and order paths unchanged; it is not a separate price authority.
- Explicit tax basis is mandatory, and preview must match Công Ty's existing order tax mode/rate; missing or mismatched tax setup fails closed. No invented VAT rates.
- Exact price allocation uses server-resolved component reference prices as weights only. Bundle price does not inherit the sum or automatic extra discounts of its components. The allocation plus internal integer-unit-price rounding delta and canonical tax arithmetic reconcile each line and aggregate; all persisted numeric(20,6) money/quantity boundaries checked. Rounding delta is NOT a client manual override/permission bypass. Lot B must integrate a trusted combo grouping and saved-price snapshot boundary; later C reconciles partial delivery/returns.
- Read-only preview obtains real stock availability from the canonical warehouse SKU preview (includes holds), groups shared inventory-base demand, and never creates stock or reserves it. Warehouse scope mandatory; no default warehouse guessing.
- Catalog revisions are append-only through the API; changes and archive status preserve old component snapshots. Price rule PATCH uses its own optimistic revision. The quote contains server-generated component quantities, base identity, tax/price facts, trace, revision and fingerprint; Lot B must revalidate and persist these, not trust client quote contents. Combo price item IDs belong to the combo target table, not the legacy SKU price-rule FK; persist combo provenance in the trusted group snapshot rather than assigning a foreign combo rule ID to a physical line's legacy price_rule_id.
- Product photo metadata reserves a deterministic R2 key under app-customer/combos; upload/render of actual binary is part of Lot B UI work, not a second storage provider.
- Combo catalog tables follow existing authorized full/product purge targets; operations-only preserves them. Only the exact initially-deferred NO ACTION current-revision pointer is excluded from deletion sorting, never dependency discovery or FK enforcement. PostgreSQL tests cover both delete targets, preserved configuration and installation isolation.
- Identifier claims use a deterministic normalized order for crossed SKU/barcode requests. External rule codes persist through create/update/preview and activation changes record the corresponding audit action.
- Management endpoints only; no frontend menus, public customer portal, legacy SKU search exposure, order/stock writes or production feature switch.

## API (Công Ty)
- GET/POST /api/products/combos; GET/PATCH /api/products/combos/:id.
- GET/POST /api/products/combos/:id/prices; PATCH /api/products/combos/:id/prices/:ruleId.
- POST /api/products/combos/:id/preview (read-only, scoped; no sale commit).
- Existing product read/write, price read/write, inventory read permissions, canonical actor/installation context, audit transaction and idempotency for writes. Revision is a decimal string. Deactivate rather than hard-delete.
- Price dates use existing half-open intervals; 05–20/12/2026 Vietnam time ends at 21/12/2026 00:00 +07:00. No actual owner combo fixtures are created in production.

## Verification and rollout
Added focused math tests, real PostgreSQL migration/API/price/stock/legacy-guard tests and permission tests. The code must still pass actual CI on this final head; no local PostgreSQL or full repo checkout in the current connector session. The initial P2 money overflow issue was fixed and prior SHA was reviewed clean; that is not evidence for this new diff.
No merge, migration or deploy until owner authorization. Before production: backup and restore rehearsal, migration compatibility/performance and full A–D end-to-end gates, explicitly audit purge/rollback and legacy barcode consumers when activating combo data. No production migration workflow added here.
