# Issue #1343 — Lot B work in progress

Baseline `main@95666713a93102b0ede938bd6bf0a33b4b19af24`; migration 171 verified in production, see #1341. No production mutations or deployments for Lot B.

## Catalog slice
- Company product catalog has an isolated combo management modal (list/search, create/edit/stop, eligible physical component search, exact reference prices from canonical pricing, existing price-list rules, quantity and Vietnam-time validity). Existing catalog behavior is unchanged when disabled.
- A strictly allowlisted BFF forwards the authenticated workforce session and canonical idempotency keys. `NPP_COMBO_LOT_B_PREVIEW=true` is development/test only, hard disabled in production builds. Existing Lot A backend permissions remain authoritative; this is not a production activation switch.
- Component search uses the existing physical SKU projection, installation scope and positive conversion, base/active/unit/inventory gates. The original definition validator remains authoritative.
- Prices are not fixed retail/wholesale columns. BASE is the common price by default; optional scopes are the existing Company price lists. Reference totals are read-only and not used as an override. No inferred zero price. Explicit inclusive/exclusive tax basis and half-open Vietnam-time dates.
- New combo starts inactive, with price management separate; SKU and rule type/list immutable, revision required on edits. No fake image flag or separate storage. Actual R2 image upload remains outstanding.

## Not completed
- Lot B order group persistence, server-derived price allocation, identity-safe edit/remove/reopen/print, transactional revalidation and lifecycle guard against confirming/delivering combos; actual R2 image integration and end-to-end three combo sales fixtures.
- The PR is a draft, not merge-ready. No production frontend rollout. CI and Codex review required on the final full Lot B SHA; local checkout/DB not available in connector session.

## Draft-order backend increment
- Explicit `comboGroups` request (comboId, bundleCount, expectedFingerprint, optional sourceGroupId) only; client prices/components rejected. Company development/test gate, new/changed group re-resolved at server clock in repeatable-read audited transaction. Existing locked groups reuse persisted snapshot without repricing expired policy; group identity independent of variant identity. Physical line commercial trace contains server-owned version-local component/group metadata, ordinary price rule foreign keys not reused for combo rules. No new schema migration.
- Rounding delta is server-owned, separate from user's discount permission and included in exact legacy line amounts. Ordinary pricing continues on existing path; source line IDs of combo components cannot be used as loose rows. Old clients cannot implicitly remove groups. Confirm blocked both in commercial verification and under the legacy order lock.
- Tests added against PostgreSQL for all three prices, two groups sharing SKU and ordinary line, stale quote, forged amounts, other app denial, editing whole group and expiry, confirmation gate. CI required; UI order entry/print and actual R2 image handling remain separate outstanding work on this same draft PR.

- Draft UI increment: explicit combo search, review quote and add, edit/remove whole groups, preserve original quote on reopening unchanged context, compute preview totals from allocated basis plus rounding and document discount, tag physical rows on detail/print and disable copy/confirmation. Preview BFF accepts only canonical customer/channel/warehouse/count; never accepts historical pricing timestamp. Existing integration test fixtures with fixed 2026-12-01 expiry now generate future expiry, so unrelated delivery tests remain valid. No business-rule bypass. Browser end-to-end and R2 image handling still require completion and verification.
