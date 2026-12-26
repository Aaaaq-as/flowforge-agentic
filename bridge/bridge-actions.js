/**
 * FlowForge Cross-Origin Action Bridge v3.0
 * - 全部 3 个只读动作显式声明 availability: "bridge" + callerOrigins: ["*"]，确保官方 ActionBridgeClient 真实暴露。
 * - 严格区分模板模式与匿名图模式，拒绝半份图、空节点集、重复 ID 及未声明端点（防幽灵节点刷分）。
 * - 匿名图审计最小化返回，不回显调用方自由文本标签或路径名。
 */

import { auditArchitecture, computeAuditReceipt, exportMermaid } from "../js/audit-engine.js";
import { clonePreset, EDGE_KINDS, NODE_TYPES, PRESETS } from "../js/presets.js";

const VALID_KINDS = new Set(Object.keys(EDGE_KINDS));

function normalizeId(raw) {
  return String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 40);
}

function validateAndBuildAnonymousGraph(args) {
  const hasGraphFields =
    args && (args.nodes !== undefined || args.edges !== undefined || args.businessPaths !== undefined);

  if (!hasGraphFields) {
    const presetId = args?.presetId && PRESETS[args.presetId] ? args.presetId : "fragile-shop";
    return { ok: true, mode: "preset", source: `preset:${presetId}`, graph: clonePreset(presetId) };
  }

  if (args.presetId !== undefined) {
    return {
      ok: false,
      field: "presetId",
      reason: "Do not mix presetId with custom graph fields (nodes/edges/businessPaths).",
    };
  }

  if (!Array.isArray(args.nodes) || args.nodes.length === 0) {
    return { ok: false, field: "nodes", reason: "Anonymous topology requires a non-empty nodes array." };
  }
  if (!Array.isArray(args.edges)) {
    return { ok: false, field: "edges", reason: "Anonymous topology requires an explicit edges array." };
  }
  if (args.nodes.length > 40) {
    return { ok: false, field: "nodes", reason: "Maximum 40 nodes allowed per bridge audit." };
  }
  if (args.edges.length > 80) {
    return { ok: false, field: "edges", reason: "Maximum 80 edges allowed per bridge audit." };
  }

  const seenIds = new Set();
  const safeNodes = [];
  for (let i = 0; i < args.nodes.length; i++) {
    const raw = args.nodes[i];
    const id = normalizeId(raw?.id);
    if (!id) {
      return { ok: false, field: `nodes[${i}].id`, reason: `Node at index ${i} has an invalid or empty id.` };
    }
    if (seenIds.has(id)) {
      return { ok: false, field: `nodes[${i}].id`, reason: `Duplicate normalized node id "${id}".` };
    }
    if (!NODE_TYPES[raw?.type]) {
      return {
        ok: false,
        field: `nodes[${i}].type`,
        reason: `Unknown node type "${raw?.type}" for node "${id}".`,
      };
    }
    seenIds.add(id);
    // 匿名化最小化处理：不回显外部自由文本 label
    safeNodes.push({
      id,
      label: id,
      type: raw.type,
      replicas: Math.max(1, Math.min(16, Number(raw.replicas) || 1)),
    });
  }

  const safeEdges = [];
  for (let i = 0; i < args.edges.length; i++) {
    const raw = args.edges[i];
    const from = normalizeId(raw?.from);
    const to = normalizeId(raw?.to);
    if (!seenIds.has(from)) {
      return { ok: false, field: `edges[${i}].from`, reason: `Undeclared source node "${raw?.from}" in edges[${i}].` };
    }
    if (!seenIds.has(to)) {
      return { ok: false, field: `edges[${i}].to`, reason: `Undeclared target node "${raw?.to}" in edges[${i}].` };
    }
    if (from === to) {
      return { ok: false, field: `edges[${i}]`, reason: `Self-loop edge "${from} -> ${to}" is not allowed.` };
    }
    const kind = raw?.kind || "sync";
    if (!VALID_KINDS.has(kind)) {
      return { ok: false, field: `edges[${i}].kind`, reason: `Unknown edge kind "${kind}".` };
    }
    safeEdges.push({ id: `be_${i}`, from, to, kind, label: "" });
  }

  const safePaths = [];
  if (args.businessPaths !== undefined) {
    if (!Array.isArray(args.businessPaths) || args.businessPaths.length > 10) {
      return { ok: false, field: "businessPaths", reason: "businessPaths must be an array of at most 10 items." };
    }
    for (let i = 0; i < args.businessPaths.length; i++) {
      const bp = args.businessPaths[i];
      const from = normalizeId(bp?.from);
      const to = normalizeId(bp?.to);
      const via = bp?.via ? normalizeId(bp.via) : undefined;
      if (!seenIds.has(from) || !seenIds.has(to) || (via && !seenIds.has(via))) {
        return {
          ok: false,
          field: `businessPaths[${i}]`,
          reason: `businessPaths[${i}] references an undeclared node id.`,
        };
      }
      safePaths.push({
        id: `bp_${i + 1}`,
        name: `bp_${i + 1}`,
        from,
        via,
        to,
        allowAsync: Boolean(bp.allowAsync),
      });
    }
  }

  return {
    ok: true,
    mode: "anonymous",
    source: "anonymous_caller_graph",
    graph: {
      presetId: "anonymous",
      title: "anonymous_topology",
      nodes: safeNodes,
      edges: safeEdges,
      businessPaths: safePaths,
    },
  };
}

