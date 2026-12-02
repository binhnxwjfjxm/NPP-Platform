# Company combo sales release candidate

References #1341, #1343 and #1344. No schema change. Preserve all existing combo definitions, including owner-created catalog trial records; no automatic activation of records.

## Scope
- Company catalog activation/deactivation, price-rule effectivity and combined quick-search for SKU and combo.
- Server quote and immutable order-group snapshots; component fulfillment, original accounting/returns/costing services.
- Company confirmation and amendments using the existing release/replace-fulfillment guards. Retail, MCP and Customer Ordering sales are not enabled. Combo image upload retains its separate preview gate.
- Availability for combos excludes non-sellable location/lot/expiry stock; confirmation checks eligible physical capacity under existing warehouse locks.

## Release gate
The backend capability is off by default and is scoped to authenticated Company context. Only after CI, Codex review and acceptance of the reviewed release, separately authorize Company API deployment, frontend deployment and configuration of non-secret `NPP_COMPANY_COMBO_SALES_ENABLED=true` on the Company API. The frontend checks authenticated API capability and otherwise stays in catalog-only mode. No flag is to be enabled on an old backend. No migration required. Existing catalog records remain inactive until a user explicitly activates them.

## Verification
Run Company CI, API PostgreSQL integration and browser E2E, including active/inactive catalog search, pricing before/within/after the period, confirmation with component demand, stock rejection, reopening/printing group snapshots, existing manual/warehouse/trip/receivable/return/COGS regression tests. Complete real warehouse acceptance for lot/expiry and amended confirmed/executed orders before enabling production. Do not describe a candidate or a green static test as production acceptance.

Rollback: disable new Company sales through the backend capability; preserve confirmed order snapshots and existing fulfillment/finance execution. Never delete combo records or physical order lines. Resolve any open combo drafts under a reviewed operational plan before rolling back code.
