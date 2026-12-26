/**
 * FlowForge 确定性图论架构审计与提案否决（Veto）引擎 v3.0
 *
 * 第三轮安全与逻辑加固：
 * 1. P0-1: 业务路径支持操作 ID + 执行主体约束（断开 Write Order 绝不会用 Inventory Update 冒充下单成功）。
 * 2. P0-3: evaluateProposal 比较具体新增严重故障指纹集合（而非仅比总数），且复用缓存前检查反向可达性防造环。
 * 3. ARCH-002: 仅允许 gateway -> auth 的同步 auth_check / sync 边构成有效鉴权（async_pub 无效），防重复路由边。
 * 4. ARCH-005: 按每条直读数据库边独立检测未缓存读路径，不再“一处挂缓存掩盖另一处直读”。
 * 5. 不允许候选图偷偷清空原图的 businessPaths 不变量。
 */

import { NODE_TYPES } from "./presets.js";

export const AUDIT_RULES_VERSION = "flowforge-rules/3.0";

function isSyncEdge(edge) {
  const kind = edge.kind || "sync";
  return kind !== "async_pub" && kind !== "async_sub";
}

function isReadEdge(edge, dstNode) {
  if (edge.kind === "db_read") return true;
  if (edge.kind === "db_write") return false;
  if (dstNode?.type === "database") {
    return /read|get|query|fetch|select|lookup|catalog/i.test(edge.label || "");
  }
  return false;
}

/**
 * 归一化环节点顺序，确保同一环在不同遍历起点下指纹唯一。
 */
function canonicalCycleKey(cycleNodes) {
  const ring = cycleNodes.length > 1 && cycleNodes[0] === cycleNodes[cycleNodes.length - 1]
    ? cycleNodes.slice(0, -1)
    : [...cycleNodes];
  if (!ring.length) return "";
  let minIdx = 0;
  for (let i = 1; i < ring.length; i++) {
    if (ring[i] < ring[minIdx]) minIdx = i;
  }
  const rotated = ring.slice(minIdx).concat(ring.slice(0, minIdx));
  return rotated.join("->");
}

/**
 * 为任意一条审计发现生成确定性唯一指纹，用于精确检测“是否新制造了故障”。
 */
export function findingKey(finding) {
  if (finding.ruleId === "ARCH-003") {
    return `ARCH-003:${canonicalCycleKey(finding.affectedNodes || [])}`;
  }
  const nodesSig = [...(finding.affectedNodes || [])].sort().join(",");
  return `${finding.ruleId}:${nodesSig}`;
}

/**
 * 仅针对同步边执行 DFS 环检测。
 */
export function findSyncCycles(nodes, edges) {
  const adj = new Map();
  for (const n of nodes) adj.set(n.id, []);
  for (const e of edges) {
    if (!isSyncEdge(e)) continue;
    if (adj.has(e.from)) adj.get(e.from).push(e.to);
  }

  const visited = new Set();
  const inStack = new Set();
  const stack = [];
  const cycles = [];
  const seen = new Set();

  function dfs(u) {
    visited.add(u);
    inStack.add(u);
    stack.push(u);

    for (const v of adj.get(u) || []) {
      if (!visited.has(v)) {
        dfs(v);
      } else if (inStack.has(v)) {
        const idx = stack.indexOf(v);
        const cycle = stack.slice(idx).concat(v);
        const sig = canonicalCycleKey(cycle);
        if (!seen.has(sig)) {
          seen.add(sig);
          cycles.push(cycle);
        }
      }
    }

    stack.pop();
    inStack.delete(u);
  }

  for (const n of nodes) {
    if (!visited.has(n.id)) dfs(n.id);
  }
  return cycles;
}

/**
 * BFS 路径查找（仅在声明节点集合内可达）。
 */
function findPath(nodes, edges, fromId, toId, allowAsync = true) {
  const validIds = new Set(nodes.map((n) => n.id));
  if (!validIds.has(fromId) || !validIds.has(toId)) return null;
  if (fromId === toId) return [fromId];
  const adj = new Map();
  for (const e of edges) {
    if (!validIds.has(e.from) || !validIds.has(e.to)) continue;
    if (!allowAsync && !isSyncEdge(e)) continue;
    if (!adj.has(e.from)) adj.set(e.from, []);
    adj.get(e.from).push(e.to);
  }

  const queue = [[fromId]];
  const visited = new Set([fromId]);
  while (queue.length) {
    const path = queue.shift();
    const cur = path[path.length - 1];
    for (const nxt of adj.get(cur) || []) {
      if (nxt === toId) return path.concat(nxt);
      if (!visited.has(nxt)) {
        visited.add(nxt);
        queue.push(path.concat(nxt));
      }
    }
  }
  return null;
}

