# Issue #1344 — Lot C: first confirmation and warehouse holds

Base `ca0a61eee5dfd95eb03659f09dd3d14d120a28f6` is the verified merge of Lot B (#1349); no deployment or migration.

## First increment
- First confirmation with combo groups is explicitly test-only, requiring both Lot B and Lot C preview flags, Company/test bootstrap principal and existing read/confirm permissions. Production, other application principals and the existing UI remain locked. Confirmed-order amendments with combo remain blocked.
- Confirm validates the stored allocation, group membership, saved context, price × count, physical quantity/conversion, actual discount and tax and document totals under the order/version lock before allocating a number. Ordinary lines keep the existing price verification. A server-observed revision protects the combo confirmation race.
- Canonical fulfillment groups physical demand by warehouse and active base SKU, retaining each sales order line identity. Reject changed base identity or inventory policy instead of silently dropping or redirecting a component. No synthetic movements or receivables.
- Real PostgreSQL test covers the three-price fixture, two resized groups plus loose line; expired allocation preserved, no-backorder rollback, scoped principal denial, backorder across shared base SKU, cancellation releases holds, fully stocked confirmation/cancel.
- Source-only, no new migration. Exact-head CI and Codex required.

## Second increment — pickup lifecycle integration
- First increment passed 5/5 workflows and clean Codex on `066731b27dee520a42501b398864d3796c92e717`.
- New real PostgreSQL/API scenario: one full-price combo plus a loose carton of the same SKU, canonical allocate/pick/pack, two partial pickup delivery orders, first issue replay and reversal/replay, reissue, stock and per-line gross/discount/tax/receivable reconciliation, partial component return, over-return and post-return reversal denial, remaining return and zero ledger balance. Confirmation remains test-only. Exact-head verification required for these new assertions.

## Remaining acceptance
Multi-lot/warehouse execution, direct pickup/manual/trip delivery, COD/refund/payment reconciliation, pre/post-execution amendments and reporting/costing still need integrated proof. The existing services for delivery inventory, manual returns, receivables and gross-margin export use physical sales order line identity; source audit alone is not full acceptance. Do not activate production or mark Lot C complete.
