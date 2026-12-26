/**
 * FlowForge 应用主控制器 v3.1
 * 终极加固：
 * - P0-2: Agent 所有写操作统一走候选图 + Proposal Gate（断路或新增严重故障直接 VETO，正式画布零改动）；
 * - 异步版本号 graphVersion 防竞态（加固后立刻 Undo 绝不被旧回执覆写）；
 * - 预览态明确区分已提交图与候选图，禁止对预览态误点 Re-verify / Copy Mermaid；
 * - 所有动态文案全部用 textContent 安全构建 DOM，杜绝 DOM XSS。
 */

import {
  auditArchitecture,
  autoLayoutGraph,
  buildFlawedAsyncProposal,
  buildResiliencePatch,
  computeAuditReceipt,
  evaluateProposal,
  exportMermaid,
} from "./audit-engine.js";
import { ArchitectureCanvas } from "./canvas.js";
import { getSavedLang, I18N, setSavedLang } from "./i18n.js";
import { clonePreset, EDGE_KINDS, NODE_TYPES, PRESETS } from "./presets.js";

function deepCloneGraph(graph) {
  return JSON.parse(JSON.stringify(graph));
}

class FlowForgePage {
  constructor() {
    this.graph = clonePreset("fragile-shop");
    this.graphVersion = 1;
    this.history = [];
    this.lastAudit = auditArchitecture(this.graph);
    this.lastReceipt = null;
    this.receiptCheckStatus = "";
    this.pendingProposal = null;
    this.canvas = null;
    this.selectedNodeId = null;
    this.selectedEdge = null;
    this.lang = getSavedLang();
    this.pipelineState = "idle";
  }

  t(key) {
    return (I18N[this.lang] && I18N[this.lang][key]) || I18N.en[key] || key;
  }