/**
 * 验证操作级约束：指定执行主体 actor 到 target 的操作 op（严格校验边类型与 op，缺失 op 不放行）。
 */
function verifyRequiredOperation(nodes, edges, req) {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const expectedKind = req.kind || (req.allowCacheHop ? "db_read" : null);

  // 1. 直接边匹配
  const direct = edges.find((e) => {
    if (e.from !== req.actor || e.to !== req.target) return false;
    if (expectedKind && e.kind !== expectedKind) return false;
    if (req.op && e.op !== req.op) return false;
    return true;
  });
  if (direct) return { ok: true, viaPath: [req.actor, req.target] };

  // 2. 若允许经由 Cache 读取（两段边必须全部满足 db_read 语义且严格匹配 req.op）
  if (req.allowCacheHop) {
    for (const e1 of edges) {
      if (e1.from !== req.actor) continue;
      if (e1.kind !== "db_read") continue;
      if (req.op && e1.op !== req.op) continue;
      const mid = nodeMap.get(e1.to);
      if (mid?.type !== "cache") continue;
      const e2 = edges.find(
        (e) =>
          e.from === mid.id &&
          e.to === req.target &&
          e.kind === "db_read" &&
          (!req.op || e.op === req.op)
      );
      if (e2) return { ok: true, viaPath: [req.actor, mid.id, req.target] };
    }
  }
  return {
    ok: false,
    reason: `Missing required operation "${req.op || expectedKind}" (${expectedKind || "any"}) executed by ${req.actor} -> ${req.target}`,
  };
}

/**
 * 验证事件/回调操作（同步同 op 直连，或通过 Queue 节点的 async_pub + async_sub 同 op 严格闭环）。
 */
function verifyEventDelivery(nodes, edges, fromId, toId, eventOp) {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const syncHit = edges.find(
    (e) => e.from === fromId && e.to === toId && isSyncEdge(e) && e.op === eventOp
  );
  if (syncHit) return { ok: true, path: [fromId, toId] };

  for (const pub of edges) {
    if (pub.from !== fromId || pub.kind !== "async_pub" || pub.op !== eventOp) continue;
    const qNode = nodeMap.get(pub.to);
    if (qNode?.type !== "queue") continue;
    const sub = edges.find(
      (s) => s.from === qNode.id && s.to === toId && s.kind === "async_sub" && s.op === eventOp
    );
    if (sub) return { ok: true, path: [fromId, qNode.id, toId] };
  }
  return {
    ok: false,
    reason: `Broken delivery for event "${eventOp}": requires sync edge or async_pub -> queue -> async_sub with op="${eventOp}" from ${fromId} to ${toId}`,
  };
}

/**
 * 验证图是否满足所有声明的关键业务路径不变量（支持操作主体约束与普通可达性两种模式）。
 */
