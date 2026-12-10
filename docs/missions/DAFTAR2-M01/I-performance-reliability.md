# WORKSTREAM I — PERFORMANCE & RELIABILITY

Updated: 2026-12-10

## State: I PASS on measured scope; one certification item recorded as PENDING

Every number below was read from a real run of `app-auth/bench/perf.mjs`; each run
persisted its own JSON under `app-auth/bench/results/`. No figure here is estimated.

## Defect found and fixed: N+1 query in `GET /api/state`

`app-auth/src/arch-c.js`, `cList()` `case 'invoices'`, fetched invoice lines once per
invoice:

```js
for (const r of rows) {
  const { rows: lines } = await q('SELECT * FROM c_invoice_line WHERE company_id = $1 AND invoice_id = $2 ORDER BY seq', [companyId, r.id]);
```

At 1,500 invoices that is 1,500 round trips inside one request. Replaced with one
grouped read plus an in-memory `Map` keyed by `invoice_id`, preserving the response
shape and the per-invoice `seq` ordering exactly (no API, schema or Architecture C change):

```js
const { rows: allLines } = await q('SELECT * FROM c_invoice_line WHERE company_id = $1 ORDER BY invoice_id, seq', [companyId]);
```

## A/B evidence — same tree, same parameters, only that patch differs

Both runs: `--invoices 1500 --read-iterations 5 --soak-requests 100`, 8 workers, one
process at a time (no concurrent benchmark), `PERF: PASS` in both.

| metric | before (N+1) `10-24-11` | after (grouped) `10-25-41` | change |
|---|---|---|---|
| `GET /api/state` p50 | 450.1 ms | **91.8 ms** | -79.6% |
| `GET /api/state` p95 | 530.7 ms | **113.7 ms** | -78.6% |
| `export` p50 | 380.6 ms | 112.8 ms | -70.4% |
| `vat-return` p50 | 29.3 ms | 17.4 ms | -40.7% |
| `reconcile` p50 | 16.2 ms | 19.7 ms | noise (write-bound) |
| `trial-balance.csv` p50 | 5.8 ms | 6.0 ms | unchanged |
| throughput, 600 req / 8 workers | 8.1 req/s (p95 2689 ms) | 9.4 req/s (p95 2049 ms) | +16% |
| soak | 100 req @ 4.6 req/s, 0 errors | 100 req @ 8.6 req/s, 0 errors | +87% |
| soak RSS | 302 -> 299 MB | 225 -> 221 MB | -26% |

Before the patch the same request at 300 invoices already cost 182 ms p50
(`perf-2026-12-10T09-58-21`): `state` was the dominant cost at every size.

## Checks asserted by the harness (all PASS in both A/B runs)

```
PASS  register
PASS  verification token delivered
PASS  login
PASS  company created
PASS  seed imported every row
PASS  8 concurrent readers, all 2xx
PASS  soak returned no 5xx
PASS  no record lost or duplicated by reads
PASS  ledger still reconciles
PASS  resident memory growth under 100 MB
```

## Second defect fixed here: non-ASCII download filenames

Arabic company names in `Content-Disposition` threw `ERR_INVALID_CHAR` (export 500).
`src/util.js` now exports `attachmentHeader(filename, fallback)` emitting an ASCII
fallback plus RFC 5987 `filename*=UTF-8''…`; used by the state export route and
imported by `src/routes/reports.js`.

## Regression proof after the patch (isolated DBs, sequential)

`app-auth` backend battery, exit 0 for every suite:

```
e2e                 49 passed      json-money        29 passed
functional          35 passed      concurrency       29 passed
inventory           27 assertions  backup-restore    28 passed
fields-190          58 passed      reports-reconcile 50 checks passed
m01_02              76 passed      m01_03            66 passed
migration-from-pre  17 passed
```

Total **464 assertions, 0 failures** — the pre-existing 464-assertion baseline is
intact. MCP read-only certification re-run green: **20 passed, 0 failed**
(`mcp/results/mcp-app-cert.json`); an earlier `exit=1` in this workstream was a bad
database path passed by hand (`data/mcp-cert2.sqlite`, non-existent), not a code
failure.

## PENDING — not certified, deliberately not re-benchmarked

1. **`GET /api/state` payload is still O(n) in invoices** by design: 1,500 invoices
   return the whole state in one response (~90 ms p50 here). Certifying a hard latency
   budget at 10k+ invoices would require a paginated/`?entity=` scoped state read,
   which is an API change and therefore out of scope for this workstream.
2. **Concurrency p95 is dominated by the state payload** (2049 ms p95 at 600 requests,
   8 workers). Numbers above are from a single warm process on this MacBook; they are
   not a server-class capacity certification.
3. **Soak depth**: 100-200 requests per run, RSS measured end-to-end; no multi-hour soak
   was run.
4. Performance work stopped on owner instruction to prioritise executable delivery.
