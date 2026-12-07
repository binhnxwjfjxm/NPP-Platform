# Issue #1357 — Employee sales credit

Exact base: `dd9eb4c49fbe5e05176b75b7c38bbe58916b3b7e`. One PR, no production operation authorized.

- The employee record and login account stay independent. Work policy is optional on creation; attendance/payroll still require their existing prerequisites.
- Migration 172 adds two nullable fields and an update trigger at first confirmation; no backfill. MCP source wins, then assigned customer employee for non-MCP registered customers, then creator user employee. Walk-in and MCP-without-source retain creator fallback. Once captured, credit is immutable, including unavailable; confirmed legacy rows continue existing report attribution and are not retroactively assigned.
- Sales reporting filters at the order fact grain across current/previous periods, summary, document list, breakdowns, reconciliation and both list and analysis exports. IDs are validated, bounded and scoped by installation/warehouse. Options derive from authorized orders in the current/comparison periods, independent of employee selection.
- Actor, source_employee_id, authorization, stock, price and receivable are not changed.
- Migration/backup/restore/reconciliation and backend/frontend releases require separate owner authorization. CI, Codex review and smoke are separate verification gates.
