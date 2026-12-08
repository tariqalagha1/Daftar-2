# FUNC-001 — Business module functional certification

**Date:** 2026-12-08
**Baseline:** Daftar 2, Architecture C (Electron + Node + better-sqlite3 + React), stack unchanged.
**Scope of this report:** proving the *business* modules (documents → posting → ledger → reports) produce correct, reconcilable numbers in the **shipped** build, not just in the working tree.

---

## 1. Verdict

| Area | Status | Basis |
|---|---|---|
| Document capture → journal posting | **CERTIFIED** | 8 automated suites, 305 assertions, 0 failures |
| Report arithmetic (exact cent) | **CERTIFIED** | 50 assertions against figures fixed in advance |
| Reports inside the **packaged** app | **CERTIFIED** | 21/21 checks against the shipped backend |
| Ledger balance integrity (DB level) | **CERTIFIED** | every company's journal lines sum debit = credit to 0.00 |
| Tenant isolation (DB level) | **CERTIFIED (read-only probe)** | 0 child rows under a foreign company; isolation triggers present |
| Financial report **screens** in the GUI | **GAP** | GUI ships a per-screen summary only; reports are API/CSV |
| Windows runtime | **BLOCKED** | no Windows host; packaging verified, runtime not |

---

## 2. What was actually broken, and what was fixed

Three real defects were found by writing an independent reconciliation test rather than by reading code.

1. **`vatReturn` counted unsigned documents.** Every invoice/purchase row was summed, so a DRAFT inflated the taxable base, the tax and the document count, and `salesDocuments`/`purchaseDocuments` listed slips that were never issued. Fixed by computing `liveSales` / `livePur` with the existing `live()` predicate before summing.
2. **`salesSummary` dropped status through its `GROUP BY`.** The `live()` filter was therefore vacuous — draft and cancelled invoices were rolled into gross and document counts. Fixed by carrying status through the grouping.
3. **`customer-statement` was unreachable.** The function existed and the route layer special-cased it, but it was never registered in the `REPORTS` map, so `GET /api/reports/customer-statement` returned 404. Registered.

Commit: `fix(reports): exclude drafts/voids from VAT doc counts and customer roll-up; register customer-statement`

Follow-up commit: `test(reports): verify reports inside the packaged backend, not just the dev tree`

---

## 3. The reconciliation scenario (fixed before the code was run)

One company, one product, one supplier, one customer, VAT 15%:

| Event | Amount |
|---|---|
| Purchase 10 @ 100.00 | inventory 1,000.00, input VAT 150.00, AP 1,150.00 |
| Sale 4 @ 250.00 | revenue 1,000.00, output VAT 150.00, AR 1,150.00, COGS 400.00 |
| Customer receipt | 500.00 |
| Supplier payment (bank) | 300.00 |
| DRAFT invoice + CANCELLED invoice | must never appear anywhere |

Expected, derived by hand from the above (never from a report):

* inventory **600.00**, receivables **650.00**, cash **500.00**, bank **−300.00**, input VAT **150.00**
* payables **−850.00**, output VAT **−150.00**
* balance sheet: assets **1,600.00**, liabilities **1,000.00**, equity **600.00**, balanced
* income statement: net profit **600.00**
* VAT return: net due **0.00**, exactly **1** sales document
* AR aging (as of 2026-12-10): **650.00**
* customer statement closing balance: **650.00**
* trial-balance CSV export: served, > 2 lines

---

## 4. Evidence — development suites

Command: `cd app-auth && for t in e2e functional inventory fields-190 json-money concurrency backup-restore reports-reconcile; do node test/$t.mjs; done`

```
e2e                49 passed, 0 failed
functional         35 passed, 0 failed
inventory          27/27 assertions passed
fields-190         58 passed, 0 failed
json-money         29 passed, 0 failed
concurrency        29 passed, 0 failed
backup-restore     28 passed, 0 failed
reports-reconcile  50/50 checks passed — PASSED
```

Total: **305 assertions, 0 failures, all eight processes exit 0.**

---

## 5. Evidence — the packaged build

`app-auth/scripts/verify-packaged-reports.mjs` talks to the backend the shipped Electron app itself started (`http://127.0.0.1:64562`), authenticating with the session token the shipped window holds, and seeds its own throwaway company so the user's data is untouched.

```
$ node ../app-auth/scripts/verify-packaged-reports.mjs http://127.0.0.1:64562 "$TOKEN"
exit=0
21
21/21 checks passed against the packaged backend
packaged report verification PASSED
```

## 6. Evidence — database-level integrity (read-only)

`sqlite3 -readonly "~/Library/Application Support/Daftar 2/data/daftar2.sqlite"`

```
company                                 journal lines   debit      credit     diff
2378408b (فحص)                          2               288.22     288.22     0.00
740c13c8 (package verification run 1)   10              3200.00    3200.00    0.00
990ab455 (package verification run 2)   12              3500.00    3500.00    0.00
```

Cross-tenant probe — child rows whose company differs from their parent document:

```
invoice_line   0
purchase_line  0
journal_line   0
```

Schema carries the guarantees, not just the tests: `c_journal_line` has `daftar_tenant()` insert/update/delete guard triggers (`tenant_isolation: insert outside the active company`), a composite `(company_id, id)` primary key with composite foreign keys, and `journal_locked` triggers that refuse any edit to a posted entry.

---

## 7. Packaging (K.5)

Both artifacts rebuilt from committed source on 2026-12-08 and verified by inspecting the payload, not by trusting the build exit code:

| Artifact | Inner path | `reports.js` | Marker hits |
|---|---|---|---|
| `Daftar2-1.0.0-macOS-x64.zip` | `Daftar 2.app/Contents/Resources/app-auth/src/reports.js` | 21,618 B, 12:46 | 6 |
| `Daftar2-1.0.0-windows-x64.zip` | `Daftar 2-win32-x64/resources/app-auth/src/reports.js` | 21,618 B, 12:48 | 6 |

Marker hits = occurrences of `liveSales|customer-statement`, i.e. the fixed code is inside the shipped payloads.

---

## 8. GUI evidence and the one remaining gap

The packaged window was driven over CDP and navigated to **التقارير**. Screenshot: `/tmp/gui-reports.png` (attached as evidence). It renders 36 screens, 1 record, 0.00 value — a **per-screen summary**, not financial statements.

So the honest statement is: the ledger and every report are fully implemented and correct **at the API level, including inside the shipped backend**, and the GUI captures and posts the documents that feed them, but the shipping UI has no screens for trial balance / balance sheet / income statement / VAT / aging. Closing that is UI work on top of a certified engine, not an accounting fix.

---

## 9. Residual items

1. **GUI financial report screens** — not present; API + CSV only. Recommend as the next mission (display layer, no engine change).
2. **Windows runtime** — BLOCKED, no Windows host. Packaging verified; runtime uncertified. Not to be confused with Windows packaging.
3. **Test companies in the packaged data file** — three throwaway companies (`تحقق الحزمة …`, `شركة فحص …`) exist from verification runs. They are isolated, balanced and harmless; delete via the app if desired.
