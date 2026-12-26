/**
 * FlowForge Open Agentic Web Site Actions v3.0
 * P0-2 修复：所有 Agent 写操作（add_node / connect_nodes / disconnect_nodes / insert_node_on_edge / remove_node）
 * 全部经由 App.page.applyGuardedAgentEdit() 在候选副本上先跑确定性 Proposal Gate：
 * 若断掉任何关键业务路径或引入新严重故障，直接 VETO 否决且正式画布零改动！
 */

import { App } from "./js/app.js";
import { EDGE_KINDS, NODE_TYPES, PRESETS } from "./js/presets.js";

const NODE_TYPE_LIST = Object.keys(NODE_TYPES);
const EDGE_KIND_LIST = Object.keys(EDGE_KINDS);
const PRESET_ID_LIST = Object.keys(PRESETS);

export function registerActions(actions) {
  actions.register({
    name: "get_architecture_state",
    description:
      "Read the current committed architecture diagram (nodes, typed edges, required businessPaths, deterministic audit findings, health score, and active proposal/receipt state).",
    effect: "read",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: () => App.page.readState(),
  });

  actions.register({
    name: "list_presets",
    description: "List built-in reference architecture templates.",
    effect: "read",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: () => ({ ok: true, presets: App.page.listPresets() }),
  });

  actions.register({
    name: "load_preset",
    description: "Replace the canvas with a built-in architecture preset.",
    effect: "write",
    inputSchema: {
      type: "object",
      required: ["presetId"],
      additionalProperties: false,
      properties: {
        presetId: { type: "string", enum: PRESET_ID_LIST },
      },
    },
    execute: (args) => App.page.loadPreset(args.presetId),
  });

  actions.register({
    name: "add_node",
    description: "Add a new component node to the canvas (verified through Proposal Gate before committing).",
    effect: "write",
    inputSchema: {
      type: "object",
      required: ["id", "label", "type"],
      additionalProperties: false,
      properties: {
        id: { type: "string" },
        label: { type: "string" },
        type: { type: "string", enum: NODE_TYPE_LIST },
        replicas: { type: "integer", minimum: 1, maximum: 16 },
      },
    },
    execute: (args) => App.page.agentAddNode(args),
  });

  actions.register({
    name: "connect_nodes",
    description:
      "Connect two existing nodes with a typed edge (sync, async_pub, async_sub, db_read, db_write, auth_check). Verified through Proposal Gate; VETOED if it introduces a new critical flaw.",
    effect: "write",
    inputSchema: {
      type: "object",
      required: ["from", "to"],
      additionalProperties: false,
      properties: {
        from: { type: "string" },
        to: { type: "string" },
        kind: { type: "string", enum: EDGE_KIND_LIST },
        op: { type: "string", description: "Optional business operation ID (e.g. order_write, inventory_result, vector_retrieve, doc_embed)." },
        label: { type: "string" },
      },
    },
    execute: (args) => App.page.agentConnectNodes(args),
  });

  actions.register({
    name: "disconnect_nodes",
    description:
      "Remove a directed edge between two nodes. Verified through Proposal Gate; VETOED without modifying the canvas if it breaks any required business path.",
    effect: "write",
    inputSchema: {
      type: "object",
      required: ["from", "to"],
      additionalProperties: false,
      properties: {
        from: { type: "string" },
        to: { type: "string" },
      },
    },
    execute: (args) => App.page.agentDisconnectNodes(args),
  });

  actions.register({
    name: "insert_node_on_edge",
    description:
      "Insert a new component node directly onto an existing edge (replaces from->to with from->newNode->to in a single undoable step). Verified through Proposal Gate.",
    effect: "write",
    inputSchema: {
      type: "object",
      required: ["from", "to", "id", "label", "type"],
      additionalProperties: false,
      properties: {
        from: { type: "string" },
        to: { type: "string" },
        id: { type: "string" },
        label: { type: "string" },
        type: { type: "string", enum: NODE_TYPE_LIST },
        replicas: { type: "integer", minimum: 1, maximum: 16 },
      },
    },
    execute: (args) => App.page.agentInsertNodeOnEdge(args),
  });

  actions.register({
    name: "remove_node",
    description:
      "Remove a node and its incident edges. Verified through Proposal Gate; VETOED without modifying the canvas if it breaks any required business path.",
    effect: "write",
    inputSchema: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: {
        id: { type: "string" },
      },
    },
    execute: (args) => App.page.agentRemoveNode(args),
  });

  actions.register({
    name: "audit_architecture",
    description:
      "Run path-aware deterministic graph audit (ARCH-001..006) plus business-path operation verification (PATH-001) and generate a local SHA-256 digest.",
    effect: "read",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: () => App.page.runAuditWithReceipt(),
  });

  actions.register({
    name: "stage_flawed_async_demo",
    description:
      "Stage a test-case candidate proposal that breaks a synchronous cycle with a queue but omits the consumer, triggering deterministic VETO and highlighting the broken business path on the canvas.",
    effect: "read",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: () => App.page.stageFlawedAsyncDemo(),
  });

  actions.register({
    name: "apply_resilience_patch",
    description:
      "Apply the verified deterministic resilience patch (preserving all required business paths and operations, avoiding new cycles, and keeping unwired draft nodes). Requires visitor confirmation.",
    effect: "irreversible",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: () => App.page.applyResiliencePatch(),
  });

  actions.register({
    name: "export_mermaid",
    description: "Export the committed canvas as Mermaid flowchart LR syntax.",
    effect: "read",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: () => App.page.getMermaid(),
  });
}
