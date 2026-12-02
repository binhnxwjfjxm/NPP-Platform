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

## Third increment — direct execution and cost reporting
- Second increment passed all five workflows and clean Codex at `9e86579ae9df66bc0fe7c9bf31ba308d6c168a5d`; the only red Pack 8 was an npm connection reset, then passed on retry without a source change.
- Shared direct-sales gross-margin SQL: retained physical quantities after undelivered returns, exact original and returned movement costs, cumulative rounding and fail-closed exceptions for mismatched/missing facts. Both report and export reuse it.
- New real PostgreSQL scenario: separate managed warehouse, two locations force a carton line to split, partial undelivered return plus full tea return, over-return rejection, manual completion, partial/full payment and overpay rejection, direct pickup completion/payment, rebuild real MWA cost facts and reconcile report/export with recognized revenue and net movement costs. CI and Codex must verify this increment.

## Fourth increment — trip execution, COD and refund
- Third increment passed 5/5 workflows and clean Codex at `7723eacadc4283900e7bad52c32891deb3008608`; manual/direct pickup, payments and direct gross margin report/export verified.
- Correct shared Customer Return eligibility and locked creation to use posted accepted sales quantities, not all inventory issued before a partially accepted trip. Prevent claims on undelivered or already returned stock; no change to financial posting guards or migrations.
- New real PostgreSQL/API integration: trip planning/lock/dispatch replay, partial acceptance by driver with per-line immutable amounts, reject over-return, require trip stock reconciliation, receive unsold stock once, cash COD collection/payment, cash handover/acceptance replay and zero custody, trip closure, customer return on actually delivered stock, credit, refund/replay/reversal/refund again, final zero customer ledger. Exact-head CI/Codex required.
- The first trip integration at `b5a22c2157ae6f13be264cc175cc36d7e4b33706` passed through dispatch, partial delivery, stock return, COD custody/acceptance, close and customer return credit. CI failed at the existing refund HTTP route: `unexpected_outbox_event` rolled back the transaction because the shared mutation callback inserted an outbox event but omitted its `eventId` in the return value. Correct the callback to declare the actual event, keep the strict transaction invariant, and assert exact audit/outbox counts across refund/reversal replay. This fixes the shared credit/refund route, not the test expectation.
- Fourth increment passed 5/5 CI and clean Codex at `5ab05fc3420889f94ab6d5360594d2853195e0dd`, including refund HTTP/ledger/event assertions.

## Fifth increment — trip return costing and gross margin
- Resolve historical trip return cost from posted immutable receipt line -> original inventory issue movement line, validating scope, direction, lot, quantity and movement. Both cost projectors reject missing original cost rather than using current average. No rewriting historical metadata or migration.
- Share delivery-sale report/export SQL: compare accepted quantities with issued minus reconciled unsold return quantities and subtract their exact cost facts. Incomplete or inconsistent trip reconciliation is a cost exception; fully delivered/pickup lines unchanged.
- Real scenario in an isolated warehouse raises current average after trip dispatch and before return. Assert incomplete report exception, original issue cost for unsold/customer return, both cost projectors, final recognized net revenue, COGS, margin and export parity. Exact-head CI and Codex required.

- CI at `018a15475d1dc204535f1a13c3854957962b070b`: five workflows reproduced one assertion (1,338 of 1,339 API tests passed); Codex clean. The cost facts and original return amounts had passed before the gross-margin assertion. The test mixed simulated Dec 5 trip dates with the real Dec 2 HTTP receipt clock; migration 055 recognizes the credit on `received_at::date`, so the Dec 5–6 report excluded that credit. Use the real receive transaction with the deterministic Dec 6 context, retaining the existing HTTP receipt integration, assert the posted credit date and independent sale/return daily totals. No production accounting policy, migration, or reporting query change in this correction.

## Remaining acceptance
Tracked lots/expiry, pre/post-execution amendments and final activation/UI acceptance still need integrated proof. The existing services for delivery inventory, manual returns, receivables and gross-margin export use physical sales order line identity; source audit alone is not full acceptance. Do not activate production or mark Lot C complete.
