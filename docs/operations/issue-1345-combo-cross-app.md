# Issue #1345 — Lot D cross-app combo acceptance

Base main `a6b5f3349a7e0ee3f7c2ca50c570531e6cd5b9b7` is the owner-authorized gated merge of #1350. Source-only; no migration, deployment or production activation. Website/Customer Ordering repo exact main at audit: `ac87bf22c1b692f54b78bde008c49041abab5cf0`.

## First increment — Retail read-only preview
- Isolated Retail catalog and quote paths in the Company API and Retail BFF. Only active combo definitions, explicit combo identity rather than ordinary variant ID, catalog search by SKU/name/barcode. Canonical Retail channel, server pricing time, customer and warehouse scope; price/tax/availability/fingerprint all from the existing Company preview. No client channel, price, group or historical-time override. Read-only repeatable-read transaction. No mutation or synthetic SKU.
- Both gateways require a development/test runtime and `NPP_COMBO_LOT_D_PREVIEW=true`; the Company adapter additionally checks the authenticated Retail source and read permissions. Existing production gates and ordinary Retail flows unchanged.
- PostgreSQL regression covers inactive search, all price facts from the canonical resolver, channel-specific price, forged inputs, expiry, scope and installation isolation. Exact-head CI/Codex required; no claim of local DB verification.

## Second increment — Retail canonical draft
- Verified first increment with 6/6 CI and clean Codex at `2df8a0d05e2988b45539487e5c9901ab904860c4`. Reuse its environment/source gate for canonical Retail draft creation and editing, restricted to the existing pickup workflow and server-resolved RETAIL channel. Company gate and test-only confirmation remain separate; no Retail confirmation/checkout activation.
- Extend isolated PostgreSQL fixture to cover entry normalization, mixed combo and loose SKU identity, canonical price/fingerprint, tampering, old editor and component edit denial, persisted read and expired-quote draft preservation, resize rejection and blocked confirmation. Verify exact new head in CI/Codex; no claim of local DB tests.

## Remaining release acceptance
- Retail cart UI, draft save/reopen wiring, checkout, receipts and retry with independent group/line identity; MCP and Customer Ordering authorized canonical adapters and UI; Delivery/Admin contract audit.
- Carry #1344 tracked-lot/expiry, confirmed-order amendments and final integrated/UI acceptance as release blockers. No production switch until complete end-to-end acceptance, CI/Codex, and owner-approved rollout.

- First review: 6/6 CI passed on `797ffe59e5404269bcdd7e77eee686fb085550c6`. Valid Codex P2: shared status mapper unintentionally altered existing warehouse/customer errors. Restored the exact ordinary mapper, isolated combo status mapping at the new route only, and added regression assertions. Verify the corrected head separately.

## Third increment — Retail cart and draft recovery
- Previous exact head `a527c5482da0f55afd6f3539f543c37d73f22b0c`: six CI workflows PASS, clean Codex. Add gated combo picker and quote refresh in the existing Retail workspace. Combo cart identity is separate from physical variant ID; save explicit comboGroups via the existing Company draft API and durable device outbox. Reopen from version-local group snapshots, preserve original fingerprint/price until count/customer/warehouse changes, prevent malformed snapshot expansion and automatic rebase of combo writes. Verify mixed cart and queued intent matching by group identity; exclude combo identifiers from ordinary price/availability endpoints. Checkout and printing remain locked until their own acceptance. No rollout or migration; exact-head CI and Codex required.

- Review of `c201af42ab1adfc12b47648e0755ad6e8d5c69cd`: five CI workflows PASS, Retail frontend 163/165 unit tests PASS (two pre-existing source assertions still expected the old inline cart assignment and old pickup edit gate). Update those assertions to enforce prevalidation before changing order state and the existing stock plus combo gate. Valid Codex P2: strict ACK matching is not a partial conflict rebase. Separate explicit operator-selected reconciliation; preserve valid existing group identity, clear missing/replaced/changed-price identities and stale quotes, refresh changed count/context, validate snapshot before discarding queued intent, leave strict ACK and original immutable retry payload untouched. Regress deletion, replacement, pricing, context changes and conflict recovery. No production activation.