export function verifyBusinessPaths(graph, overrideSpecs = null) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const edges = Array.isArray(graph?.edges) ? graph.edges : [];
  const nodeIds = new Set(nodes.map((n) => n.id));
  const specs = Array.isArray(overrideSpecs) ? overrideSpecs : Array.isArray(graph?.businessPaths) ? graph.businessPaths : [];

  const results = [];
  for (const bp of specs) {
    const missingEndpoints = [bp.from, bp.via, bp.to].filter((id) => id && !nodeIds.has(id));
    if (missingEndpoints.length) {
      results.push({
        ...bp,
        survived: false,
        path: null,
        reason: `Missing required node(s): ${missingEndpoints.join(", ")}`,
      });
      continue;
    }

    // 1. 若定义了操作级主体约束（例如 Order Write 必须由 order_svc 写 primary_db）
    if (bp.requiredOperation) {
      const ingress = bp.via ? findPath(nodes, edges, bp.from, bp.via, bp.allowAsync) : [bp.from];
      if (!ingress) {
        results.push({
          ...bp,
          survived: false,
          path: null,
          reason: `No reachable ingress path from ${bp.from} to ${bp.via}`,
        });
        continue;
      }
      const opCheck = verifyRequiredOperation(nodes, edges, bp.requiredOperation);
      if (!opCheck.ok) {
        results.push({
          ...bp,
          survived: false,
          path: null,
          reason: opCheck.reason,
        });
        continue;
      }
      const fullPath = ingress.concat(opCheck.viaPath.slice(1));
      results.push({
        ...bp,
        survived: true,
        path: fullPath,
        reason: `Operation "${bp.requiredOperation.op}" verified: ${fullPath.join(" -> ")}`,
      });
      continue;
    }

    // 2. 若定义了异步事件/回调 op 约束（严格验证 async_pub -> Queue -> async_sub 且 op 匹配）
    if (bp.requiredEventOp) {
      if (bp.via) {
        const nodeMap = new Map(nodes.map((n) => [n.id, n]));
        const viaNode = nodeMap.get(bp.via);
        const pubEdges = edges.filter(
          (e) => e.to === bp.via && e.kind === "async_pub" && e.op === bp.requiredEventOp
        );
        let pubPath = null;
        for (const pe of pubEdges) {
          const prefix = findPath(nodes, edges, bp.from, pe.from, true);
          if (prefix) {
            pubPath = prefix.concat(bp.via);
            break;
          }
        }
        const sub = edges.find(
          (e) => e.from === bp.via && e.to === bp.to && e.kind === "async_sub" && e.op === bp.requiredEventOp
        );
        const survived = Boolean(viaNode?.type === "queue" && pubPath && sub);
        results.push({
          ...bp,
          survived,
          path: survived ? pubPath.concat(bp.to) : null,
          reason: survived
            ? `Event "${bp.requiredEventOp}" verified: ${pubPath.concat(bp.to).join(" -> ")}`
            : !pubPath
              ? `Missing async_pub with op="${bp.requiredEventOp}" into queue "${bp.via}" from ${bp.from}`
              : `Missing async_sub consumer with op="${bp.requiredEventOp}" from "${bp.via}" to "${bp.to}"`,
        });
      } else {
        const ev = verifyEventDelivery(nodes, edges, bp.from, bp.to, bp.requiredEventOp);
        results.push({
          ...bp,
          survived: ev.ok,
          path: ev.ok ? ev.path : null,
          reason: ev.ok ? `Event "${bp.requiredEventOp}" verified: ${ev.path.join(" -> ")}` : ev.reason,
        });
      }
      continue;
    }

    // 3. 普通自定义图仅承诺图上可达性
    if (bp.via) {
      const firstHalf = findPath(nodes, edges, bp.from, bp.via, bp.allowAsync);
      const secondHalf = findPath(nodes, edges, bp.via, bp.to, bp.allowAsync);
      const survived = Boolean(firstHalf && secondHalf);
      results.push({
        ...bp,
        survived,
        path: survived ? firstHalf.concat(secondHalf.slice(1)) : null,
        reason: survived
          ? `Reachability verified: ${firstHalf.concat(secondHalf.slice(1)).join(" -> ")}`
          : !firstHalf
            ? `No reachable path from ${bp.from} to ${bp.via}`
            : `No reachable path from ${bp.via} to ${bp.to}`,
      });
    } else {
      const path = findPath(nodes, edges, bp.from, bp.to, bp.allowAsync);
      results.push({
        ...bp,
        survived: Boolean(path),
        path,
        reason: path
          ? `Reachability verified: ${path.join(" -> ")}`
          : `No reachable path from ${bp.from} to ${bp.to}`,
      });
    }
  }

  return {
    total: results.length,
    passed: results.filter((r) => r.survived).length,
    broken: results.filter((r) => !r.survived),
    results,
  };
}

/**
 * 基于实际路径与操作语义的确定性架构审计 (v3.0)
 */
