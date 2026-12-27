#!/usr/bin/env node
/**
 * FlowForge 公开可靠性测试集 (flowforge-rules/3.1)
 * 直接导入真实 ESM 审计引擎、前端状态控制器与跨站桥，零 mock 验证全部正反例。
 *
 * 运行方式：
 *   node tests/reliability-suite.mjs
 *   node tests/reliability-suite.mjs --json
 */

import {
  AUDIT_RULES_VERSION,
  auditArchitecture,
  buildFlawedAsyncProposal,
  buildResiliencePatch,
  computeAuditReceipt,
  evaluateProposal,
  exportMermaid,
  verifyExportedReceipt,
} from "../js/audit-engine.js";
import { clonePreset } from "../js/presets.js";
import { App } from "../js/app.js";
import { registerActions as registerBridgeActions } from "../bridge/bridge-actions.js";
import { checkSchema, validateData } from "../runtime/actions.js";

const JSON_MODE = process.argv.includes("--json");

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function replaceEdge(graph, from, to, nextEdge) {
  const g = deepClone(graph);
  const idx = g.edges.findIndex((e) => e.from === from && e.to === to);
  if (idx < 0) throw new Error(`Edge ${from} -> ${to} not found`);
  g.edges.splice(idx, 1);
  if (nextEdge) {
    g.edges.push({ id: `test_${from}_${to}`, from, to, ...nextEdge });
  }
  return g;
}

function createBridgeHarness() {
  const map = new Map();
  registerBridgeActions({
    register(def) {
      checkSchema(def.inputSchema);
      map.set(def.name, def);
    },
  });
  return {
    call(name, args = {}) {
      const action = map.get(name);
      if (!action) throw new Error(`Bridge action not registered: ${name}`);
      validateData(action.inputSchema, args);
      return action.execute(args);
    },
  };
}

/**
 * 逐跳校验返回的 path 中每一对相邻节点在输入图里确实存在对应有向边。
 */
function assertContiguousRealPath(edges, path) {
  assert(Array.isArray(path) && path.length >= 2, `Expected real path of length >=2, got ${JSON.stringify(path)}`);
  for (let i = 0; i < path.length - 1; i++) {
    const u = path[i];
    const v = path[i + 1];
    const exists = edges.some((e) => e.from === u && e.to === v);
    assert(exists, `Returned path claims non-existent edge ${u} -> ${v} in ${path.join(" -> ")}`);
  }
}

const cases = [];