  applyLanguage() {
    if (typeof document === "undefined") return;
    document.documentElement.lang = this.lang === "zh" ? "zh-CN" : "en";
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const key = el.dataset.i18n;
      if (key) el.textContent = this.t(key);
    });
    const langBtn = document.getElementById("btn-lang-toggle");
    if (langBtn) langBtn.textContent = this.t("langToggle");
    this.renderInspector();
  }

  mount() {
    const svg = document.getElementById("arch-canvas");
    if (!svg) return;

    this.canvas = new ArchitectureCanvas(svg, {
      onSelectNode: (nodeId) => {
        this.selectedNodeId = nodeId;
        this.selectedEdge = null;
        this.renderInspector();
      },
      onSelectEdge: (edge) => {
        this.selectedEdge = edge;
        this.selectedNodeId = null;
        if (edge) {
          const fromSel = document.getElementById("edge-from-select");
          const toSel = document.getElementById("edge-to-select");
          if (fromSel) fromSel.value = edge.from;
          if (toSel) toSel.value = edge.to;
        }
        this.renderInspector();
      },
      onConnectDrag: (fromId, toId) => {
        const res = this.connectNodes({ from: fromId, to: toId, kind: "sync", label: "Call" });
        this._setBanner(res.ok ? `Connected ${fromId} -> ${toId}.` : res.reason);
      },
      onGraphMoved: () => {
        this.syncOutputs();
      },
    });

    this._bindControls();
    this.applyLanguage();
    this.refresh();
  }

  _bindControls() {
    document.getElementById("btn-lang-toggle")?.addEventListener("click", () => {
      this.lang = this.lang === "en" ? "zh" : "en";
      setSavedLang(this.lang);
      this.applyLanguage();
    });

    document.getElementById("btn-zoom-in")?.addEventListener("click", () => {
      this.canvas?.setZoom((this.canvas.zoom || 1) + 0.12);
    });
    document.getElementById("btn-zoom-out")?.addEventListener("click", () => {
      this.canvas?.setZoom((this.canvas.zoom || 1) - 0.12);
    });
    document.getElementById("btn-zoom-fit")?.addEventListener("click", () => {
      this.canvas?.setZoom(1);
    });

    const presetSelect = document.getElementById("preset-select");
    if (presetSelect) {
      presetSelect.innerHTML = "";
      for (const p of Object.values(PRESETS)) {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = p.name;
        presetSelect.appendChild(opt);
      }
      presetSelect.value = this.graph.presetId;
      presetSelect.addEventListener("change", () => this.loadPreset(presetSelect.value));
    }

    document.getElementById("btn-auto-layout")?.addEventListener("click", () => {
      this._pushHistory();
      autoLayoutGraph(this.graph);
      this._invalidateReceipt("Auto-layout applied.");
      this.refresh();
    });

    document.getElementById("btn-audit")?.addEventListener("click", async () => {
      await this.runAuditWithReceipt();
    });

    document.getElementById("btn-demo-veto")?.addEventListener("click", () => {
      this.stageFlawedAsyncDemo();
    });

    document.getElementById("btn-patch")?.addEventListener("click", async () => {
      const preview = buildResiliencePatch(this.graph);
      if (preview.verdict === "VETOED") {
        this.pendingProposal = preview;
        this.pipelineState = "vetoed";
        this.refresh();
        this._setBanner(`Auto-fix blocked: ${preview.vetoReasons.join(" ")}`);
        return;
      }
      if (!preview.actionsTaken.length) {
        this._setBanner(
          preview.afterAudit.criticalCount > 0
            ? "No automated patch can resolve current critical flaws; manual fix required."
            : "Architecture already passes all automated resilience checks."
        );
        return;
      }
      const ok = window.confirm(
        `Apply ${preview.actionsTaken.length} verified resilience fix(es)?\n` +
          `Score: ${preview.beforeScore} -> ${preview.afterScore}\n` +
          `Business Paths Preserved: ${preview.afterAudit.businessPaths.passed}/${preview.afterAudit.businessPaths.total}\n\n` +
          `- ${preview.actionsTaken.join("\n- ")}`
      );
      if (ok) {
        await this.applyResiliencePatch();
      }
    });

    document.getElementById("btn-undo")?.addEventListener("click", () => {
      const res = this.undo();
      if (!res.ok) this._setBanner(res.reason);
    });

    document.getElementById("btn-reverify-receipt")?.addEventListener("click", async () => {
      if (this.pendingProposal) {
        this._setBanner("Dismiss proposal preview before re-verifying the committed canvas digest.");
        return;
      }
      await this.reverifyReceipt();
    });

    document.getElementById("btn-clear-proposal")?.addEventListener("click", () => {
      this.pendingProposal = null;
      this.pipelineState = "idle";
      this.refresh();
      this._setBanner("");
    });

    document.getElementById("btn-export-svg")?.addEventListener("click", () => {
      if (!this.canvas) return;
      const svgMarkup = this.canvas.exportSvgMarkup();
      const blob = new Blob([svgMarkup], { type: "image/svg+xml;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${this.graph.presetId || "flowforge"}-architecture.svg`;
      a.click();
      URL.revokeObjectURL(url);
    });

    document.getElementById("btn-copy-mermaid")?.addEventListener("click", async () => {
      if (this.pendingProposal) {
        this._setBanner("Dismiss proposal preview to export the committed canvas Mermaid.");
        return;
      }
      const code = exportMermaid(this.graph);
      try {
        await navigator.clipboard.writeText(code);
        this._setBanner("Mermaid code copied.");
      } catch {
        this._setBanner("Mermaid code ready below.");
      }
    });

    document.getElementById("quick-add-form")?.addEventListener("submit", (evt) => {
      evt.preventDefault();
      const idInput = document.getElementById("new-node-id");
      const labelInput = document.getElementById("new-node-label");
      const typeSelect = document.getElementById("new-node-type");
      const repInput = document.getElementById("new-node-replicas");
      const res = this.addNode({
        id: idInput.value.trim(),
        label: labelInput.value.trim(),
        type: typeSelect.value,
        replicas: Number(repInput.value) || 1,
      });
      if (!res.ok) {
        this._setBanner(res.reason);
      } else {
        idInput.value = "";
        labelInput.value = "";
        this._setBanner(`Added node "${res.node.label}".`);
      }
    });

    document.getElementById("quick-edge-form")?.addEventListener("submit", (evt) => {
      evt.preventDefault();
      const fromSel = document.getElementById("edge-from-select");
      const toSel = document.getElementById("edge-to-select");
      const kindSel = document.getElementById("edge-kind-select");
      const opSel = document.getElementById("edge-op-select");
      const lblInput = document.getElementById("edge-label-input");
      const res = this.connectNodes({
        from: fromSel.value,
        to: toSel.value,
        kind: kindSel.value,
        op: opSel?.value || "",
        label: lblInput.value.trim(),
      });
      this._setBanner(res.ok ? `Connected ${fromSel.value} -> ${toSel.value}.` : res.reason);
      if (res.ok) lblInput.value = "";
    });

    document.getElementById("btn-disconnect-edge")?.addEventListener("click", () => {
      const fromSel = document.getElementById("edge-from-select");
      const toSel = document.getElementById("edge-to-select");
      const res = this.disconnectNodes({ from: fromSel.value, to: toSel.value });
      this._setBanner(res.ok ? `Disconnected ${fromSel.value} -> ${toSel.value}.` : res.reason);
    });

    document.getElementById("btn-delete-selected")?.addEventListener("click", () => {
      if (!this.selectedNodeId) return;
      const res = this.removeNode({ id: this.selectedNodeId });
      this._setBanner(res.ok ? `Removed "${res.removed.label}".` : res.reason);
    });

    document.getElementById("btn-insert-on-edge")?.addEventListener("click", () => {
      if (!this.selectedEdge) return;
      const label = window.prompt(
        `Insert a new node between "${this.selectedEdge.from}" and "${this.selectedEdge.to}":`,
        "Rate Limiter"
      );
      if (!label || !label.trim()) return;
      const id = label.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "mid_node";
      const res = this.insertNodeOnEdge({
        from: this.selectedEdge.from,
        to: this.selectedEdge.to,
        id,
        label: label.trim(),
        type: "service",
        replicas: 2,
      });
      this._setBanner(res.ok ? `Inserted "${res.node.label}".` : res.reason);
    });
  }

  _pushHistory() {
    this.history.push(JSON.stringify(this.graph));
    if (this.history.length > 25) this.history.shift();
    this.graphVersion += 1;
  }

  _invalidateReceipt(statusText = "") {
    this.lastReceipt = null;
    this.receiptCheckStatus = "";
    this._setBanner(statusText);
  }

  undo() {
    if (!this.history.length) return { ok: false, reason: "Nothing to undo." };
    this.graph = JSON.parse(this.history.pop());
    this.graphVersion += 1;
    this.pendingProposal = null;
    this.pipelineState = "idle";
    this.selectedNodeId = null;
    this.selectedEdge = null;
    this._invalidateReceipt("Undid last change; previous receipt cleared.");
    if (typeof document !== "undefined") {
      const presetSelect = document.getElementById("preset-select");
      if (presetSelect && PRESETS[this.graph.presetId]) presetSelect.value = this.graph.presetId;
    }
    this.refresh();
    return { ok: true, state: this.readState() };
  }

  _setBanner(text) {
    if (typeof document === "undefined") return;
    const el = document.getElementById("canvas-status-line");
    if (!el) return;
    if (!text) {
      el.hidden = true;
      el.textContent = "";
    } else {
      el.hidden = false;
      el.textContent = text;
    }
  }

  readState() {
    this.lastAudit = auditArchitecture(this.graph);
    return {
      title: this.graph.title,
      presetId: this.graph.presetId,
      graphVersion: this.graphVersion,
      nodeTypes: Object.keys(NODE_TYPES),
      edgeKinds: Object.keys(EDGE_KINDS),
      nodes: this.graph.nodes.map((n) => ({ ...n })),
      edges: this.graph.edges.map((e) => ({ ...e })),
      businessPaths: this.graph.businessPaths,
      audit: this.lastAudit,
      receipt: this.lastReceipt,
      pendingProposal: this.pendingProposal
        ? {
            verdict: this.pendingProposal.verdict,
            summary: this.pendingProposal.summary,
            beforeScore: this.pendingProposal.beforeScore,
            afterScore: this.pendingProposal.afterScore,
            vetoReasons: this.pendingProposal.vetoReasons,
          }
        : null,
    };
  }

  listPresets() {
    return Object.values(PRESETS).map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      nodeCount: p.nodes.length,
      edgeCount: p.edges.length,
    }));
  }

  loadPreset(presetId) {
    if (!PRESETS[presetId]) return { ok: false, reason: `Unknown preset "${presetId}".` };
    this._pushHistory();
    this.graph = clonePreset(presetId);
    this.pendingProposal = null;
    this.pipelineState = "idle";
    this.selectedNodeId = null;
    this.selectedEdge = null;
    this._invalidateReceipt(`Loaded ${this.graph.title}.`);
    if (typeof document !== "undefined") {
      const select = document.getElementById("preset-select");
      if (select) select.value = presetId;
    }
    this.refresh();
    return { ok: true, state: this.readState() };
  }

  // --- 纯函数图变更核心（供手动编辑与 Agent 候选图共用） ---
  _mutateAddNode(targetGraph, { id, label, type, replicas = 1 }) {
    const cleanId = String(id || "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "_");
    if (!cleanId) return { ok: false, reason: "Node id is required." };
    if (!label || !String(label).trim()) return { ok: false, reason: "Node label is required." };
    if (!NODE_TYPES[type]) return { ok: false, reason: `Invalid node type "${type}".` };
    if (targetGraph.nodes.some((n) => n.id === cleanId)) return { ok: false, reason: `Node "${cleanId}" already exists.` };
    const node = {
      id: cleanId,
      label: String(label).trim(),
      type,
      replicas: Math.max(1, Math.min(16, Number(replicas) || 1)),
      x: 420,
      y: 220,
    };
    targetGraph.nodes.push(node);
    autoLayoutGraph(targetGraph);
    return { ok: true, node };
  }

  _mutateConnectNodes(targetGraph, { from, to, kind = "sync", op = "", label = "" }) {
    if (from === to) return { ok: false, reason: "Cannot connect a node to itself." };
    if (!targetGraph.nodes.some((n) => n.id === from)) return { ok: false, reason: `Source node "${from}" not found.` };
    if (!targetGraph.nodes.some((n) => n.id === to)) return { ok: false, reason: `Target node "${to}" not found.` };
    if (targetGraph.edges.some((e) => e.from === from && e.to === to)) {
      return { ok: false, reason: `Edge "${from} -> ${to}" already exists.` };
    }
    const edge = {
      id: `e_${Date.now().toString(36)}_${targetGraph.edges.length}`,
      from,
      to,
      kind: EDGE_KINDS[kind] ? kind : "sync",
      ...(op ? { op: String(op).trim() } : {}),
      label: String(label || "").trim(),
    };
    targetGraph.edges.push(edge);
    return { ok: true, edge };
  }

  _mutateDisconnectNodes(targetGraph, { from, to }) {
    const idx = targetGraph.edges.findIndex((e) => e.from === from && e.to === to);
    if (idx < 0) return { ok: false, reason: `Edge "${from} -> ${to}" not found.` };
    const [removed] = targetGraph.edges.splice(idx, 1);
    return { ok: true, removed };
  }

  _mutateInsertNodeOnEdge(targetGraph, { from, to, id, label, type, replicas = 2 }) {
    const edgeIdx = targetGraph.edges.findIndex((e) => e.from === from && e.to === to);
    if (edgeIdx < 0) return { ok: false, reason: `Existing edge "${from} -> ${to}" not found.` };
    const cleanId = String(id || "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "_");
    if (!cleanId || !label || !NODE_TYPES[type]) return { ok: false, reason: "Valid id, label, and node type are required." };
    if (targetGraph.nodes.some((n) => n.id === cleanId)) return { ok: false, reason: `Node "${cleanId}" already exists.` };

    const orig = targetGraph.edges[edgeIdx];
    targetGraph.edges.splice(edgeIdx, 1);
    const node = {
      id: cleanId,
      label: String(label).trim(),
      type,
      replicas: Math.max(1, Math.min(16, Number(replicas) || 2)),
      x: 420,
      y: 220,
    };
    targetGraph.nodes.push(node);
    targetGraph.edges.push(
      { id: `e_ins_a_${cleanId}`, from, to: cleanId, kind: orig.kind || "sync", op: orig.op, label: orig.label || "Request" },
      { id: `e_ins_b_${cleanId}`, from: cleanId, to, kind: orig.kind || "sync", op: orig.op, label: orig.label || "Forward" }
    );
    autoLayoutGraph(targetGraph);
    return { ok: true, node, replacedEdge: orig };
  }

  _mutateRemoveNode(targetGraph, { id }) {
    const idx = targetGraph.nodes.findIndex((n) => n.id === id);
    if (idx < 0) return { ok: false, reason: `Node "${id}" not found.` };
    const [removed] = targetGraph.nodes.splice(idx, 1);
    targetGraph.edges = targetGraph.edges.filter((e) => e.from !== id && e.to !== id);
    return { ok: true, removed };
  }

  // --- 手动 UI 即时编辑（方便用户自由构造反例，实时显示断路告警） ---
  addNode(args) {
    const candidate = deepCloneGraph(this.graph);
    const res = this._mutateAddNode(candidate, args);
    if (!res.ok) return res;
    this._pushHistory();
    this.graph = candidate;
    this.pendingProposal = null;
    this.pipelineState = "idle";
    this._invalidateReceipt();
    this.refresh();
    return { ok: true, node: res.node, audit: this.lastAudit };
  }

  connectNodes(args) {
    const candidate = deepCloneGraph(this.graph);
    const res = this._mutateConnectNodes(candidate, args);
    if (!res.ok) return res;
    this._pushHistory();
    this.graph = candidate;
    this.pendingProposal = null;
    this.pipelineState = "idle";
    this._invalidateReceipt();
    this.refresh();
    return { ok: true, edge: res.edge, audit: this.lastAudit };
  }

  disconnectNodes(args) {
    const candidate = deepCloneGraph(this.graph);
    const res = this._mutateDisconnectNodes(candidate, args);
    if (!res.ok) return res;
    this._pushHistory();
    this.graph = candidate;
    this.selectedEdge = null;
    this.pendingProposal = null;
    this.pipelineState = "idle";
    this._invalidateReceipt();
    this.refresh();
    return { ok: true, removed: res.removed, audit: this.lastAudit };
  }

  insertNodeOnEdge(args) {
    const candidate = deepCloneGraph(this.graph);
    const res = this._mutateInsertNodeOnEdge(candidate, args);
    if (!res.ok) return res;
    this._pushHistory();
    this.graph = candidate;
    this.selectedEdge = null;
    this.pendingProposal = null;
    this.pipelineState = "idle";
    this._invalidateReceipt(`Inserted "${res.node.label}".`);
    this.refresh();
    return { ok: true, node: res.node, replacedEdge: res.replacedEdge, audit: this.lastAudit };
  }

  removeNode(args) {
    const candidate = deepCloneGraph(this.graph);
    const res = this._mutateRemoveNode(candidate, args);
    if (!res.ok) return res;
    this._pushHistory();
    this.graph = candidate;
    if (this.selectedNodeId === args.id) this.selectedNodeId = null;
    this.pendingProposal = null;
    this.pipelineState = "idle";
    this._invalidateReceipt();
    this.refresh();
    return { ok: true, removed: res.removed, audit: this.lastAudit };
  }

  // --- P0-2 修复：Agent 写操作统一走 Proposal Gate（断路或新增严重故障直接 VETO，正式画布零改动） ---
  _applyGuardedAgentEdit(mutator, summary) {
    const candidate = deepCloneGraph(this.graph);
    const res = mutator(candidate);
    if (!res.ok) return res;

    const proposal = evaluateProposal(this.graph, candidate, summary);
    const blocksEdit = proposal.brokenPaths.length > 0 || proposal.newCriticals.length > 0;
    if (blocksEdit) {
      this.pendingProposal = { ...proposal, verdict: "VETOED" };
      this.pipelineState = "vetoed";
      this.refresh();
      this._setBanner(`VETOED: ${proposal.vetoReasons.join(" ")}`);
      return {
        ok: false,
        verdict: "VETOED",
        reason: `Agent edit vetoed by deterministic verifier: ${proposal.vetoReasons.join(" ")}`,
        vetoReasons: proposal.vetoReasons,
        brokenPaths: proposal.brokenPaths.map((bp) => bp.id),
      };
    }

    const isDraftScoreDrop = proposal.afterScore < proposal.beforeScore;
    this._pushHistory();
    this.graph = candidate;
    this.pendingProposal = null;
    this.pipelineState = "approved";
    this._invalidateReceipt(summary);
    this.refresh();
    return {
      ...res,
      ok: true,
      verdict: isDraftScoreDrop ? "DRAFT_ACCEPTED" : "APPROVED",
      scoreDelta: proposal.afterScore - proposal.beforeScore,
      audit: this.lastAudit,
    };
  }

  agentAddNode(args) {
    return this._applyGuardedAgentEdit(
      (g) => this._mutateAddNode(g, args),
      `Agent proposal: add node "${args?.id}"`
    );
  }

  agentConnectNodes(args) {
    return this._applyGuardedAgentEdit(
      (g) => this._mutateConnectNodes(g, args),
      `Agent proposal: connect ${args?.from} -> ${args?.to}`
    );
  }

  agentDisconnectNodes(args) {
    return this._applyGuardedAgentEdit(
      (g) => this._mutateDisconnectNodes(g, args),
      `Agent proposal: disconnect ${args?.from} -> ${args?.to}`
    );
  }

  agentInsertNodeOnEdge(args) {
    return this._applyGuardedAgentEdit(
      (g) => this._mutateInsertNodeOnEdge(g, args),
      `Agent proposal: insert "${args?.id}" on ${args?.from} -> ${args?.to}`
    );
  }

  agentRemoveNode(args) {
    return this._applyGuardedAgentEdit(
      (g) => this._mutateRemoveNode(g, args),
      `Agent proposal: remove node "${args?.id}"`
    );
  }

  stageFlawedAsyncDemo() {
    const proposal = buildFlawedAsyncProposal(this.graph);
    if (!proposal.applicable) {
      this._setBanner(proposal.reason);
      return { ok: false, applicable: false, reason: proposal.reason };
    }
    this.pendingProposal = proposal;
    this.pipelineState = proposal.verdict === "VETOED" ? "vetoed" : "idle";
    this.refresh();
    if (proposal.verdict === "VETOED") {
      this._setBanner(`VETOED: ${proposal.vetoReasons.join(" ")}`);
    } else {
      this._setBanner("Test draft did not break any configured business path on this topology.");
    }
    return {
      ok: true,
      verdict: proposal.verdict,
      summary: proposal.summary,
      beforeScore: proposal.beforeScore,
      afterScore: proposal.afterScore,
      vetoReasons: proposal.vetoReasons,
    };
  }

  async runAuditWithReceipt() {
    const versionAtStart = this.graphVersion;
    const audit = auditArchitecture(this.graph);
    const receipt = await computeAuditReceipt(this.graph, audit);
    if (versionAtStart !== this.graphVersion) {
      return { ok: false, reason: "Canvas changed while computing digest; discarded stale receipt." };
    }
    this.lastAudit = audit;
    this.lastReceipt = receipt;
    this.receiptCheckStatus = "Generated locally";
    this.refresh();
    return { ok: true, audit, receipt };
  }

  async reverifyReceipt() {
    if (!this.lastReceipt) return { ok: false, reason: "No receipt to verify." };
    const versionAtStart = this.graphVersion;
    const freshAudit = auditArchitecture(this.graph);
    const recomputed = await computeAuditReceipt(this.graph, freshAudit);
    if (versionAtStart !== this.graphVersion) {
      return { ok: false, reason: "Canvas changed during re-verification." };
    }
    const matches = recomputed.sha256 === this.lastReceipt.sha256;
    this.receiptCheckStatus = matches ? "Re-check MATCHED" : "MISMATCH (canvas changed)";
    this.refresh();
    return { ok: true, matches, expected: this.lastReceipt.sha256, actual: recomputed.sha256 };
  }

  async applyResiliencePatch() {
    const plan = buildResiliencePatch(this.graph);
    if (plan.verdict === "VETOED") {
      this.pendingProposal = plan;
      this.pipelineState = "vetoed";
      this.refresh();
      return { ok: false, verdict: "VETOED", reason: plan.vetoReasons.join(" "), vetoReasons: plan.vetoReasons };
    }
    if (!plan.actionsTaken.length) {
      if (plan.afterAudit.criticalCount > 0) {
        return {
          ok: false,
          changed: false,
          verdict: "VETOED",
          reason: "No automated patch can resolve current critical flaws; manual fix required.",
          audit: plan.afterAudit,
        };
      }
      return { ok: true, changed: false, verdict: "APPROVED", message: "No fixes needed.", audit: plan.afterAudit };
    }

    this._pushHistory();
    const versionAfterCommit = this.graphVersion;
    this.graph = plan.patchedGraph;
    this.pendingProposal = null;
    this.pipelineState = "approved";
    this.lastAudit = plan.afterAudit;
    this.lastReceipt = null;
    this.refresh();

    const receipt = await computeAuditReceipt(this.graph, plan.afterAudit);
    // 防止在 await 期间用户点 Undo 导致异步旧回执写回
    if (versionAfterCommit !== this.graphVersion) {
      return { ok: true, changed: true, verdict: "APPROVED", staleReceiptDiscarded: true };
    }
    this.lastReceipt = receipt;
    this.receiptCheckStatus = "Generated locally";
    this.refresh();
    this._setBanner(
      `Applied ${plan.actionsTaken.length} fix(es): ${plan.beforeScore} -> ${plan.afterScore} (paths ${plan.afterAudit.businessPaths.passed}/${plan.afterAudit.businessPaths.total}).`
    );
    return {
      ok: true,
      changed: true,
      verdict: "APPROVED",
      beforeScore: plan.beforeScore,
      afterScore: plan.afterScore,
      actionsTaken: plan.actionsTaken,
      businessPathsPreserved: `${plan.afterAudit.businessPaths.passed}/${plan.afterAudit.businessPaths.total}`,
      receipt,
    };
  }

  getMermaid() {
    return { ok: true, mermaid: exportMermaid(this.graph) };
  }

  refresh() {
    this.lastAudit = auditArchitecture(this.graph);
    if (this.canvas) {
      const displayGraph = this.pendingProposal ? this.pendingProposal.candidateGraph : this.graph;
      const displayAudit = this.pendingProposal ? this.pendingProposal.afterAudit : this.lastAudit;
      const broken = this.pendingProposal ? this.pendingProposal.brokenPaths : this.lastAudit.businessPaths.broken;
      const stamp = this.pendingProposal?.verdict === "VETOED" ? "VETOED" : null;
      this.canvas.setState(displayGraph, displayAudit, broken, stamp);
    }
    if (typeof document === "undefined") return;
    this._syncNodeDropdowns();
    this.syncOutputs();
    this.renderInspector();
  }

  _syncNodeDropdowns() {
    const fromSel = document.getElementById("edge-from-select");
    const toSel = document.getElementById("edge-to-select");
    if (!fromSel || !toSel) return;
    const prevFrom = fromSel.value;
    const prevTo = toSel.value;
    fromSel.textContent = "";
    toSel.textContent = "";
    for (const n of this.graph.nodes) {
      const o1 = document.createElement("option");
      o1.value = n.id;
      o1.textContent = n.id;
      fromSel.appendChild(o1);
      const o2 = document.createElement("option");
      o2.value = n.id;
      o2.textContent = n.id;
      toSel.appendChild(o2);
    }
    if (this.graph.nodes.some((n) => n.id === prevFrom)) fromSel.value = prevFrom;
    if (this.graph.nodes.some((n) => n.id === prevTo)) toSel.value = prevTo;
    else if (this.graph.nodes[1]) toSel.value = this.graph.nodes[1].id;
  }

  syncOutputs() {
    const activeAudit = this.pendingProposal ? this.pendingProposal.afterAudit : this.lastAudit;
    const scoreEl = document.getElementById("health-score-value");
    const gradeEl = document.getElementById("health-grade-badge");
    const statsEl = document.getElementById("graph-stats-line");
    const bpListEl = document.getElementById("business-paths-list");
    const findingsEl = document.getElementById("audit-findings-list");
    const proposalBox = document.getElementById("proposal-veto-box");
    const proposalText = document.getElementById("proposal-veto-text");
    const receiptWrap = document.getElementById("receipt-wrap");
    const receiptEl = document.getElementById("receipt-banner");
    const mermaidEl = document.getElementById("mermaid-output");
    const pipeStrip = document.getElementById("pipeline-strip");

    if (pipeStrip) pipeStrip.dataset.state = this.pipelineState;

    if (scoreEl) {
      const prev = Number(scoreEl.dataset.score ?? activeAudit.score);
      const target = activeAudit.score;
      scoreEl.dataset.score = String(target);
      if (prev !== target && typeof requestAnimationFrame === "function") {
        const start = performance.now();
        const dur = 360;
        const step = (now) => {
          const t = Math.min(1, (now - start) / dur);
          const eased = 1 - Math.pow(1 - t, 3);
          scoreEl.textContent = String(Math.round(prev + (target - prev) * eased));
          if (t < 1) requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      } else {
        scoreEl.textContent = String(target);
      }
    }

    if (gradeEl) {
      const prevGrade = gradeEl.dataset.grade;
      gradeEl.textContent = `GRADE ${activeAudit.grade}`;
      gradeEl.dataset.grade = activeAudit.grade;
      if (prevGrade && prevGrade !== activeAudit.grade) {
        gradeEl.classList.remove("bump");
        void gradeEl.offsetWidth;
        gradeEl.classList.add("bump");
      }
    }

    if (statsEl) {
      const prefix = this.pendingProposal ? "[PREVIEW] " : "";
      statsEl.textContent =
        `${prefix}${activeAudit.nodeCount} NODES · ${activeAudit.edgeCount} EDGES · ` +
        `${activeAudit.criticalCount} CRITICAL · ${activeAudit.warningCount} WARN · ` +
        `PATHS ${activeAudit.businessPaths.passed}/${activeAudit.businessPaths.total}`;
    }

    // 全部使用安全 textContent 构建 DOM（杜绝 DOM XSS）
    if (proposalBox && proposalText) {
      proposalText.textContent = "";
      if (this.pendingProposal) {
        proposalBox.hidden = false;
        proposalBox.dataset.verdict = this.pendingProposal.verdict;
        const strong = document.createElement("strong");
        strong.textContent = this.pendingProposal.verdict;
        proposalText.appendChild(strong);
        proposalText.appendChild(document.createTextNode(` · ${this.pendingProposal.summary}`));
        proposalText.appendChild(document.createElement("br"));
        const detail = this.pendingProposal.vetoReasons.length
          ? `Blocked: ${this.pendingProposal.vetoReasons.join(" | ")}`
          : `Score ${this.pendingProposal.beforeScore} -> ${this.pendingProposal.afterScore}`;
        proposalText.appendChild(document.createTextNode(detail));
      } else {
        proposalBox.hidden = true;
      }
    }

    if (bpListEl) {
      bpListEl.textContent = "";
      for (const bp of activeAudit.businessPaths.results) {
        const li = document.createElement("li");
        li.className = `bp-item ${bp.survived ? "bp-ok" : "bp-broken"}`;
        const st = document.createElement("strong");
        st.textContent = bp.survived ? "PASS" : "BROKEN";
        li.appendChild(st);
        li.appendChild(document.createTextNode(` · ${bp.name}`));
        li.appendChild(document.createElement("br"));
        const sp = document.createElement("span");
        sp.textContent = bp.reason;
        li.appendChild(sp);
        bpListEl.appendChild(li);
      }
    }

    if (findingsEl) {
      findingsEl.textContent = "";
      if (!activeAudit.findings.length) {
        const li = document.createElement("li");
        li.className = "finding-item finding-pass";
        li.textContent = "All deterministic path, operation, and reliability checks passed.";
        findingsEl.appendChild(li);
      } else {
        for (const f of activeAudit.findings) {
          const li = document.createElement("li");
          li.className = `finding-item finding-${f.severity}`;

          const head = document.createElement("div");
          head.className = "finding-head";
          const pill = document.createElement("span");
          pill.className = `sev-pill sev-${f.severity}`;
          pill.textContent = `${f.ruleId} · ${f.severity.toUpperCase()}`;
          const title = document.createElement("strong");
          title.textContent = f.title;
          head.appendChild(pill);
          head.appendChild(title);

          const pDetail = document.createElement("p");
          pDetail.className = "finding-detail";
          pDetail.textContent = f.detail;

          const pFix = document.createElement("p");
          pFix.className = "finding-fix";
          pFix.textContent = `Fix: ${f.remediation}`;

          li.appendChild(head);
          li.appendChild(pDetail);
          li.appendChild(pFix);

          li.addEventListener("click", () => {
            if (f.affectedNodes?.[0] && this.canvas) this.canvas.selectNode(f.affectedNodes[0]);
          });
          findingsEl.appendChild(li);
        }
      }
    }

    if (receiptWrap && receiptEl) {
      if (this.lastReceipt && !this.pendingProposal) {
        receiptWrap.hidden = false;
        receiptEl.textContent = `SHA-256: ${this.lastReceipt.shortHash}… · SCORE ${this.lastReceipt.score}/100 · ${this.receiptCheckStatus || "Generated locally"}`;
      } else {
        receiptWrap.hidden = true;
        receiptEl.textContent = "";
      }
    }

    if (mermaidEl) {
      // 始终与已提交画布一致，避免复制/导出与文本框错位
      mermaidEl.value = exportMermaid(this.graph);
    }
  }

  renderInspector() {
    if (typeof document === "undefined") return;
    const row = document.getElementById("inspector-row");
    const box = document.getElementById("node-inspector");
    const btnInsert = document.getElementById("btn-insert-on-edge");
    const btnDelete = document.getElementById("btn-delete-selected");
    if (!row || !box) return;

    box.textContent = "";
    if (this.selectedEdge) {
      row.hidden = false;
      if (btnInsert) btnInsert.hidden = false;
      if (btnDelete) btnDelete.hidden = true;
      const st = document.createElement("strong");
      st.textContent = "EDGE ";
      const code = document.createElement("code");
      code.textContent = `${this.selectedEdge.from} -> ${this.selectedEdge.to}`;
      box.appendChild(st);
      box.appendChild(code);
      box.appendChild(
        document.createTextNode(
          ` (${this.selectedEdge.kind || "sync"}${this.selectedEdge.op ? ` · op=${this.selectedEdge.op}` : ""}${this.selectedEdge.label ? ` · "${this.selectedEdge.label}"` : ""})`
        )
      );
      return;
    }

    if (this.selectedNodeId) {
      const n = this.graph.nodes.find((x) => x.id === this.selectedNodeId);
      if (n) {
        row.hidden = false;
        if (btnInsert) btnInsert.hidden = true;
        if (btnDelete) btnDelete.hidden = false;
        const incoming = this.graph.edges.filter((e) => e.to === n.id).map((e) => `${e.from} (${e.kind || "sync"})`);
        const outgoing = this.graph.edges.filter((e) => e.from === n.id).map((e) => `${e.to} (${e.kind || "sync"})`);
        const st = document.createElement("strong");
        st.textContent = n.label;
        const code = document.createElement("code");
        code.textContent = n.id;
        box.appendChild(st);
        box.appendChild(document.createTextNode(" ("));
        box.appendChild(code);
        box.appendChild(
          document.createTextNode(
            ` · ${n.type} · x${n.replicas ?? 1}) · IN: ${incoming.length ? incoming.join(", ") : "—"} · OUT: ${outgoing.length ? outgoing.join(", ") : "—"}`
          )
        );
        return;
      }
    }
    row.hidden = true;
  }
}

export const App = {
  page: new FlowForgePage(),
};

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => App.page.mount());
  } else {
    App.page.mount();
  }
}