export function auditArchitecture(graph, enforcedBusinessPaths = null) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const edges = Array.isArray(graph?.edges) ? graph.edges : [];
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));

  const inDegree = new Map(nodes.map((n) => [n.id, 0]));
  const outDegree = new Map(nodes.map((n) => [n.id, 0]));
  for (const e of edges) {
    if (!nodeMap.has(e.from) || !nodeMap.has(e.to)) continue;
    inDegree.set(e.to, inDegree.get(e.to) + 1);
    outDegree.set(e.from, outDegree.get(e.from) + 1);
  }

  const findings = [];
  let score = 100;

  // ARCH-001: 客户端直接连接数据库
  for (const e of edges) {
    const src = nodeMap.get(e.from);
    const dst = nodeMap.get(e.to);
    if (src?.type === "client" && dst?.type === "database") {
      score -= 25;
      findings.push({
        ruleId: "ARCH-001",
        severity: "critical",
        title: "Direct Client-to-Database Exposure",
        affectedNodes: [src.id, dst.id],
        affectedEdge: e.id,
        detail: `Client "${src.label}" connects directly to database "${dst.label}", bypassing API validation.`,
        remediation: `Remove edge "${src.id} -> ${dst.id}" and route through an authenticated API Gateway.`,
      });
    }
  }

  // ARCH-002: 仅当 gateway -> auth 存在同步鉴权边（auth_check 或 sync）时，该网关才算受鉴权保护
  const authenticatedGateways = new Set();
  for (const e of edges) {
    const src = nodeMap.get(e.from);
    const dst = nodeMap.get(e.to);
    const validAuthKind = e.kind === "auth_check" || e.kind === "sync" || !e.kind;
    if (src?.type === "gateway" && dst?.type === "auth" && validAuthKind) {
      authenticatedGateways.add(src.id);
    }
  }

  const clients = nodes.filter((n) => n.type === "client");
  const bypassedEdges = [];
  const unauthedGateways = new Set();

  for (const c of clients) {
    const cEdges = edges.filter((e) => e.from === c.id);
    for (const e of cEdges) {
      const dst = nodeMap.get(e.to);
      if (!dst || dst.type === "database") continue;
      if (dst.type !== "gateway") {
        bypassedEdges.push(e);
      } else if (!authenticatedGateways.has(dst.id)) {
        unauthedGateways.add(dst.id);
      }
    }
  }

  if (bypassedEdges.length > 0 || unauthedGateways.size > 0) {
    score -= 20;
    const affected = new Set();
    for (const e of bypassedEdges) {
      affected.add(e.from);
      affected.add(e.to);
    }
    for (const gid of unauthedGateways) affected.add(gid);

    const reasons = [];
    if (bypassedEdges.length) {
      reasons.push(`bypassed edges: ${bypassedEdges.map((e) => `${e.from}->${e.to}`).join(", ")}`);
    }
    if (unauthedGateways.size) {
      reasons.push(`gateways missing sync auth_check to Auth/IAM: ${[...unauthedGateways].join(", ")}`);
    }
    findings.push({
      ruleId: "ARCH-002",
      severity: "critical",
      title: "Unprotected Client Ingress Path",
      affectedNodes: [...affected],
      affectedEdge: bypassedEdges[0]?.id,
      detail: `Active ingress path is unprotected (${reasons.join("; ")}).`,
      remediation: "Route every client edge through an API Gateway connected via sync auth_check to Auth / IAM.",
    });
  }

  // ARCH-003: 同步依赖循环检测
  const syncCycles = findSyncCycles(nodes, edges);
  for (const cyc of syncCycles) {
    score -= 20;
    const labels = cyc.map((id) => nodeMap.get(id)?.label || id).join(" -> ");
    findings.push({
      ruleId: "ARCH-003",
      severity: "critical",
      title: "Synchronous Circular Dependency",
      affectedNodes: cyc.slice(0, -1),
      detail: `Synchronous cycle detected: ${labels}.`,
      remediation: "Break the back-edge with async_pub -> Message Queue -> async_sub while preserving event delivery.",
    });
  }

  // ARCH-004: 高扇入单点故障
  for (const n of nodes) {
    const deg = inDegree.get(n.id) || 0;
    const reps = Number(n.replicas ?? 1);
    if (deg >= 2 && reps < 2 && n.type !== "client") {
      score -= 12;
      findings.push({
        ruleId: "ARCH-004",
        severity: "warning",
        title: `Single Point of Failure: ${n.label}`,
        affectedNodes: [n.id],
        detail: `"${n.label}" (${n.type}) serves ${deg} incoming edges with replicas=${reps}.`,
        remediation: `Scale "${n.id}" to replicas >= 2.`,
      });
    }
  }

  // ARCH-005: 按每条直读数据库的非缓存读边独立检测未缓存读热点
  for (const n of nodes) {
    if (n.type !== "database") continue;
    const incomingEdges = edges.filter((e) => e.to === n.id);
    if (incomingEdges.length < 2) continue;
    const uncachedReadEdges = incomingEdges.filter((e) => {
      const src = nodeMap.get(e.from);
      return src && src.type !== "cache" && src.type !== "client" && isReadEdge(e, n);
    });
    for (const re of uncachedReadEdges) {
      score -= 10;
      findings.push({
        ruleId: "ARCH-005",
        severity: "warning",
        title: `Uncached Read Path: ${re.from} -> ${n.id}`,
        affectedNodes: [re.from, n.id],
        affectedEdge: re.id,
        detail: `Direct read edge "${re.from} -> ${n.id}" hits shared database "${n.label}" without passing through a Cache.`,
        remediation: `Insert a Cache node on read path ${re.from} -> ${n.id}.`,
      });
    }
  }

  // ARCH-006: 孤立节点
  for (const n of nodes) {
    if ((inDegree.get(n.id) || 0) === 0 && (outDegree.get(n.id) || 0) === 0) {
      score -= 5;
      findings.push({
        ruleId: "ARCH-006",
        severity: "info",
        title: `Disconnected / Draft Node: ${n.label}`,
        affectedNodes: [n.id],
        detail: `"${n.label}" (${n.type}) has no edges.`,
        remediation: `Wire "${n.id}" into the topology or remove unused infrastructure.`,
      });
    }
  }

  // PATH-001: 业务路径与操作主体约束验证
  const businessPaths = verifyBusinessPaths(graph, enforcedBusinessPaths);
  if (businessPaths.broken.length > 0) {
    score -= 25 * businessPaths.broken.length;
    for (const bp of businessPaths.broken) {
      findings.push({
        ruleId: "PATH-001",
        severity: "critical",
        title: `Broken Business Path: ${bp.name}`,
        affectedNodes: [bp.from, bp.via, bp.to].filter(Boolean),
        detail: bp.reason,
        remediation: `Restore valid operation/path for "${bp.name}".`,
      });
    }
  }

  score = Math.max(0, Math.min(100, score));
  const grade = score >= 90 ? "A" : score >= 75 ? "B" : score >= 55 ? "C" : "D";

  return {
    rulesVersion: AUDIT_RULES_VERSION,
    score,
    grade,
    nodeCount: nodes.length,
    edgeCount: edges.length,
    criticalCount: findings.filter((f) => f.severity === "critical").length,
    warningCount: findings.filter((f) => f.severity === "warning").length,
    infoCount: findings.filter((f) => f.severity === "info").length,
    businessPaths,
    findings,
    auditedAt: new Date().toISOString(),
  };
}