function test(id, category, description, fn) {
  cases.push({ id, category, description, fn });
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

// 1. P0-1: 数据库写入冒充正常服务入口必须失败
test(
  "P0-01-db-write-ingress",
  "service-ingress-spoof",
  "Hardened shop: replacing api_gateway -> order_svc with db_write (empty op) must fail bp_place_order",
  () => {
    const hardened = buildResiliencePatch(clonePreset("fragile-shop")).patchedGraph;
    const baseline = auditArchitecture(hardened);
    assert(baseline.score === 95 && baseline.businessPaths.passed === 3, `Expected baseline 95 & 3/3, got ${baseline.score} & ${baseline.businessPaths.passed}/3`);

    const spoofed = replaceEdge(hardened, "api_gateway", "order_svc", { kind: "db_write", op: "", label: "Spoofed DB Write" });
    const audit = auditArchitecture(spoofed);
    const bp = audit.businessPaths.results.find((r) => r.id === "bp_place_order");

    assert(!bp.survived, "bp_place_order should FAIL when ingress uses db_write");
    assert(audit.businessPaths.passed === 2, `Expected 2/3 paths, got ${audit.businessPaths.passed}/3`);
    assert(audit.criticalCount >= 1, `Expected >=1 critical, got ${audit.criticalCount}`);
    assert(/db_write/i.test(bp.reason), `Reason should identify db_write, got: ${bp.reason}`);
    return { score: audit.score, paths: `${audit.businessPaths.passed}/${audit.businessPaths.total}`, reason: bp.reason };
  }
);

// 2. P0-2: 鉴权边冒充库存回传必须失败
test(
  "P0-02-auth-check-callback",
  "event-callback-spoof",
  "Fragile shop: replacing inventory_svc -> order_svc with auth_check + op=inventory_result must fail bp_inventory_callback",
  () => {
    const shop = clonePreset("fragile-shop");
    const spoofed = replaceEdge(shop, "inventory_svc", "order_svc", {
      kind: "auth_check",
      op: "inventory_result",
      label: "Spoofed Auth Callback",
    });
    const audit = auditArchitecture(spoofed);
    const bp = audit.businessPaths.results.find((r) => r.id === "bp_inventory_callback");

    assert(!bp.survived, "bp_inventory_callback should FAIL when edge kind is auth_check");
    assert(audit.businessPaths.passed === 2, `Expected 2/3 paths, got ${audit.businessPaths.passed}/3`);
    assert(/auth_check/i.test(bp.reason), `Reason should identify auth_check, got: ${bp.reason}`);
    return { score: audit.score, paths: `${audit.businessPaths.passed}/${audit.businessPaths.total}`, reason: bp.reason };
  }
);

// 3. 同图同分订单写入对照（核心交互挑战基线）
test(
  "CORE-03-same-score-order-write",
  "wrong-order-write",
  "Same connections (6 nodes, 8 edges) and same score (0/100): inventory_result fails 2/3 while order_write passes 3/3",
  () => {
    const base = clonePreset("fragile-shop");
    const wrong = replaceEdge(base, "order_svc", "primary_db", {
      kind: "db_write",
      op: "inventory_result",
      label: "Write Stock?",
    });
    const right = replaceEdge(base, "order_svc", "primary_db", {
      kind: "db_write",
      op: "order_write",
      label: "Write Order",
    });
    const aWrong = auditArchitecture(wrong);
    const aRight = auditArchitecture(right);

    assert(aWrong.nodeCount === 6 && aWrong.edgeCount === 8, "Wrong graph topology mismatch");
    assert(aRight.nodeCount === 6 && aRight.edgeCount === 8, "Right graph topology mismatch");
    assert(aWrong.score === 0 && aRight.score === 0, `Expected both score 0, got ${aWrong.score} vs ${aRight.score}`);
    assert(aWrong.criticalCount === 4 && aWrong.businessPaths.passed === 2, "Wrong graph should have 4 critical and 2/3 paths");
    assert(aRight.criticalCount === 3 && aRight.businessPaths.passed === 3, "Right graph should have 3 critical and 3/3 paths");
    return {
      wrong: { score: aWrong.score, critical: aWrong.criticalCount, paths: `${aWrong.businessPaths.passed}/${aWrong.businessPaths.total}` },
      right: { score: aRight.score, critical: aRight.criticalCount, paths: `${aRight.businessPaths.passed}/${aRight.businessPaths.total}` },
    };
  }
);

// 4. 缺失异步消费者必须被 VETO
test(
  "VETO-04-missing-async-consumer",
  "missing-async-consumer",
  "Flawed async queue proposal omitting consumer subscription must be VETOED",
  () => {
    const shop = clonePreset("fragile-shop");
    const proposal = buildFlawedAsyncProposal(shop);
    assert(proposal.applicable, "Flawed async proposal should be applicable on fragile-shop");
    assert(proposal.verdict === "VETOED", `Expected VETOED, got ${proposal.verdict}`);
    assert(proposal.brokenPaths.some((bp) => bp.id === "bp_inventory_callback"), "Should flag broken bp_inventory_callback");
    return { verdict: proposal.verdict, beforeScore: proposal.beforeScore, afterScore: proposal.afterScore, broken: proposal.brokenPaths.map((b) => b.id) };
  }
);

// 5. 非法鉴权绕行：auth_check 冒充入口 & async_pub 冒充网关鉴权
test(
  "AUTH-05-illegal-auth-routing",
  "illegal-auth-routing",
  "auth_check cannot serve as business ingress; async_pub cannot satisfy gateway -> auth ARCH-002",
  () => {
    const hardened = buildResiliencePatch(clonePreset("fragile-shop")).patchedGraph;
    const badIngress = replaceEdge(hardened, "api_gateway", "order_svc", { kind: "auth_check", op: "", label: "Auth?" });
    const a1 = auditArchitecture(badIngress);
    assert(!a1.businessPaths.results.find((r) => r.id === "bp_place_order").survived, "auth_check must not satisfy service ingress");

    const badAuth = replaceEdge(hardened, "api_gateway", "auth_iam", { kind: "async_pub", op: "auth_verify", label: "Async Auth" });
    const a2 = auditArchitecture(badAuth);
    assert(a2.findings.some((f) => f.ruleId === "ARCH-002"), "async_pub gateway -> auth must trigger ARCH-002");
    return { ingressBlocked: true, arch002Triggered: true };
  }
);

// 6. 缓存读写混淆（RAG 模板）
test(
  "CACHE-06-read-write-confusion",
  "cache-read-write-confusion",
  "AI RAG platform: changing sem_cache -> vector_db from db_read to db_write must break bp_rag_query",
  () => {
    const rag = clonePreset("ai-rag-platform");
    const okAudit = auditArchitecture(rag);
    assert(okAudit.businessPaths.passed === 2, "Default RAG should pass 2/2");

    const confused = replaceEdge(rag, "sem_cache", "vector_db", {
      kind: "db_write",
      op: "vector_retrieve",
      label: "Wrong Write",
    });
    const badAudit = auditArchitecture(confused);
    const bp = badAudit.businessPaths.results.find((r) => r.id === "bp_rag_query");
    assert(!bp.survived, "Changing cache hop to db_write must break bp_rag_query");
    return { defaultPaths: `${okAudit.businessPaths.passed}/${okAudit.businessPaths.total}`, confusedPaths: `${badAudit.businessPaths.passed}/${badAudit.businessPaths.total}` };
  }
);

// 7. RAG 异步前缀入口伪装（额外边界）
test(
  "INGRESS-07-rag-prefix-spoof",
  "service-ingress-spoof",
  "AI RAG platform: changing client_ui -> api_gw to db_write must break bp_rag_ingest",
  () => {
    const rag = clonePreset("ai-rag-platform");
    const spoofed = replaceEdge(rag, "client_ui", "api_gw", { kind: "db_write", op: "", label: "Spoofed Prefix" });
    const audit = auditArchitecture(spoofed);
    const bp = audit.businessPaths.results.find((r) => r.id === "bp_rag_ingest");
    assert(!bp.survived, "bp_rag_ingest must fail when client_ui -> api_gw is db_write");
    assert(/db_write/i.test(bp.reason), `Expected db_write in reason, got: ${bp.reason}`);
    return { reason: bp.reason };
  }
);

// 8. 合法架构与中间节点防误杀回归
test(
  "SAFE-08-legitimate-architectures",
  "anti-false-positive",
  "All 4 presets, Auto-Fix (async pub/sub + cache hop), and inserted Rate Limiter service must pass cleanly",
  () => {
    for (const id of ["fragile-shop", "ai-rag-platform", "realtime-payments", "minimal-saas"]) {
      const a = auditArchitecture(clonePreset(id));
      assert(
        a.businessPaths.passed === a.businessPaths.total,
        `Preset ${id} failed baseline paths: ${a.businessPaths.passed}/${a.businessPaths.total}`
      );
    }

    // 验证插入合法中间限流器（sync）不误伤
    App.page.loadPreset("fragile-shop");
    const patchRes = buildResiliencePatch(clonePreset("fragile-shop"));
    assert(patchRes.verdict === "APPROVED" && patchRes.afterScore === 95, "Hardened shop should be APPROVED at 95");
    App.page.graph = deepClone(patchRes.patchedGraph);
    const ins = App.page.insertNodeOnEdge({
      from: "api_gateway",
      to: "order_svc",
      id: "rate_limiter",
      label: "Rate Limiter",
      type: "service",
      replicas: 2,
    });
    assert(ins.ok, `Inserting rate_limiter failed: ${ins.reason}`);
    assert(ins.audit.businessPaths.passed === 3, `Expected 3/3 after inserting rate_limiter, got ${ins.audit.businessPaths.passed}/3`);
    return { hardenedScore: patchRes.afterScore, withRateLimiterPaths: `${ins.audit.businessPaths.passed}/${ins.audit.businessPaths.total}` };
  }
);

// 9. Agent 破坏业务路径与新增严重故障必须被 Proposal Gate 否决且正式画布不变
test(
  "AGENT-09-proposal-gate-veto",
  "agent-proposal-gate",
  "Agent disconnecting order_svc -> primary_db or adding client -> db must be VETOED with zero committed canvas mutation",
  () => {
    App.page.loadPreset("fragile-shop");
    const hardened = buildResiliencePatch(clonePreset("fragile-shop")).patchedGraph;
    App.page.graph = deepClone(hardened);
    const snapshotBefore = JSON.stringify(App.page.graph);

    const delRes = App.page.agentDisconnectNodes({ from: "order_svc", to: "primary_db" });
    assert(!delRes.ok && delRes.verdict === "VETOED", "Agent deleting order_write edge must be VETOED");
    assert(JSON.stringify(App.page.graph) === snapshotBefore, "Committed canvas must remain untouched after VETO");

    const critRes = App.page.agentConnectNodes({ from: "web_app", to: "primary_db", kind: "db_read", label: "Leak" });
    assert(!critRes.ok && critRes.verdict === "VETOED", "Agent introducing ARCH-001 must be VETOED");
    assert(JSON.stringify(App.page.graph) === snapshotBefore, "Committed canvas must remain untouched after ARCH-001 VETO");

    // 同步环防绕过：用 db_write 形成同步环仍应被 ARCH-003 捕获
    const cycleCandidate = deepClone(hardened);
    cycleCandidate.edges.push({ id: "e_bad_back", from: "inventory_svc", to: "order_svc", kind: "db_write", label: "Sneaky Back" });
    const evalCycle = evaluateProposal(hardened, cycleCandidate, "Sneaky sync cycle");
    assert(evalCycle.verdict === "VETOED", "Sneaky db_write cycle must still trigger ARCH-003 VETO");
    return { deleteVetoed: true, newCritVetoed: true, sneakyCycleVetoed: true };
  }
);

// 10. Undo 后不能残留过期回执
test(
  "UNDO-10-stale-receipt-invalidation",
  "stale-receipt",
  "Generating receipt, mutating canvas, then undoing must invalidate stale receipt",
  async () => {
    App.page.loadPreset("fragile-shop");
    const r = await App.page.runAuditWithReceipt();
    assert(r.ok && App.page.lastReceipt, "Initial receipt should be generated");

    App.page.addNode({ id: "temp_svc", label: "Temp Service", type: "service", replicas: 2 });
    assert(App.page.lastReceipt === null, "Receipt must clear on edit");

    const u = App.page.undo();
    assert(u.ok && App.page.lastReceipt === null, "Receipt must remain null after undo");
    return { initialHash: r.receipt.shortHash, afterUndoReceipt: App.page.lastReceipt };
  }
);

// 11. 跨站匿名桥一致性与非法输入拦截
test(
  "BRIDGE-11-anonymous-consistency",
  "cross-site-bridge",
  "Bridge preset audit matches in-site score; undeclared ghost node is rejected; valid anonymous topology succeeds",
  async () => {
    const bridge = createBridgeHarness();
    const presetRes = await bridge.call("audit_architecture", { presetId: "ai-rag-platform" });
    const localAudit = auditArchitecture(clonePreset("ai-rag-platform"));
    assert(presetRes.ok && presetRes.audit.score === localAudit.score, "Bridge preset score must match in-site score");
    assert(presetRes.audit.rulesVersion === AUDIT_RULES_VERSION, "Bridge rulesVersion mismatch");

    const ghostRes = await bridge.call("audit_architecture", {
      nodes: [{ id: "svc_a", type: "service" }],
      edges: [{ from: "svc_a", to: "ghost_db", kind: "db_read" }],
    });
    assert(!ghostRes.ok && ghostRes.field === "edges[0].to", "Undeclared edge target must be rejected");

    const anonRes = await bridge.call("audit_architecture", {
      nodes: [
        { id: "client_1", type: "client", replicas: 2 },
        { id: "gw_1", type: "gateway", replicas: 2 },
        { id: "auth_1", type: "auth", replicas: 2 },
        { id: "svc_1", type: "service", replicas: 2 },
        { id: "db_1", type: "database", replicas: 2 },
      ],
      edges: [
        { from: "client_1", to: "gw_1", kind: "sync" },
        { from: "gw_1", to: "auth_1", kind: "auth_check" },
        { from: "gw_1", to: "svc_1", kind: "sync" },
        { from: "svc_1", to: "db_1", kind: "db_write" },
      ],
      businessPaths: [{ from: "client_1", via: "svc_1", to: "db_1", allowAsync: false }],
    });
    assert(anonRes.ok && anonRes.counts.businessPathsPassed === 1, "Valid anonymous topology should pass 1/1");
    assert(anonRes.verificationLevel === "topology_only", `Expected topology_only, got ${anonRes.verificationLevel}`);
    return { rulesVersion: anonRes.rulesVersion, anonScore: anonRes.score, verificationLevel: anonRes.verificationLevel, ghostRejected: true };
  }
);

// 12. 跨站桥操作级语义审计正反例 & 禁止静默降级
test(
  "BRIDGE-12-operation-semantic-parity",
  "cross-site-operation-audit",
  "Bridge anonymous graph supports edges[].op + requiredOperation/requiredEventOp without silent downgrade",
  async () => {
    const bridge = createBridgeHarness();
    const baseNodes = [
      { id: "c1", type: "client", replicas: 2 },
      { id: "gw1", type: "gateway", replicas: 2 },
      { id: "auth1", type: "auth", replicas: 2 },
      { id: "ord1", type: "service", replicas: 2 },
      { id: "db1", type: "database", replicas: 2 },
    ];
    const bpSpec = [
      {
        from: "c1",
        via: "ord1",
        to: "db1",
        allowAsync: false,
        requiredOperation: { actor: "ord1", target: "db1", op: "order_write", kind: "db_write" },
      },
    ];

    const wrongOp = await bridge.call("audit_architecture", {
      nodes: baseNodes,
      edges: [
        { from: "c1", to: "gw1", kind: "sync" },
        { from: "gw1", to: "auth1", kind: "auth_check" },
        { from: "gw1", to: "ord1", kind: "sync" },
        { from: "ord1", to: "db1", kind: "db_write", op: "inventory_result" },
      ],
      businessPaths: bpSpec,
    });
    assert(wrongOp.ok && wrongOp.verificationLevel === "operation_semantic", "Should run operation_semantic level");
    assert(wrongOp.counts.businessPathsPassed === 0, "Wrong op on bridge must fail 0/1");

    const rightOp = await bridge.call("audit_architecture", {
      nodes: baseNodes,
      edges: [
        { from: "c1", to: "gw1", kind: "sync" },
        { from: "gw1", to: "auth1", kind: "auth_check" },
        { from: "gw1", to: "ord1", kind: "sync" },
        { from: "ord1", to: "db1", kind: "db_write", op: "order_write" },
      ],
      businessPaths: bpSpec,
    });
    assert(rightOp.ok && rightOp.verificationLevel === "operation_semantic", "Should run operation_semantic level");
    assert(rightOp.counts.businessPathsPassed === 1 && rightOp.score === 100, "Correct op on bridge must pass 1/1 with 100");

    // 畸形 op 绝不静默降级，必须报错拒绝
    const malformed = await bridge.call("audit_architecture", {
      nodes: baseNodes,
      edges: [{ from: "ord1", to: "db1", kind: "db_write", op: "bad op with spaces!" }],
      businessPaths: bpSpec,
    });
    assert(!malformed.ok && malformed.field === "edges[0].op", "Malformed op must be rejected explicitly");
    return { wrongScore: wrongOp.score, rightScore: rightOp.score, malformedRejected: true };
  }
);

// 13. 非电商模板（RAG / Payments）专属 Demo Veto + Minimal SaaS 引导
test(
  "VETO-13-multi-preset-demo-veto",
  "multi-preset-veto",
  "RAG and Payments templates produce VETOED broken-consumer demos; Minimal SaaS returns suggestPreset",
  () => {
    const ragVeto = buildFlawedAsyncProposal(clonePreset("ai-rag-platform"));
    assert(ragVeto.applicable && ragVeto.verdict === "VETOED", "RAG Demo Veto must be applicable and VETOED");
    assert(ragVeto.brokenPaths.some((b) => b.id === "bp_rag_ingest"), "RAG Veto must flag bp_rag_ingest");

    const payVeto = buildFlawedAsyncProposal(clonePreset("realtime-payments"));
    assert(payVeto.applicable && payVeto.verdict === "VETOED", "Payments Demo Veto must be applicable and VETOED");
    assert(payVeto.brokenPaths.some((b) => b.id === "bp_pay_settle"), "Payments Veto must flag bp_pay_settle");

    const saasVeto = buildFlawedAsyncProposal(clonePreset("minimal-saas"));
    assert(!saasVeto.applicable && saasVeto.suggestPreset === "fragile-shop", "Minimal SaaS should suggest fragile-shop");
    return { ragDemo: ragVeto.demoKind, payDemo: payVeto.demoKind, saasSuggest: saasVeto.suggestPreset };
  }
);

// 14. 回执导出、独立复验与篡改检测
test(
  "RECEIPT-14-export-and-independent-verify",
  "receipt-integrity",
  "Exported receipt contains constraints + provenance, verifies identically, and detects snapshot tampering",
  async () => {
    App.page.loadPreset("fragile-shop");
    const res = await App.page.runAuditWithReceipt({ action: "manual_audit", actor: "visitor", decision: "none" });
    assert(res.ok && res.receipt.inputSnapshot?.businessPathSpecs?.length === 3, "Receipt must include full businessPathSpecs");
    assert(res.receipt.provenance?.action === "manual_audit", "Receipt must record provenance");

    const verified = await verifyExportedReceipt(res.receipt);
    assert(verified.ok && verified.hashMatched && verified.rulesVersionMatched, "Independent verification should match");

    const tampered = deepClone(res.receipt);
    tampered.inputSnapshot.edges.find((e) => e.from === "order_svc" && e.to === "primary_db").op = "inventory_result";
    const tamperedCheck = await verifyExportedReceipt(tampered);
    assert(tamperedCheck.ok && !tamperedCheck.hashMatched, "Tampered receipt snapshot must fail hash verification");
    return { rulesVersion: res.receipt.rulesVersion, hashMatched: verified.hashMatched, tamperDetected: !tamperedCheck.hashMatched };
  }
);

// 15. P0-1 回归：完全断开的组件 / 孤立起点 / 省略 via / 连通对照（含逐跳真实边核查）
test(
  "P0-15-separate-components-and-via",
  "path-continuity",
  "Disconnected subgraphs & omitted via must fail 0/1; joined implicit/explicit via must pass with contiguous real path including actor",
  async () => {
    const bridge = createBridgeHarness();

    // separate-components.json
    const sepRes = await bridge.call("audit_architecture", {
      nodes: [
        { id: "start", type: "service" },
        { id: "orders", type: "service" },
        { id: "db", type: "database" },
        { id: "catalog", type: "database" },
      ],
      edges: [
        { from: "orders", to: "db", kind: "db_write", op: "order_write" },
        { from: "start", to: "catalog", kind: "db_read", op: "list_items" },
      ],
      businessPaths: [
        { from: "start", to: "db", requiredOperation: { actor: "orders", target: "db", kind: "db_write", op: "order_write" } },
      ],
    });
    assert(sepRes.ok && sepRes.counts.businessPathsPassed === 0 && sepRes.score < 100, "Separate components must fail 0/1");

    // disconnected.json (isolated start, omitted via)
    const discRes = await bridge.call("audit_architecture", {
      nodes: [
        { id: "start", type: "service" },
        { id: "orders", type: "service" },
        { id: "db", type: "database" },
      ],
      edges: [{ from: "orders", to: "db", kind: "db_write", op: "order_write" }],
      businessPaths: [
        { from: "start", to: "db", requiredOperation: { actor: "orders", target: "db", kind: "db_write", op: "order_write" } },
      ],
    });
    assert(discRes.ok && discRes.counts.businessPathsPassed === 0, "Isolated start with omitted via must fail 0/1");

    // joined-implicit.json (connected, omitted via -> must pass and include orders in real contiguous path)
    const joinedEdges = [
      { from: "start", to: "orders", kind: "sync" },
      { from: "orders", to: "db", kind: "db_write", op: "order_write" },
    ];
    const joinedImp = await bridge.call("audit_architecture", {
      nodes: [
        { id: "start", type: "service" },
        { id: "orders", type: "service" },
        { id: "db", type: "database" },
      ],
      edges: joinedEdges,
      businessPaths: [
        { from: "start", to: "db", requiredOperation: { actor: "orders", target: "db", kind: "db_write", op: "order_write" } },
      ],
    });
    assert(joinedImp.ok && joinedImp.counts.businessPathsPassed === 1 && joinedImp.score === 100, "Joined implicit via must pass 1/1");
    const p = joinedImp.businessPathResults[0].path;
    assert(JSON.stringify(p) === JSON.stringify(["start", "orders", "db"]), `Expected ["start","orders","db"], got ${JSON.stringify(p)}`);
    assertContiguousRealPath(joinedEdges, p);

    return { sepScore: sepRes.score, discPassed: discRes.counts.businessPathsPassed, joinedPath: p };
  }
);

// 16. P0-1 回归：操作目标与声明终点不一致必须失败（different-target.json）
test(
  "P0-16-different-target-endpoint",
  "endpoint-consistency",
  "Writing to db while declaring endpoint billing (unreachable from db) must fail 0/1",
  async () => {
    const bridge = createBridgeHarness();
    const res = await bridge.call("audit_architecture", {
      nodes: [
        { id: "start", type: "service" },
        { id: "orders", type: "service" },
        { id: "db", type: "database" },
        { id: "billing", type: "database" },
      ],
      edges: [
        { from: "start", to: "orders", kind: "sync" },
        { from: "start", to: "billing", kind: "db_read", op: "get_bill" },
        { from: "orders", to: "db", kind: "db_write", op: "order_write" },
      ],
      businessPaths: [
        {
          from: "start",
          via: "orders",
          to: "billing",
          requiredOperation: { actor: "orders", target: "db", kind: "db_write", op: "order_write" },
        },
      ],
    });
    assert(res.ok && res.counts.businessPathsPassed === 0 && res.score < 100, "Mismatched target vs declared endpoint must fail 0/1");
    return { score: res.score, reason: res.businessPathResults[0].reason };
  }
);

// 17. P0-2 回归：两次缓存读取绝不能满足 db_write，合法双段缓存读取继续 100 分通过
test(
  "P0-17-cache-hop-cannot-satisfy-write",
  "cache-write-mismatch",
  "allowCacheHop with db_write is rejected by bridge & engine; legal db_read cache hop passes 100/100",
  async () => {
    const bridge = createBridgeHarness();
    const cacheNodes = [
      { id: "mid", type: "cache" },
      { id: "orders", type: "service" },
      { id: "db", type: "database" },
    ];
    const cacheReadEdges = [
      { from: "orders", to: "mid", kind: "db_read", op: "order_write" },
      { from: "mid", to: "db", kind: "db_read", op: "order_write" },
    ];

    // Bridge 必须直接拒绝矛盾参数（db_write + allowCacheHop: true）
    const bridgeRej = await bridge.call("audit_architecture", {
      nodes: cacheNodes,
      edges: cacheReadEdges,
      businessPaths: [
        {
          from: "orders",
          to: "db",
          requiredOperation: { actor: "orders", target: "db", kind: "db_write", op: "order_write", allowCacheHop: true },
        },
      ],
    });
    assert(!bridgeRej.ok && bridgeRej.field === "businessPaths[0].requiredOperation.allowCacheHop", "Bridge must reject db_write + allowCacheHop");

    // 即使绕过 Bridge 直接调用 auditArchitecture，引擎本身也必须判失败 0/1
    const engineAudit = auditArchitecture({
      nodes: cacheNodes.map((n) => ({ ...n, label: n.id })),
      edges: cacheReadEdges.map((e, i) => ({ id: `e${i}`, ...e })),
      businessPaths: [
        {
          id: "bp_1",
          name: "bp_1",
          from: "orders",
          to: "db",
          requiredOperation: { actor: "orders", target: "db", kind: "db_write", op: "order_write", allowCacheHop: true },
        },
      ],
    });
    assert(engineAudit.businessPaths.passed === 0 && engineAudit.score === 75, "Engine must fail db_write satisfied only by db_read cache hops");

    // 合法双段缓存读取对照（legal-cache.json）必须 100 分、1/1
    const legalRead = await bridge.call("audit_architecture", {
      nodes: cacheNodes,
      edges: [
        { from: "orders", to: "mid", kind: "db_read", op: "catalog_read" },
        { from: "mid", to: "db", kind: "db_read", op: "catalog_read" },
      ],
      businessPaths: [
        {
          from: "orders",
          to: "db",
          requiredOperation: { actor: "orders", target: "db", kind: "db_read", op: "catalog_read", allowCacheHop: true },
        },
      ],
    });
    assert(legalRead.ok && legalRead.score === 100 && legalRead.counts.businessPathsPassed === 1, "Legal db_read cache hop must pass 100/100");
    assertContiguousRealPath(
      [
        { from: "orders", to: "mid" },
        { from: "mid", to: "db" },
      ],
      legalRead.businessPathResults[0].path
    );
    return { bridgeRejected: true, engineScore: engineAudit.score, legalScore: legalRead.score };
  }
);

// 18. P0-2 回归：db_write 指向 service 角色节点必须失败（wrong-destination-role.json）
test(
  "P0-18-wrong-destination-role",
  "endpoint-role-check",
  "db_write targeting a service node (not database/cache) must fail 0/1",
  async () => {
    const bridge = createBridgeHarness();
    const res = await bridge.call("audit_architecture", {
      nodes: [
        { id: "orders", type: "service" },
        { id: "db", type: "service" },
      ],
      edges: [{ from: "orders", to: "db", kind: "db_write", op: "order_write" }],
      businessPaths: [
        {
          from: "orders",
          to: "db",
          requiredOperation: { actor: "orders", target: "db", kind: "db_write", op: "order_write" },
        },
      ],
    });
    assert(res.ok && res.counts.businessPathsPassed === 0 && res.score < 100, "db_write to service node must fail 0/1");
    return { score: res.score, reason: res.businessPathResults[0].reason };
  }
);

// 19. P1 回归：事件路径严格尊重 allowAsync=false（async-flag.json vs async-allowed.json）
test(
  "P1-19-event-allow-async-flag",
  "async-flag-enforcement",
  "requiredEventOp with allowAsync=false rejects async queue delivery; allowAsync=true and omitted default allow it",
  async () => {
    const bridge = createBridgeHarness();
    const nodes = [
      { id: "mid", type: "queue" },
      { id: "orders", type: "service" },
      { id: "db", type: "database" },
    ];
    const edges = [
      { from: "orders", to: "mid", kind: "async_pub", op: "shipment" },
      { from: "mid", to: "db", kind: "async_sub", op: "shipment" },
    ];

    const disallowed = await bridge.call("audit_architecture", {
      nodes,
      edges,
      businessPaths: [{ from: "orders", to: "db", requiredEventOp: "shipment", allowAsync: false }],
    });
    assert(disallowed.ok && disallowed.counts.businessPathsPassed === 0 && disallowed.score === 75, "allowAsync=false must reject queue delivery");

    const allowed = await bridge.call("audit_architecture", {
      nodes,
      edges,
      businessPaths: [{ from: "orders", to: "db", requiredEventOp: "shipment", allowAsync: true }],
    });
    assert(allowed.ok && allowed.counts.businessPathsPassed === 1 && allowed.score === 100, "allowAsync=true must allow queue delivery");

    const omitted = await bridge.call("audit_architecture", {
      nodes,
      edges,
      businessPaths: [{ from: "orders", to: "db", requiredEventOp: "shipment" }],
    });
    assert(omitted.ok && omitted.counts.businessPathsPassed === 1 && omitted.score === 100, "Omitted allowAsync on event path defaults to true");
    return { disallowedScore: disallowed.score, allowedScore: allowed.score, omittedScore: omitted.score };
  }
);

// 20. P1 回归：预设与混合图准确计算 verificationLevel（minimal-saas -> topology_only, realtime-payments -> mixed）
test(
  "P1-20-accurate-verification-level",
  "verification-level-accuracy",
  "Minimal SaaS reports topology_only, Realtime Payments reports mixed, Fragile Shop reports operation_semantic",
  async () => {
    const bridge = createBridgeHarness();
    const saas = await bridge.call("audit_architecture", { presetId: "minimal-saas" });
    const pay = await bridge.call("audit_architecture", { presetId: "realtime-payments" });
    const shop = await bridge.call("audit_architecture", { presetId: "fragile-shop" });
    assert(saas.verificationLevel === "topology_only", `Expected topology_only for minimal-saas, got ${saas.verificationLevel}`);
    assert(pay.verificationLevel === "mixed", `Expected mixed for realtime-payments, got ${pay.verificationLevel}`);
    assert(shop.verificationLevel === "operation_semantic", `Expected operation_semantic for fragile-shop, got ${shop.verificationLevel}`);
    return { saas: saas.verificationLevel, pay: pay.verificationLevel, shop: shop.verificationLevel };
  }
);

// 21. P1 回归：挑战模式 Load A 后可直接原地更新 op 恢复 3/3，并单步撤销回到 2/3
test(
  "P1-21-challenge-single-step-update-undo",
  "challenge-ux",
  "Loading Challenge A and updating order_svc -> primary_db op to order_write succeeds in one step and undoes cleanly",
  () => {
    App.page.loadPreset("realtime-payments");
    const loaded = App.page.loadChallengeVariant("A");
    assert(loaded.ok && loaded.audit.businessPaths.passed === 2, "Challenge A should start at 2/3");

    const upd = App.page.connectOrUpdateEdge({
      from: "order_svc",
      to: "primary_db",
      kind: "db_write",
      op: "order_write",
      label: "",
    });
    assert(upd.ok && upd.updated && upd.audit.businessPaths.passed === 3, "Single-step update must restore 3/3");

    const undone = App.page.undo();
    assert(undone.ok && App.page.lastAudit.businessPaths.passed === 2, "Single-step undo must return to 2/3");
    return { updatedPaths: upd.audit.businessPaths.passed, undonePaths: App.page.lastAudit.businessPaths.passed };
  }
);

// 22. P1 回归：独立复验明确提示规则版本变更
test(
  "P1-22-receipt-rules-version-check",
  "receipt-versioning",
  "verifyExportedReceipt flags rulesVersionMatched=false when receipt was issued under an older rules version",
  async () => {
    App.page.loadPreset("fragile-shop");
    const res = await App.page.runAuditWithReceipt({ action: "manual_audit", actor: "visitor", decision: "none" });
    const oldVersionReceipt = deepClone(res.receipt);
    oldVersionReceipt.rulesVersion = "flowforge-rules/3.1";
    const check = await verifyExportedReceipt(oldVersionReceipt);
    assert(check.ok && !check.rulesVersionMatched, "Should flag rulesVersionMatched=false");
    assert(/3\.1.*3\.2/.test(check.note), `Note should report version change, got: ${check.note}`);
    return { rulesVersionMatched: check.rulesVersionMatched, note: check.note };
  }
);

// 23. 二轮复审回归：requiredOperation 严格遵守 allowAsync（覆盖 async_pub / async_sub 与缺省 false）
test(
  "P0-23-required-op-allow-async",
  "required-op-async-enforcement",
  "requiredOperation honors allowAsync (default false, explicit false/true) for both async_pub and async_sub",
  async () => {
    const bridge = createBridgeHarness();

    // Publish 方向 (svc -> q, async_pub)
    const pubNodes = [
      { id: "svc", type: "service" },
      { id: "q", type: "queue" },
    ];
    const pubEdges = [{ from: "svc", to: "q", kind: "async_pub", op: "shipment" }];

    const topoForbidden = await bridge.call("audit_architecture", {
      nodes: pubNodes,
      edges: pubEdges,
      businessPaths: [{ from: "svc", to: "q", allowAsync: false }],
    });
    assert(topoForbidden.ok && topoForbidden.score === 75 && topoForbidden.counts.businessPathsPassed === 0, "Topology allowAsync=false must fail");

    const nameOnlyForbidden = await bridge.call("audit_architecture", {
      nodes: pubNodes,
      edges: pubEdges,
      businessPaths: [{ from: "svc", to: "q", allowAsync: false, requiredOperation: { actor: "svc", target: "q", op: "shipment" } }],
    });
    assert(nameOnlyForbidden.ok && nameOnlyForbidden.score === 75 && nameOnlyForbidden.counts.businessPathsPassed === 0, "requiredOperation without kind must still fail when allowAsync=false");

    const explicitPubForbidden = await bridge.call("audit_architecture", {
      nodes: pubNodes,
      edges: pubEdges,
      businessPaths: [{ from: "svc", to: "q", allowAsync: false, requiredOperation: { actor: "svc", target: "q", kind: "async_pub", op: "shipment" } }],
    });
    assert(explicitPubForbidden.ok && explicitPubForbidden.score === 75 && explicitPubForbidden.counts.businessPathsPassed === 0, "Explicit async_pub with allowAsync=false must fail");

    const omittedDefault = await bridge.call("audit_architecture", {
      nodes: pubNodes,
      edges: pubEdges,
      businessPaths: [{ from: "svc", to: "q", requiredOperation: { actor: "svc", target: "q", op: "shipment" } }],
    });
    assert(omittedDefault.ok && omittedDefault.score === 75 && omittedDefault.counts.businessPathsPassed === 0, "Omitted allowAsync on requiredOperation defaults to false");

    const pubAllowed = await bridge.call("audit_architecture", {
      nodes: pubNodes,
      edges: pubEdges,
      businessPaths: [{ from: "svc", to: "q", allowAsync: true, requiredOperation: { actor: "svc", target: "q", kind: "async_pub", op: "shipment" } }],
    });
    assert(pubAllowed.ok && pubAllowed.score === 100 && pubAllowed.counts.businessPathsPassed === 1, "allowAsync=true async_pub must pass 100/100");

    // Consume 方向 (q -> svc, async_sub)
    const subEdges = [{ from: "q", to: "svc", kind: "async_sub", op: "shipment" }];
    const subForbidden = await bridge.call("audit_architecture", {
      nodes: pubNodes,
      edges: subEdges,
      businessPaths: [{ from: "q", to: "svc", allowAsync: false, requiredOperation: { actor: "q", target: "svc", kind: "async_sub", op: "shipment" } }],
    });
    assert(subForbidden.ok && subForbidden.score === 75 && subForbidden.counts.businessPathsPassed === 0, "allowAsync=false async_sub must fail");

    const subAllowed = await bridge.call("audit_architecture", {
      nodes: pubNodes,
      edges: subEdges,
      businessPaths: [{ from: "q", to: "svc", allowAsync: true, requiredOperation: { actor: "q", target: "svc", kind: "async_sub", op: "shipment" } }],
    });
    assert(subAllowed.ok && subAllowed.score === 100 && subAllowed.counts.businessPathsPassed === 1, "allowAsync=true async_sub must pass 100/100");

    return {
      nameOnlyScore: nameOnlyForbidden.score,
      omittedScore: omittedDefault.score,
      pubAllowedScore: pubAllowed.score,
      subForbiddenScore: subForbidden.score,
      subAllowedScore: subAllowed.score,
    };
  }
);

// 24. 二轮复审回归：自定义事件图（未填/true/false）完整回执序列化往返复算 100% 一致
test(
  "P1-24-custom-event-receipt-roundtrip",
  "receipt-default-parity",
  "Custom requiredEventOp graph with omitted, true, and false allowAsync round-trips identically through full receipt verification",
  async () => {
    const baseNodes = [
      { id: "orders", label: "orders", type: "service", replicas: 2 },
      { id: "mid", label: "mid", type: "queue", replicas: 2 },
      { id: "db", label: "db", type: "database", replicas: 2 },
    ];
    const baseEdges = [
      { id: "e1", from: "orders", to: "mid", kind: "async_pub", op: "shipment", label: "pub" },
      { id: "e2", from: "mid", to: "db", kind: "async_sub", op: "shipment", label: "sub" },
    ];

    for (const [label, bpExtra, expectedScore, expectedPassed] of [
      ["omitted", {}, 100, 1],
      ["true", { allowAsync: true }, 100, 1],
      ["false", { allowAsync: false }, 75, 0],
    ]) {
      const g = {
        nodes: deepClone(baseNodes),
        edges: deepClone(baseEdges),
        businessPaths: [{ id: "bp_ev", name: "bp_ev", from: "orders", to: "db", requiredEventOp: "shipment", ...bpExtra }],
      };
      const initial = auditArchitecture(g);
      assert(initial.score === expectedScore && initial.businessPaths.passed === expectedPassed, `Initial ${label} mismatch`);
      const receipt = await computeAuditReceipt(g, initial);
      const verified = await verifyExportedReceipt(JSON.parse(JSON.stringify(receipt)));
      assert(
        verified.ok && verified.hashMatched && verified.rulesVersionMatched && verified.recomputedScore === expectedScore,
        `Round-trip ${label} mismatch: ${JSON.stringify(verified)}`
      );
    }
    return { omitted: "100->100 MATCH", trueFlag: "100->100 MATCH", falseFlag: "75->75 MATCH" };
  }
);

// 25. 二轮复审回归：挑战边自动标签、Mermaid、Undo 同步且不覆盖用户自定义备注
test(
  "P1-25-challenge-autolabel-and-custom-note",
  "challenge-display-sync",
  "Challenge edge auto-label & Mermaid sync on update/undo in both directions while preserving custom user notes",
  () => {
    // A -> 改成 order_write -> Undo
    App.page.loadPreset("realtime-payments");
    App.page.loadChallengeVariant("A");
    const updA = App.page.connectOrUpdateEdge({ from: "order_svc", to: "primary_db", kind: "db_write", op: "order_write", label: "" });
    assert(updA.ok && updA.edge.label === "Write Order", `Expected auto-label "Write Order", got "${updA.edge.label}"`);
    assert(!exportMermaid(App.page.graph).includes("inventory_result"), "Mermaid must not retain stale inventory_result label");

    App.page.undo();
    const restoredA = App.page.graph.edges.find((e) => e.from === "order_svc" && e.to === "primary_db");
    assert(restoredA.op === "inventory_result" && restoredA.label === "Write Order? (inventory_result)", "Undo must restore A op & auto-label");
    assert(App.page.selectedEdge?.op === "inventory_result", "Undo must sync selectedEdge op");

    // B -> 改成 inventory_result -> Undo
    App.page.loadPreset("ai-rag-platform");
    App.page.loadChallengeVariant("B");
    const updB = App.page.connectOrUpdateEdge({ from: "order_svc", to: "primary_db", kind: "db_write", op: "inventory_result", label: "" });
    assert(updB.ok && updB.edge.label === "Write Order? (inventory_result)" && updB.audit.businessPaths.passed === 2, "B->A must update label and drop to 2/3");
    App.page.undo();
    const restoredB = App.page.graph.edges.find((e) => e.from === "order_svc" && e.to === "primary_db");
    assert(restoredB.op === "order_write" && restoredB.label === "Write Order", "Undo must restore B op & auto-label");

    // 自定义备注绝不被后续改 op 覆盖
    const withCustom = App.page.connectOrUpdateEdge({
      from: "order_svc",
      to: "primary_db",
      kind: "db_write",
      op: "inventory_result",
      label: "Custom Billing Note",
    });
    assert(withCustom.ok && withCustom.edge.label === "Custom Billing Note", "Custom note should be applied");
    const afterOpChange = App.page.connectOrUpdateEdge({
      from: "order_svc",
      to: "primary_db",
      kind: "db_write",
      op: "order_write",
      label: "",
    });
    assert(afterOpChange.ok && afterOpChange.edge.label === "Custom Billing Note", "Custom note must be preserved on later op update");
    return { aSyncOk: true, bSyncOk: true, customNotePreserved: true };
  }
);

async function main() {
  const results = [];
  let passed = 0;
  let failed = 0;

  for (const tc of cases) {
    try {
      const evidence = await tc.fn();
      passed += 1;
      results.push({ id: tc.id, category: tc.category, status: "PASS", description: tc.description, evidence });
    } catch (err) {
      failed += 1;
      results.push({ id: tc.id, category: tc.category, status: "FAIL", description: tc.description, error: err.message });
    }
  }

  const summary = {
    rulesVersion: AUDIT_RULES_VERSION,
    executedAt: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    results,
  };

  if (JSON_MODE) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`FlowForge Reliability Suite (${AUDIT_RULES_VERSION})`);
    console.log(`Executed: ${summary.total} | Passed: ${passed} | Failed: ${failed}`);
    console.log("-".repeat(72));
    for (const r of results) {
      const tag = r.status === "PASS" ? "[PASS]" : "[FAIL]";
      console.log(`${tag} ${r.id} (${r.category}) — ${r.description}`);
      if (r.status === "FAIL") {
        console.log(`       ERROR: ${r.error}`);
      }
    }
  }

  process.exit(failed > 0 ? 1 : 0);
}

main();
