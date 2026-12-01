# Issue #1342 — Combo Lô A: implementation checkpoint (WIP)

Baseline: main 45fe132f60f213022e7dc4e2b02836b012ab5577. This draft is not a production release.

## Implemented in the initial diff

- Pure server-side BigInt arithmetic for physical component capacity, shared-base aggregation and exact largest-remainder allocation of a bundle's price on an explicitly selected tax basis.
- Focused node tests. No production path imports these functions yet.
- Codex P2 correction: reject bundle basis totals outside the 14 whole-digit capacity of existing numeric(20,6) monetary columns; exact nonnegative allocations cannot exceed the guarded total. A shared BigInt money guard is tested with canonical tax results and aggregated totals; actual post-tax and whole-document validation must be wired in the later integration, not assumed complete.
- The initial helper does not resolve prices, compute tax, validate permissions, or reserve stock. Use canonical existing price, tax, stock and audit services for integration.

## Complete before ready for review

1. Audit exact main and live migration registry; next registry entry at initial audit is after 170. Add only additive migration(s) with installation-scoped references and explicit combo identity, version/snapshot, component quantities, audit and uniqueness. Protect representative SKU against legacy sellable/purchasable/stock paths at DB/service level; do not expose combo as a normal SKU. Existing pricing validation requires sellable variants: do not flip representative sellability as a shortcut. Design a narrow trusted combo pricing boundary reusing the existing scope/priority/timestamp resolver. Keep ordinary SKU behavior unchanged.
2. Implement catalog CRUD (name/SKU/barcode/image/active/units/components), permissions, stale revision protection, atomic transactions, audit/outbox and canonical idempotency; validate active physical components with exactly one inventory base; reject nested combos. Review both direct and import/update paths so legacy routes cannot make combo a physical SKU.
3. Integrate canonical price and warehouse availability services; server resolves component prices, conversion and stock (including holds). Fail closed for missing references. Explicit tax basis; reuse sales-order-commercial tax functions, check actual persisted unit price and quantity precision, invoke validateComboMoneyPrecision on canonical post-tax line amounts and complete document totals (including ordinary lines), and verify exact reconciliation. Preserve explicit historical snapshots and distinguish component line identity. No order-write integration or UI until later lots. If a precision guard needs adjustment, add a real PostgreSQL regression before changing it.
4. Cover CRUD, permission/tenant isolation, concurrent edits, migration registry and actual PostgreSQL test, price scopes/expiry and three fixture prices, multi-warehouse shared-base, fail-closed ordinary SKU consumer behavior, and ordinary catalog/pricing regressions.
5. Run exact-head full required CI and independent Codex review, address findings in one batch, report tests and blockers. Leave draft/unmerged, no production migration, deploy, or data changes.

Do not mark #1342 done from arithmetic tests alone.