/**
 * 提案审查与否决闸门（Proposal Gate v3.0）：
 * - 强制使用修改前保存的原始 businessPaths 评估候选图（防止清空不变量绕过）；
 * - 比较具体严重故障指纹集合，只要出现任何新增严重故障（哪怕总数下降）即立刻 VETOED！
 */
export function evaluateProposal(currentGraph, candidateGraph, summary = "") {
  const lockedPaths = Array.isArray(currentGraph?.businessPaths) ? currentGraph.businessPaths : [];
  const before = auditArchitecture(currentGraph, lockedPaths);
  const after = auditArchitecture(candidateGraph, lockedPaths);
  const vetoReasons = [];

  if (after.businessPaths.broken.length > 0) {
    for (const bp of after.businessPaths.broken) {
      vetoReasons.push(`Business path broken: "${bp.name}" (${bp.reason})`);
    }
  }

  // P0-3 修复：精确对比严重故障指纹集合，防止用消掉旧告警掩盖新制造的严重故障
  const beforeCritKeys = new Set(before.findings.filter((f) => f.severity === "critical").map(findingKey));
  const newCriticals = after.findings.filter(
    (f) => f.severity === "critical" && f.ruleId !== "PATH-001" && !beforeCritKeys.has(findingKey(f))
  );
  for (const nf of newCriticals) {
    vetoReasons.push(`Introduced new critical flaw: ${nf.ruleId} (${nf.title})`);
  }

  if (after.score < before.score) {
    vetoReasons.push(`Architecture health score regressed from ${before.score} to ${after.score}.`);
  }

  const verdict = vetoReasons.length === 0 ? "APPROVED" : "VETOED";
  return {
    verdict,
    summary,
    beforeScore: before.score,
    afterScore: after.score,
    beforeCritical: before.criticalCount,
    afterCritical: after.criticalCount,
    newCriticals,
    vetoReasons,
    brokenPaths: after.businessPaths.broken,
    afterAudit: after,
    candidateGraph,
  };
}

