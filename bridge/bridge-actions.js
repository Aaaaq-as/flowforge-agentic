/**
 * FlowForge Cross-Origin Action Bridge v3.0
 * - 全部 3 个只读动作显式声明 availability: "bridge" + callerOrigins: ["*"]，确保官方 ActionBridgeClient 真实暴露。
 * - 严格区分模板模式与匿名图模式，拒绝半份图、空节点集、重复 ID 及未声明端点（防幽灵节点刷分）。
 * - 匿名图审计最小化返回，不回显调用方自由文本标签或路径名。
 */

import {
  auditArchitecture,
  computeAuditReceipt,
  computeVerificationLevel,
  exportMermaid,
  resolveAllowAsync,
} from "../js/audit-engine.js";
import { clonePreset, EDGE_KINDS, NODE_TYPES, PRESETS } from "../js/presets.js";

const VALID_KINDS = new Set(Object.keys(EDGE_KINDS));
const OP_PATTERN = /^[a-zA-Z0-9_-]{1,40}$/;

function normalizeId(raw) {
  return String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 40);
}

function validateOpId(raw, field) {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: undefined };
  const val = String(raw).trim();
  if (!OP_PATTERN.test(val)) {
    return {
      ok: false,
      field,
      reason: `Invalid operation ID "${raw}": must match /^[a-zA-Z0-9_-]{1,40}$/.`,
    };
  }
  return { ok: true, value: val };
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
    const opRes = validateOpId(raw?.op, `edges[${i}].op`);
    if (!opRes.ok) return opRes;
    safeEdges.push({ id: `be_${i}`, from, to, kind, ...(opRes.value ? { op: opRes.value } : {}), label: "" });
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
      if (bp?.requiredOperation !== undefined && bp?.requiredEventOp !== undefined) {
        return {
          ok: false,
          field: `businessPaths[${i}]`,
          reason: `businessPaths[${i}] cannot mix requiredOperation and requiredEventOp.`,
        };
      }

      let requiredOperation;
      if (bp?.requiredOperation !== undefined) {
        const req = bp.requiredOperation;
        if (!req || typeof req !== "object") {
          return { ok: false, field: `businessPaths[${i}].requiredOperation`, reason: "requiredOperation must be an object." };
        }
        const actor = normalizeId(req.actor);
        const target = normalizeId(req.target);
        if (!seenIds.has(actor) || !seenIds.has(target)) {
          return {
            ok: false,
            field: `businessPaths[${i}].requiredOperation`,
            reason: `requiredOperation actor "${req.actor}" or target "${req.target}" is not declared in nodes.`,
          };
        }
        const opRes = validateOpId(req.op, `businessPaths[${i}].requiredOperation.op`);
        if (!opRes.ok || !opRes.value) {
          return {
            ok: false,
            field: `businessPaths[${i}].requiredOperation.op`,
            reason: opRes.ok ? "requiredOperation.op is required for operation-level verification." : opRes.reason,
          };
        }
        if (req.kind !== undefined && !VALID_KINDS.has(req.kind)) {
          return {
            ok: false,
            field: `businessPaths[${i}].requiredOperation.kind`,
            reason: `Unknown edge kind "${req.kind}" in requiredOperation.`,
          };
        }
        const effectiveKind = req.kind || (req.allowCacheHop ? "db_read" : undefined);
        if (req.allowCacheHop && effectiveKind !== "db_read") {
          return {
            ok: false,
            field: `businessPaths[${i}].requiredOperation.allowCacheHop`,
            reason: `allowCacheHop=true is only valid for db_read operations, not kind="${effectiveKind}".`,
          };
        }
        requiredOperation = {
          actor,
          target,
          op: opRes.value,
          ...(req.kind ? { kind: req.kind } : {}),
          ...(req.allowCacheHop ? { allowCacheHop: true } : {}),
        };
      }

      let requiredEventOp;
      if (bp?.requiredEventOp !== undefined) {
        const evRes = validateOpId(bp.requiredEventOp, `businessPaths[${i}].requiredEventOp`);
        if (!evRes.ok || !evRes.value) {
          return {
            ok: false,
            field: `businessPaths[${i}].requiredEventOp`,
            reason: evRes.ok ? "requiredEventOp must be a non-empty operation ID." : evRes.reason,
          };
        }
        requiredEventOp = evRes.value;
      }

      // 统一使用引擎的 resolveAllowAsync 策略：事件路径缺省 true，普通与操作路径缺省 false
      const resolvedAllowAsync = resolveAllowAsync({
        allowAsync: bp.allowAsync,
        requiredEventOp,
      });

      safePaths.push({
        id: `bp_${i + 1}`,
        name: `bp_${i + 1}`,
        from,
        via,
        to,
        allowAsync: resolvedAllowAsync,
        ...(requiredOperation ? { requiredOperation } : {}),
        ...(requiredEventOp ? { requiredEventOp } : {}),
      });
    }
  }

  const verificationLevel = computeVerificationLevel(safePaths);

  return {
    ok: true,
    mode: "anonymous",
    verificationLevel,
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
              op: { type: "string", minLength: 1, maxLength: 40 },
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
              requiredOperation: {
                type: "object",
                required: ["actor", "target", "op"],
                properties: {
                  actor: { type: "string" },
                  target: { type: "string" },
                  op: { type: "string", minLength: 1, maxLength: 40 },
                  kind: { type: "string", enum: Object.keys(EDGE_KINDS) },
                  allowCacheHop: { type: "boolean" },
                },
                additionalProperties: false,
              },
              requiredEventOp: { type: "string", minLength: 1, maxLength: 40 },
            },
            additionalProperties: false,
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
          verificationLevel: parsed.verificationLevel,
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
          businessPathResults: audit.businessPaths.results.map((r) => ({
            id: r.id,
            survived: r.survived,
            mode: r.requiredOperation ? "operation_semantic" : r.requiredEventOp ? "event_semantic" : "topology_only",
            path: r.path,
            reason: r.reason,
          })),
          findings: audit.findings.map((f) => ({
            ruleId: f.ruleId,
            severity: f.severity,
            affectedNodes: f.affectedNodes,
          })),
          receipt,
        };
      }
      const presetVerificationLevel = computeVerificationLevel(parsed.graph.businessPaths);
      return { ok: true, source: parsed.source, verificationLevel: presetVerificationLevel, audit, receipt };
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
