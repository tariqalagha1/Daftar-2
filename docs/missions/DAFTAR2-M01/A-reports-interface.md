# Workstream A — Financial reporting interface

State: **DONE**, accepted. Baseline re-verified after the change.

## What was built

`app/src/pages/Reports.jsx` (773 lines) — one screen, ten statements, bound to
the already-certified engine at `/api/reports` (engine: `app-auth/src/reports.js`,
routes: `app-auth/src/routes/reports.js`, CSV: `app-auth/src/csv.js`).
No financial calculation is duplicated in the frontend: every figure shown,
including totals, is the value returned by the engine.

Wiring:
- route `/reports` — `app/src/App.jsx:160`
- client calls — `app/src/api.js:166-168` (`api.report`, `api.reportCsv`)
- navigation entry present in the shell nav

## Reports and their engine contracts

| Report (`name` param) | Payload fields used by the screen |
|---|---|
| `trial-balance` | `rows{account,code,name,type,debit,credit,balance}`, `totals{debit,credit,difference}`, `balanced` |
| `balance-sheet` | `assets{rows,total}`, `liabilities`, `equity`, `balanced`, `difference` |
| `income-statement` | `revenue{rows,total}`, `expenses{rows,total}`, `netProfit` |
| `ledger` | `party`/`account`, `rows{date,kind,reference,debit,credit,balance}`, `totals{debit,credit,difference}` |
| `vat-return` | `sales{purchase}{taxableAmount,vat,documents}`, `salesDocuments[]`, `purchaseDocuments[]`, `netVatDue`, `position` |
| `ar-aging` | `rows{party,current,days1to30,days31to60,days61to90,over90,total,invoices[]}`, `totals` |
| `ap-aging` | `rows{supplier,current,…,total,documents{number,date,due,daysLate,open}}`, `totals` |
| `customer-statement` | `party{id,name}`, `rows{date,kind,reference,debit,credit,balance}`, `closingBalance` |
| `stock-on-hand` | `rows{code,name,category,qty,price,value,costValue,outOfStock}`, `totals{value,costValue}` |
| `sales-summary` | `byCustomer[]`, `byProduct[]`, `totals{gross,documents}` |

## Required capabilities — where each lives

- Date filters / as-of: `from`/`to`/`asOf` params, applied per report only where the engine accepts them; `customer-statement` additionally requires `party`.
- Company selection: tenant-scoped company picker, passed as `companyId`.
- Totals: rendered from the engine's own `totals` object, styled as a footer row.
- Transaction drill-down: row click expands invoice/document detail (aging, VAT) or opens the ledger for the account.
- Printing: `print()` on the report region with a print-only CSS block.
- CSV export: same endpoint with `.csv` suffix via `api.reportCsv`, so the export is byte-identical to the certified server output, not a client-side re-serialisation.
- Loading / error states: skeleton while fetching, explicit error banner with retry, empty-state message.

## Verification performed

- `app-auth/src/reports.js` read end to end (435 lines) and every field above traced to the engine's returned object — no invented fields.
- `npm run build` in `app/` — 51 modules transformed, **150 route shells + 404.html** prerendered, exit 0.
- Full suite re-run after the change: **305 assertions, 0 failures** (see README).