/**
 * 构造“漏掉队列消费者”的测试反例（仅当当前图存在同步环时适用）。
 */
export function buildFlawedAsyncProposal(graph) {
  const cycles = findSyncCycles(graph.nodes || [], graph.edges || []);
  if (!cycles.length || cycles[0].length < 3) {
    return { applicable: false, reason: "Current diagram has no synchronous cycle for the broken-consumer veto demo." };
  }
  const next = {
    presetId: graph.presetId,
    title: graph.title,
    businessPaths: (graph.businessPaths || []).map((bp) => ({ ...bp })),
    nodes: graph.nodes.map((n) => ({ ...n })),
    edges: graph.edges.map((e) => ({ ...e })),
  };
  let mq = next.nodes.find((n) => n.type === "queue");
  if (!mq) {
    mq = { id: "event_bus", label: "Async Event Queue", type: "queue", replicas: 2, x: 540, y: 340 };
    next.nodes.push(mq);
  }
  const lastFrom = cycles[0][cycles[0].length - 2];
  const lastTo = cycles[0][cycles[0].length - 1];
  const idx = next.edges.findIndex((e) => e.from === lastFrom && e.to === lastTo && isSyncEdge(e));
  if (idx >= 0) {
    const origOp = next.edges[idx].op;
    next.edges.splice(idx, 1);
    next.edges.push({
      id: `e_flawed_pub_${lastFrom}`,
      from: lastFrom,
      to: mq.id,
      label: "Publish Event (No Consumer!)",
      kind: "async_pub",
      op: origOp,
    });
  }
  const evaluated = evaluateProposal(
    graph,
    autoLayoutGraph(next),
    "Test Case Draft: Replace sync back-edge with Async Event Queue, omitting consumer subscription."
  );
  return { applicable: true, ...evaluated };
}

/**
 * 构建安全加固补丁：
 * - 复用已有 Cache 前检查反向可达性，避免制造新同步环；
 * - 路由客户端通过网关时检查去重，不生成重复边；
 * - 保留原边 op 属性；保留用户未接线草稿节点。
 */