export function registerActions(actions) {
  actions.register({
    name: "get_architecture_state",
    description:
      "Read one of FlowForge's public reference templates (fragile-shop, ai-rag-platform, realtime-payments, minimal-saas) and its deterministic audit baseline. Never accesses a visitor's private canvas.",
    effect: "read",
    availability: "bridge",
    callerOrigins: ["*"],
    inputSchema: {
      type: "object",
      properties: {
        presetId: { type: "string", enum: Object.keys(PRESETS) },
      },
      additionalProperties: false,
    },
    execute: (args = {}) => {
      const presetId = args.presetId && PRESETS[args.presetId] ? args.presetId : "fragile-shop";
      const graph = clonePreset(presetId);
      return {
        ok: true,
        source: `preset:${presetId}`,
        title: graph.title,
        nodes: graph.nodes,
        edges: graph.edges,
        businessPaths: graph.businessPaths,
        audit: auditArchitecture(graph),
      };
    },
  });

  actions.register({
    name: "audit_architecture",
    description:
      "Run FlowForge's deterministic path-aware reliability audit on either a public preset (presetId) OR a caller-supplied pre-anonymized topology (nodes + edges + optional businessPaths). Validates all node/edge references strictly and returns minimal rule IDs, anonymous IDs, counts, and a SHA-256 digest.",
    effect: "read",
    availability: "bridge",
    callerOrigins: ["*"],
    inputSchema: {
      type: "object",
      properties: {
        presetId: { type: "string", enum: Object.keys(PRESETS) },
        nodes: {
          type: "array",
          maxItems: 40,
          items: {
            type: "object",
            required: ["id", "type"],
            properties: {
              id: { type: "string" },
              type: { type: "string", enum: Object.keys(NODE_TYPES) },
              replicas: { type: "integer", minimum: 1, maximum: 16 },
            },
          },
        },
        edges: {
          type: "array",
          maxItems: 80,
          items: {
            type: "object",
            required: ["from", "to"],
            properties: {
              from: { type: "string" },
              to: { type: "string" },
              kind: { type: "string", enum: Object.keys(EDGE_KINDS) },
            },
          },
        },
        businessPaths: {
          type: "array",
          maxItems: 10,
          items: {
            type: "object",
            required: ["from", "to"],
            properties: {
              from: { type: "string" },
              via: { type: "string" },
              to: { type: "string" },
              allowAsync: { type: "boolean" },
            },
          },
        },
      },
      additionalProperties: false,
    },
    execute: async (args = {}) => {
      const parsed = validateAndBuildAnonymousGraph(args);
      if (!parsed.ok) {
        return { ok: false, field: parsed.field, reason: parsed.reason };
      }
      const audit = auditArchitecture(parsed.graph);
      const isAnon = parsed.mode === "anonymous";
      const receipt = await computeAuditReceipt(parsed.graph, audit, { minimal: isAnon });

      if (isAnon) {
        return {
          ok: true,
          source: parsed.source,
          rulesVersion: audit.rulesVersion,
          score: audit.score,
          grade: audit.grade,
          counts: {
            nodes: audit.nodeCount,
            edges: audit.edgeCount,
            critical: audit.criticalCount,
            warning: audit.warningCount,
            info: audit.infoCount,
            businessPathsPassed: audit.businessPaths.passed,
            businessPathsTotal: audit.businessPaths.total,
          },
          findings: audit.findings.map((f) => ({
            ruleId: f.ruleId,
            severity: f.severity,
            affectedNodes: f.affectedNodes,
          })),
          receipt,
        };
      }
      return { ok: true, source: parsed.source, audit, receipt };
    },
  });

  actions.register({
    name: "export_mermaid",
    description: "Export a specified FlowForge public reference preset as Mermaid flowchart LR syntax.",
    effect: "read",
    availability: "bridge",
    callerOrigins: ["*"],
    inputSchema: {
      type: "object",
      properties: {
        presetId: { type: "string", enum: Object.keys(PRESETS) },
      },
      additionalProperties: false,
    },
    execute: (args = {}) => {
      const presetId = args.presetId && PRESETS[args.presetId] ? args.presetId : "fragile-shop";
      const graph = clonePreset(presetId);
      return { ok: true, source: `preset:${presetId}`, mermaid: exportMermaid(graph) };
    },
  });
}
