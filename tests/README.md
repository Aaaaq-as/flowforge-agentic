# FlowForge Public Reliability Test Suite

Reproducible, zero-mock verification suite covering `flowforge-rules/3.2` across the deterministic graph engine, Proposal Gate, receipt verifier, and cross-origin Action Bridge (including runtime `checkSchema` + `validateData`).

## Run Locally

Requires Node.js 20+ (uses built-in Web Crypto `crypto.subtle`, zero npm dependencies):

```bash
node tests/reliability-suite.mjs
node tests/reliability-suite.mjs --json
```

## Covered Categories (25 Cases)

| ID | Category | What It Verifies |
|---|---|---|
| `P0-01-db-write-ingress` | Service ingress spoof | `db_write` cannot impersonate `api_gateway -> order_svc` service call |
| `P0-02-auth-check-callback` | Event callback spoof | `auth_check` with `op=inventory_result` cannot satisfy event delivery |
| `CORE-03-same-score-order-write` | Wrong order write | Identical topology & score (0/100): `inventory_result` fails 2/3 vs `order_write` passes 3/3 |
| `VETO-04-missing-async-consumer` | Missing async consumer | Flawed async queue proposal omitting consumer triggers `VETOED` |
| `AUTH-05-illegal-auth-routing` | Illegal auth routing | `auth_check` blocked from ingress; `async_pub` blocked from satisfying `ARCH-002` |
| `CACHE-06-read-write-confusion` | Cache read/write mix | Changing `sem_cache -> vector_db` to `db_write` breaks `bp_rag_query` |
| `INGRESS-07-rag-prefix-spoof` | Prefix ingress spoof | `db_write` on `client_ui -> api_gw` breaks `bp_rag_ingest` |
| `SAFE-08-legitimate-architectures` | Anti-false-positive | All 4 presets, Auto-Fix (async pub/sub + cache hop), and inserted Rate Limiter pass |
| `AGENT-09-proposal-gate-veto` | Agent Proposal Gate | Agent deleting `order_write`, adding `ARCH-001`, or creating sneaky `db_write` cycle are all `VETOED` with zero committed mutation |
| `UNDO-10-stale-receipt-invalidation` | Stale receipt | Undo clears stale receipt digest |
| `BRIDGE-11-anonymous-consistency` | Cross-site topology | Bridge preset parity, ghost node rejection, explicit `topology_only` label |
| `BRIDGE-12-operation-semantic-parity` | Cross-site operation audit | Anonymous bridge `edges[].op` + `requiredOperation` parity & rejection of malformed ops (no silent downgrade) |
| `VETO-13-multi-preset-demo-veto` | Multi-preset veto | RAG & Payments broken-consumer demos trigger `VETOED`; Minimal SaaS suggests `fragile-shop` |
| `RECEIPT-14-export-and-independent-verify` | Receipt integrity | Exported receipt includes constraints & provenance, recomputes identically, and detects tampering |
| `P0-15-separate-components-and-via` | Path continuity | Disconnected subgraphs & omitted `via` fail 0/1; joined implicit/explicit `via` passes with contiguous real path including actor |
| `P0-16-different-target-endpoint` | Endpoint consistency | Writing to `db` while declaring unreachable endpoint `billing` fails 0/1 |
| `P0-17-cache-hop-cannot-satisfy-write` | Cache-write mismatch | `allowCacheHop: true` with `db_write` rejected by bridge & engine; legal `db_read` cache hop passes 100/100 |
| `P0-18-wrong-destination-role` | Endpoint role check | `db_write` targeting a `service` node (not `database`/`cache`) fails 0/1 |
| `P1-19-event-allow-async-flag` | Async flag enforcement | `requiredEventOp` with `allowAsync: false` rejects queue delivery; `true` and omitted default allow it |
| `P1-20-accurate-verification-level` | Verification level | `minimal-saas` reports `topology_only`, `realtime-payments` reports `mixed`, `fragile-shop` reports `operation_semantic` |
| `P1-21-challenge-single-step-update-undo` | Challenge UX | Challenge Load A + direct `op` update restores 3/3 in one step and undoes cleanly to 2/3 |
| `P1-22-receipt-rules-version-check` | Receipt versioning | Independent recomputation explicitly flags `rulesVersionMatched=false` when rules version changed |
| `P0-23-required-op-allow-async` | Required-op async check | `requiredOperation` strictly enforces `allowAsync` (default `false`, explicit `false`/`true`) on `async_pub` and `async_sub` |
| `P1-24-custom-event-receipt-roundtrip` | Receipt default parity | Custom `requiredEventOp` graphs with omitted, `true`, and `false` `allowAsync` round-trip identically through full receipt verification |
| `P1-25-challenge-autolabel-and-custom-note` | Challenge display sync | Challenge edge auto-label, Mermaid, and Undo stay synchronized in both directions while preserving custom user notes |

## Historical Failures Caught & Fixed

- **v3.2 (`flowforge-rules/3.0`)**: Broad `isSyncEdge` check allowed `db_write` on `api_gateway -> order_svc` (95/100, 3/3 false pass) and `auth_check` on `inventory_svc -> order_svc` (3/3 false pass). Fixed in `flowforge-rules/3.1` by decoupling cycle detection from endpoint-role × edge-kind validation.
- **v3.3 (`flowforge-rules/3.1`)**: Omitting optional `via` on anonymous bridge inputs bypassed ingress reachability to `actor` and allowed disconnected components or mismatched endpoints to pass; `allowCacheHop: true` allowed two `db_read` hops to satisfy `db_write`; `requiredEventOp` ignored `allowAsync: false`; `minimal-saas` preset hardcoded `operation_semantic`. Fixed in `flowforge-rules/3.2`.