export function buildResiliencePatch(graph) {
  const next = {
    presetId: graph.presetId,
    title: graph.title,
    businessPaths: (graph.businessPaths || []).map((bp) => ({
      ...bp,
      requiredOperation: bp.requiredOperation ? { ...bp.requiredOperation } : undefined,
    })),
    nodes: graph.nodes.map((n) => ({ ...n })),
    edges: graph.edges.map((e) => ({ ...e })),
  };
  const actionsTaken = [];
  const nodeMap = () => new Map(next.nodes.map((n) => [n.id, n]));

  // 1. 移除客户端直连数据库边
  next.edges = next.edges.filter((e) => {
    const map = nodeMap();
    const unsafe = map.get(e.from)?.type === "client" && map.get(e.to)?.type === "database";
    if (unsafe) actionsTaken.push(`Removed direct client-to-DB edge ${e.from} -> ${e.to}`);
    return !unsafe;
  });

  // 2. 为绕过网关的客户端路径接入 API Gateway + 正向 sync auth_check
  const clients = next.nodes.filter((n) => n.type === "client");
  if (clients.length > 0) {
    let gw = next.nodes.find((n) => n.type === "gateway");
    if (!gw) {
      gw = { id: "api_gateway", label: "Edge API Gateway", type: "gateway", replicas: 2, x: 225, y: 195 };
      next.nodes.push(gw);
      actionsTaken.push("Added Edge API Gateway (replicas=2)");
    }
    let auth = next.nodes.find((n) => n.type === "auth");
    if (!auth) {
      auth = { id: "auth_iam", label: "OAuth2 / IAM", type: "auth", replicas: 2, x: 225, y: 65 };
      next.nodes.push(auth);
      actionsTaken.push("Added OAuth2 / IAM verifier (replicas=2)");
    }
    const hasValidAuth = next.edges.some(
      (e) => e.from === gw.id && e.to === auth.id && (e.kind === "auth_check" || e.kind === "sync" || !e.kind)
    );
    if (!hasValidAuth) {
      next.edges.push({ id: "e_gw_auth", from: gw.id, to: auth.id, label: "Verify Token", kind: "auth_check", op: "auth_verify" });
      actionsTaken.push(`Wired ${gw.id} -> ${auth.id} (auth_check)`);
    }
    for (const c of clients) {
      const directSvcEdges = next.edges.filter((e) => e.from === c.id && e.to !== gw.id);
      if (directSvcEdges.length > 0) {
        const toRemove = new Set();
        for (const e of directSvcEdges) {
          const alreadyFromGw = next.edges.some((x) => x.from === gw.id && x.to === e.to && x !== e);
          if (alreadyFromGw) {
            toRemove.add(e.id);
          } else {
            e.from = gw.id;
          }
        }
        if (toRemove.size) {
          next.edges = next.edges.filter((e) => !toRemove.has(e.id));
        }
        if (!next.edges.some((e) => e.from === c.id && e.to === gw.id)) {
          next.edges.push({ id: `e_${c.id}_gw`, from: c.id, to: gw.id, label: "TLS / Rate-Limited", kind: "sync" });
        }
        actionsTaken.push(`Routed ${c.id} traffic through ${gw.id}`);
      }
    }
  }

  // 3. 用“异步发布 + 异步消费回传（保留 op）”打破同步环
  const syncCycles = findSyncCycles(next.nodes, next.edges);
  if (syncCycles.length > 0) {
    let mq = next.nodes.find((n) => n.type === "queue");
    if (!mq) {
      mq = { id: "event_bus", label: "Async Event Queue", type: "queue", replicas: 2, x: 540, y: 340 };
      next.nodes.push(mq);
      actionsTaken.push("Added Async Event Queue (replicas=2)");
    }
    for (const cyc of syncCycles) {
      if (cyc.length >= 3) {
        const lastFrom = cyc[cyc.length - 2];
        const lastTo = cyc[cyc.length - 1];
        const idx = next.edges.findIndex((e) => e.from === lastFrom && e.to === lastTo && isSyncEdge(e));
        if (idx >= 0) {
          const origOp = next.edges[idx].op;
          next.edges.splice(idx, 1);
          next.edges.push({
            id: `e_pub_${lastFrom}_${mq.id}`,
            from: lastFrom,
            to: mq.id,
            label: "Publish Result Event",
            kind: "async_pub",
            op: origOp,
          });
          next.edges.push({
            id: `e_sub_${mq.id}_${lastTo}`,
            from: mq.id,
            to: lastTo,
            label: "Consume Result Event",
            kind: "async_sub",
            op: origOp,
          });
          actionsTaken.push(`Decoupled sync cycle ${lastFrom} -> ${lastTo} via ${mq.id} with consumer delivery`);
        }
      }
    }
  }

  // 4. 对所有未缓存读路径插入安全 Cache（复用前检查是否会导致反向同步环！）
  const midAudit = auditArchitecture(next, graph.businessPaths);
  const hotspots = midAudit.findings.filter((f) => f.ruleId === "ARCH-005");
  for (const hotspot of hotspots) {
    const readerId = hotspot.affectedNodes[0];
    const dbId = hotspot.affectedNodes[1];
    const readEdgeIdx = next.edges.findIndex((e) => e.from === readerId && e.to === dbId);
    if (readEdgeIdx < 0) continue;

    // 寻找不会形成同步环的已有 Cache，否则创建新 Cache
    let cache = next.nodes.find(
      (n) => n.type === "cache" && !findPath(next.nodes, next.edges, n.id, readerId, false)
    );
    if (!cache) {
      let cid = "redis_cache";
      let suffix = 2;
      while (next.nodes.some((n) => n.id === cid)) {
        cid = `redis_cache_${suffix++}`;
      }
      cache = { id: cid, label: "Redis Read Cache", type: "cache", replicas: 2, x: 560, y: 420 };
      next.nodes.push(cache);
      actionsTaken.push(`Added safe ${cache.id} (replicas=2)`);
    }
    const orig = next.edges[readEdgeIdx];
    next.edges.splice(readEdgeIdx, 1);
    next.edges.push({
      id: `e_${readerId}_${cache.id}`,
      from: readerId,
      to: cache.id,
      label: orig.label || "Cache Read",
      kind: "db_read",
      op: orig.op,
    });
    if (!next.edges.some((e) => e.from === cache.id && e.to === dbId)) {
      next.edges.push({
        id: `e_${cache.id}_${dbId}`,
        from: cache.id,
        to: dbId,
        label: "Cache Miss Read",
        kind: "db_read",
        op: orig.op,
      });
    }
    actionsTaken.push(`Inserted ${cache.id} on read path ${readerId} -> ${dbId}`);
  }

  // 5. 扩容高扇入单点节点（保留用户草稿节点不误删）
  const preScaleAudit = auditArchitecture(next, graph.businessPaths);
  for (const f of preScaleAudit.findings) {
    if (f.ruleId === "ARCH-004") {
      for (const nid of f.affectedNodes) {
        const node = next.nodes.find((n) => n.id === nid);
        if (node && Number(node.replicas ?? 1) < 2) {
          node.replicas = 2;
          actionsTaken.push(`Scaled ${node.label} replicas 1 -> 2`);
        }
      }
    }
  }

  const proposal = evaluateProposal(
    graph,
    autoLayoutGraph(next),
    actionsTaken.length ? actionsTaken.join("; ") : "No automated patch actions available."
  );

  return {
    ...proposal,
    patchedGraph: proposal.candidateGraph,
    actionsTaken,
  };
}

