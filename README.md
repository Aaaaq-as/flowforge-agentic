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

2. **Path-Aware & Operation-Aware Deterministic Auditor (`js/audit-engine.js`, `flowforge-rules/3.0`)**
   - Pure client-side graph algorithms (0 LLM hallucination):
     - `ARCH-001`: Direct Client-to-Database Exposure
     - `ARCH-002`: Unprotected Client Ingress Path (requires wired Gateway → sync `auth_check` → Auth/IAM; unwired draft nodes never inflate scores)
     - `ARCH-003`: Synchronous Circular Dependency (DFS on sync edges only)
     - `ARCH-004`: Single Point of Failure (`replicas < 2` on high fan-in nodes)
     - `ARCH-005`: Per-Edge Uncached Read Path to shared databases
     - `ARCH-006`: Disconnected / Draft Nodes (preserved on auto-fix)
     - `PATH-001`: Business Path & Operation Invariants (verifies both reachability and actor/operation semantics, e.g. `order_write`, `inventory_result`, `vector_retrieve`, `doc_embed`)
   - Computes locally generated **Web Crypto SHA-256** audit digests with one-click re-verification.

3. **Proposal Gate & Deterministic Veto (`site-actions.js` & `js/app.js`)**
   - All 3-agent (`flowforge_architect` → `canvas_builder` + `reliability_auditor`) write actions pass through the deterministic **Proposal Gate** on a candidate graph first.
   - Any candidate that breaks a business path/operation or introduces a new critical flaw (compared by normalized fault fingerprint, not just total count) is **VETOED** with a redline broken-path overlay while keeping the committed canvas untouched.
   - Irreversible resilience patches require explicit **Human-in-the-Loop** confirmation.

4. **Strict Read-Only Cross-Origin Action Bridge (`bridge/action-bridge.html`)**
   - Exposes 3 read-only bridge actions (`get_architecture_state`, `audit_architecture`, `export_mermaid`) with `availability: "bridge"` and `callerOrigins: ["*"]`.
   - Supports auditing public presets OR caller-supplied pre-anonymized topology JSON (strictly validated against undeclared ghost nodes and half-graphs, returning minimal findings + SHA-256 digest without accessing the visitor's active canvas).

## Local Preview & Official Conformance

```bash
node ../open-agentic-web-ref/skills/agentify-website/scripts/serve_site.mjs . --host 127.0.0.1 --port 18753
node ../open-agentic-web-ref/conformance/check_site.mjs http://127.0.0.1:18753/ --local-site --scripted-only
node ../open-agentic-web-ref/skills/agentify-website/scripts/check_partner.mjs http://127.0.0.1:18753/flowforge_studio --origin http://localhost:9087
```

## License

FlowForge original application files are licensed under MIT. The bundled Open Agentic Web reference runtime in `runtime/` is licensed under Apache-2.0 (see `runtime/LICENSE.txt`).
