# FlowForge — Open Agentic System Architecture Studio

> **AI proposes. FlowForge verifies. You decide.**

Built for the **Open Agentic Web Challenge** (MVP Profile 0.3).  
Live Demo (GitHub Pages): **https://aaaaq-as.github.io/flowforge-agentic/**

FlowForge is a pure-static, browser-native multi-agent architecture studio where engineers design, edit, deterministically audit, and safely harden distributed system topologies—100% inside the browser with zero server runtime.

## Key Capabilities

1. **Swiss-Blueprint Interactive Architecture Canvas (`js/canvas.js`)**
   - Drag-and-drop SVG topology editor with dynamic viewport sizing, zoom controls, automatic layered layout, and **port-to-port drag connecting**.
   - Click any node for **full multi-hop upstream/downstream call-path tracing**, or click any edge to **insert a node directly onto the edge** (single-step Undo).
   - Instant **SVG** and **Mermaid (`flowchart LR`)** export, plus **EN / 中文** bilingual toggle (English default).

2. **Path-Aware & Operation-Aware Deterministic Auditor (`js/audit-engine.js`, `flowforge-rules/3.2`)**
   - Pure client-side graph algorithms (0 LLM hallucination):
     - `ARCH-001`: Direct Client-to-Database Exposure
     - `ARCH-002`: Unprotected Client Ingress Path (requires wired Gateway → sync `auth_check` → Auth/IAM; unwired draft nodes never inflate scores)
     - `ARCH-003`: Synchronous Circular Dependency (DFS on sync edges only)
     - `ARCH-004`: Single Point of Failure (`replicas < 2` on high fan-in nodes)
     - `ARCH-005`: Per-Edge Uncached Read Path to shared databases
     - `ARCH-006`: Disconnected / Draft Nodes (preserved on auto-fix)
     - `PATH-001`: Business Path & Operation Invariants (enforces endpoint-role × edge-kind semantics so `db_write`/`auth_check` cannot spoof service ingress or event callbacks, plus actor/operation verification such as `order_write`, `inventory_result`, `vector_retrieve`, `doc_embed`)
   - Interactive first-screen no-key challenge (**"Same connections. Same score. Which diagram still writes the order?"**) powered directly by `auditArchitecture()`.
   - Computes locally generated **Web Crypto SHA-256** audit receipts with rules version, business constraints, provenance, full local JSON export (contains node IDs and edge labels — review before sharing), and independent recomputation under current rules.

3. **Proposal Gate & Deterministic Veto (`site-actions.js` & `js/app.js`)**
   - All structural 3-agent (`flowforge_architect` → `canvas_builder` + `reliability_auditor`) edit actions (`add_node`, `connect_nodes`, `disconnect_nodes`, `insert_node_on_edge`, `remove_node`) pass through the deterministic **Proposal Gate** on a candidate graph first. *(Exception: `load_preset` switches directly to a built-in template and is single-step undoable.)*
   - Any candidate that breaks a business path/operation or introduces a new critical flaw (compared by normalized fault fingerprint, not just total count) is **VETOED** with a redline broken-path overlay while keeping the committed canvas untouched.
   - Irreversible resilience patches require explicit **Human-in-the-Loop** confirmation.

4. **Strict Read-Only Cross-Origin Action Bridge (`bridge/action-bridge.html`)**
   - Exposes 3 read-only bridge actions (`get_architecture_state`, `audit_architecture`, `export_mermaid`) with `availability: "bridge"` and `callerOrigins: ["*"]`.
   - Supports auditing public presets OR caller-supplied pre-anonymized topology JSON, including operation-level verification (`edges[].op`, `businessPaths[].requiredOperation`, `requiredEventOp`). Explicitly labels `verificationLevel` (`operation_semantic`, `mixed`, `topology_only`, or `rules_only`) without silent downgrade, and never accesses the visitor's active canvas.

## Public Reliability Test Suite

```bash
node tests/reliability-suite.mjs
node tests/reliability-suite.mjs --json
```

See [tests/README.md](tests/README.md) for all 25 reproducible cases covering service-ingress spoofing, auth-check callback spoofing, disconnected-subgraph path continuity, cache-read vs write enforcement, endpoint role checks, `allowAsync` enforcement, same-score order-write contrast, multi-preset Veto demos, Proposal Gate, receipt round-trip/tampering/version detection, and cross-origin bridge parity.

## Local Preview & Official Conformance

```bash
node ../open-agentic-web-ref/skills/agentify-website/scripts/serve_site.mjs . --host 127.0.0.1 --port 18753
node ../open-agentic-web-ref/conformance/check_site.mjs http://127.0.0.1:18753/ --local-site --scripted-only
node ../open-agentic-web-ref/skills/agentify-website/scripts/check_partner.mjs http://127.0.0.1:18753/flowforge_studio --origin http://localhost:9087
```

## License

FlowForge original application files are licensed under MIT. The bundled Open Agentic Web reference runtime in `runtime/` is licensed under Apache-2.0 (see `runtime/LICENSE.txt`).