export function autoLayoutGraph(graph) {
  const layers = [[], [], [], [], []];
  for (const n of graph.nodes) {
    const layer = NODE_TYPES[n.type]?.layer ?? 2;
    layers[layer].push(n);
  }
  const colX = [52, 240, 445, 650, 835];
  const rowGap = 112;
  const startY = 64;

  layers.forEach((group, colIdx) => {
    const offset = group.length === 1 ? 135 : group.length === 2 ? 75 : 0;
    group.forEach((node, rowIdx) => {
      node.x = colX[colIdx];
      node.y = startY + offset + rowIdx * rowGap;
    });
  });

  return graph;
}

export function exportMermaid(graph) {
  const lines = ["flowchart LR"];
  for (const n of graph.nodes || []) {
    const safeId = n.id.replace(/[^a-zA-Z0-9_]/g, "_");
    const rep = Number(n.replicas ?? 1) > 1 ? ` x${n.replicas}` : "";
    const text = `${n.label}${rep}`.replace(/"/g, "'");
    if (n.type === "database") lines.push(`  ${safeId}[("${text}")]`);
    else if (n.type === "queue" || n.type === "cache") lines.push(`  ${safeId}{{"${text}"}}`);
    else if (n.type === "auth" || n.type === "gateway") lines.push(`  ${safeId}["${text}"]`);
    else lines.push(`  ${safeId}("${text}")`);
  }
  for (const e of graph.edges || []) {
    const from = e.from.replace(/[^a-zA-Z0-9_]/g, "_");
    const to = e.to.replace(/[^a-zA-Z0-9_]/g, "_");
    const label = (e.label || "").replace(/"/g, "'");
    const arrow = isSyncEdge(e) ? "-->" : "-.->";
    if (label) lines.push(`  ${from} ${arrow}|"${label}"| ${to}`);
    else lines.push(`  ${from} ${arrow} ${to}`);
  }
  return lines.join("\n");
}

export async function computeAuditReceipt(graph, audit, { minimal = false } = {}) {
  const canonicalInput = {
    rulesVersion: audit.rulesVersion || AUDIT_RULES_VERSION,
    nodes: (graph.nodes || []).map((n) => ({ id: n.id, type: n.type, replicas: Number(n.replicas ?? 1) })),
    edges: (graph.edges || []).map((e) =>
      minimal
        ? { from: e.from, to: e.to, kind: e.kind || "sync" }
        : { from: e.from, to: e.to, kind: e.kind || "sync", op: e.op || "", label: e.label || "" }
    ),
    score: audit.score,
    grade: audit.grade,
    businessPaths: (audit.businessPaths?.results || []).map((r) => `${r.id}:${r.survived}`),
    findings: (audit.findings || []).map((f) => `${f.ruleId}:${f.severity}:${(f.affectedNodes || []).join(",")}`),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(canonicalInput));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return {
    algorithm: "SHA-256",
    rulesVersion: canonicalInput.rulesVersion,
    sha256: hex,
    shortHash: hex.slice(0, 16),
    score: audit.score,
    grade: audit.grade,
    ...(minimal ? {} : { inputSnapshot: canonicalInput }),
    issuedAt: new Date().toISOString(),
  };
}
