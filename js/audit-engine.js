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

export const AUDIT_RULES_VERSION = "flowforge-rules/3.2";

/**
 * 统一解析业务路径的 allowAsync 有效值（审计、回执快照与跨站桥共用，杜绝缺省值漂移）：
 * - 显式传入布尔值时严格按该值生效；
 * - 未传入时：事件路径（requiredEventOp）缺省 true，普通路径与操作路径（requiredOperation）缺省 false。
 */
export function resolveAllowAsync(bp) {
  if (bp?.allowAsync !== undefined) return Boolean(bp.allowAsync);
  return Boolean(bp?.requiredEventOp);
}

/**
 * 统一根据 businessPaths 实际约束计算验证等级（站内预设与匿名跨站共用，绝不硬编码）。
 * - rules_only: 无业务路径声明
 * - topology_only: 所有路径仅检查连通性
 * - operation_semantic: 所有路径均含 requiredOperation 或 requiredEventOp
 * - mixed: 同时包含操作/事件约束路径与纯拓扑路径
 */
export function computeVerificationLevel(businessPaths) {
  const specs = Array.isArray(businessPaths) ? businessPaths : [];
  if (specs.length === 0) return "rules_only";
  const semanticCount = specs.filter((bp) => Boolean(bp?.requiredOperation || bp?.requiredEventOp)).length;
  if (semanticCount === 0) return "topology_only";
  if (semanticCount === specs.length) return "operation_semantic";
  return "mixed";
}

function isSyncEdge(edge) {
  const kind = edge.kind || "sync";
  return kind !== "async_pub" && kind !== "async_sub";
}

/**
 * 业务路径边语义校验（与同步环检测 isSyncEdge 解耦）：
 * - auth_check 仅用于鉴权，不可充当业务请求入口或事件回传；
 * - db_read / db_write 仅可指向 database / cache，且不可用于纯服务入口段（serviceOnly）；
 * - async_pub 仅可指向 queue，async_sub 仅可来自 queue（且需 allowAsync=true）。
 */
function isValidBusinessEdge(edge, srcNode, dstNode, { allowAsync = true, serviceOnly = false } = {}) {
  if (!srcNode || !dstNode) return false;
  const kind = edge.kind || "sync";

  if (kind === "auth_check") return false;

  if (kind === "async_pub") {
    return Boolean(allowAsync && dstNode.type === "queue");
  }
  if (kind === "async_sub") {
    return Boolean(allowAsync && srcNode.type === "queue");
  }
  if (kind === "db_read" || kind === "db_write") {
    if (serviceOnly) return false;
    return dstNode.type === "database" || dstNode.type === "cache";
  }
  if (kind === "sync") {
    if (serviceOnly) {
      return dstNode.type !== "database" && dstNode.type !== "cache" && dstNode.type !== "queue";
    }
    return dstNode.type !== "queue";
  }
  return false;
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
 * 广义同步可达性 BFS（仅用于防同步环检测，与业务语义校验解耦）。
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
 * 业务语义路径查找：严格校验每一跳的边类型与端点角色，若仅存在非法类型边则指出第一条不合规步骤。
 */
function findBusinessPath(nodes, edges, fromId, toId, { allowAsync = true, serviceOnly = false } = {}) {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  if (!nodeMap.has(fromId) || !nodeMap.has(toId)) return { ok: false, path: null, invalidEdge: null };
  if (fromId === toId) return { ok: true, path: [fromId], invalidEdge: null };

  const adj = new Map();
  for (const e of edges) {
    const src = nodeMap.get(e.from);
    const dst = nodeMap.get(e.to);
    if (!isValidBusinessEdge(e, src, dst, { allowAsync, serviceOnly })) continue;
    if (!adj.has(e.from)) adj.set(e.from, []);
    adj.get(e.from).push(e.to);
  }

  const queue = [[fromId]];
  const visited = new Set([fromId]);
  while (queue.length) {
    const path = queue.shift();
    const cur = path[path.length - 1];
    for (const nxt of adj.get(cur) || []) {
      if (nxt === toId) return { ok: true, path: path.concat(nxt), invalidEdge: null };
      if (!visited.has(nxt)) {
        visited.add(nxt);
        queue.push(path.concat(nxt));
      }
    }
  }

  // 诊断：若忽略边语义时图上连通，找出第一条不合规的边用于明确报错
  const rawPath = findPath(nodes, edges, fromId, toId, true);
  let invalidEdge = null;
  if (rawPath && rawPath.length >= 2) {
    for (let i = 0; i < rawPath.length - 1; i++) {
      const u = rawPath[i];
      const v = rawPath[i + 1];
      const src = nodeMap.get(u);
      const dst = nodeMap.get(v);
      const segEdges = edges.filter((e) => e.from === u && e.to === v);
      const hasValid = segEdges.some((e) => isValidBusinessEdge(e, src, dst, { allowAsync, serviceOnly }));
      if (!hasValid && segEdges[0]) {
        invalidEdge = segEdges[0];
        break;
      }
    }
  }
  return { ok: false, path: null, invalidEdge };
}

/**
 * 验证操作级约束：指定执行主体 actor 到 target 的操作 op。
 * - 严格校验边类型、op 与端点角色（例如 db_write/db_read 目标必须为 database 或 cache，不能是 service）；
 * - 仅当有效操作类型为 db_read 时才允许 allowCacheHop，严禁两次缓存读取冒充 db_write。
 */
function verifyRequiredOperation(nodes, edges, req, allowAsync = false) {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const actorNode = nodeMap.get(req.actor);
  const targetNode = nodeMap.get(req.target);
  if (!actorNode || !targetNode) {
    return {
      ok: false,
      reason: `Missing required operation node(s): ${[!actorNode && req.actor, !targetNode && req.target].filter(Boolean).join(", ")}`,
    };
  }

  const expectedKind = req.kind || (req.allowCacheHop ? "db_read" : null);

  if (req.allowCacheHop && expectedKind !== "db_read") {
    return {
      ok: false,
      reason: `Invalid operation constraint: allowCacheHop is only valid for db_read operations, not "${expectedKind}".`,
    };
  }

  if (!allowAsync && (expectedKind === "async_pub" || expectedKind === "async_sub")) {
    return {
      ok: false,
      reason: `Async operation kind "${expectedKind}" is disallowed when allowAsync=false.`,
    };
  }

  // 1. 直接边匹配（同时校验端点角色、边类型与当前路径的 allowAsync 限制）
  const matchingDirectEdges = edges.filter((e) => {
    if (e.from !== req.actor || e.to !== req.target) return false;
    if (expectedKind && e.kind !== expectedKind) return false;
    if (req.op && e.op !== req.op) return false;
    return true;
  });
  for (const e of matchingDirectEdges) {
    if (isValidBusinessEdge(e, actorNode, targetNode, { allowAsync, serviceOnly: false })) {
      return { ok: true, viaPath: [req.actor, req.target] };
    }
    if (!allowAsync && (e.kind === "async_pub" || e.kind === "async_sub")) {
      return {
        ok: false,
        reason: `Async edge "${e.kind}" on ${req.actor} -> ${req.target} is disallowed when allowAsync=false.`,
      };
    }
    return {
      ok: false,
      reason: `Invalid endpoint role for "${e.kind || "sync"}" on ${req.actor} (${actorNode.type}) -> ${req.target} (${targetNode.type}): ${e.kind === "db_read" || e.kind === "db_write" ? "target must be database or cache" : "incompatible node types"}.`,
    };
  }

  // 2. 若允许经由 Cache 读取（仅当 expectedKind === "db_read" 时允许，两段边均校验端点角色与 op）
  if (req.allowCacheHop && expectedKind === "db_read") {
    if (targetNode.type !== "database" && targetNode.type !== "cache") {
      return {
        ok: false,
        reason: `Invalid target role "${targetNode.type}" for db_read cache hop to ${req.target}: expected database or cache.`,
      };
    }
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
 * 验证事件/回调操作：
 * - 同步分支：严格要求 sync 边且 op 匹配（严禁 auth_check / db_read / db_write 冒充）；
 * - 异步分支：仅当 allowAsync !== false 时，允许经由 Queue 节点的 async_pub + async_sub 同 op 闭环。
 */
function verifyEventDelivery(nodes, edges, fromId, toId, eventOp, allowAsync = true) {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const syncHit = edges.find(
    (e) => e.from === fromId && e.to === toId && (e.kind || "sync") === "sync" && e.op === eventOp
  );
  if (syncHit) return { ok: true, path: [fromId, toId] };

  let foundAsyncChain = null;
  for (const pub of edges) {
    if (pub.from !== fromId || pub.kind !== "async_pub" || pub.op !== eventOp) continue;
    const qNode = nodeMap.get(pub.to);
    if (qNode?.type !== "queue") continue;
    const sub = edges.find(
      (s) => s.from === qNode.id && s.to === toId && s.kind === "async_sub" && s.op === eventOp
    );
    if (sub) {
      foundAsyncChain = [fromId, qNode.id, toId];
      break;
    }
  }

  if (foundAsyncChain) {
    if (!allowAsync) {
      return {
        ok: false,
        reason: `Async queue delivery (${foundAsyncChain.join(" -> ")}) is disallowed when allowAsync=false for event "${eventOp}"; requires direct sync delivery.`,
      };
    }
    return { ok: true, path: foundAsyncChain };
  }

  const mismatchedEdge = edges.find((e) => e.from === fromId && e.to === toId && e.op === eventOp);
  if (mismatchedEdge) {
    return {
      ok: false,
      reason: `Invalid edge kind "${mismatchedEdge.kind || "sync"}" on ${fromId} -> ${toId} for event "${eventOp}": requires sync${allowAsync ? " or async_pub -> queue -> async_sub" : ""}.`,
    };
  }
  return {
    ok: false,
    reason: allowAsync
      ? `Broken delivery for event "${eventOp}": requires sync edge or async_pub -> queue -> async_sub with op="${eventOp}" from ${fromId} to ${toId}`
      : `Broken sync delivery for event "${eventOp}": allowAsync=false requires a direct sync edge with op="${eventOp}" from ${fromId} to ${toId}`,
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

    // 1. 若定义了操作级主体约束：严格验证 from -> (可选 via) -> actor -> target -> to 属于同一条真实连通路径
    if (bp.requiredOperation) {
      const req = bp.requiredOperation;
      const allowAsync = resolveAllowAsync(bp);
      let ingressPath = null;
      let ingressBad = null;
      let ingressFailMsg = "";

      if (bp.via && bp.via !== req.actor) {
        const leg1 = findBusinessPath(nodes, edges, bp.from, bp.via, { allowAsync, serviceOnly: true });
        if (!leg1.ok) {
          ingressBad = leg1.invalidEdge;
          ingressFailMsg = `No valid service ingress path from ${bp.from} to ${bp.via}`;
        } else {
          const leg2 = findBusinessPath(nodes, edges, bp.via, req.actor, { allowAsync, serviceOnly: true });
          if (!leg2.ok) {
            ingressBad = leg2.invalidEdge;
            ingressFailMsg = `No valid service path from via "${bp.via}" to operation actor "${req.actor}"`;
          } else {
            ingressPath = leg1.path.concat(leg2.path.slice(1));
          }
        }
      } else {
        const leg = findBusinessPath(nodes, edges, bp.from, req.actor, { allowAsync, serviceOnly: true });
        if (!leg.ok) {
          ingressBad = leg.invalidEdge;
          ingressFailMsg = `No valid service ingress path from ${bp.from} to operation actor "${req.actor}"`;
        } else {
          ingressPath = leg.path;
        }
      }

      if (!ingressPath) {
        results.push({
          ...bp,
          survived: false,
          path: null,
          reason: ingressBad
            ? `Invalid service ingress edge ${ingressBad.from} -> ${ingressBad.to} (kind="${ingressBad.kind || "sync"}"): expected sync service call to reach ${req.actor}.`
            : ingressFailMsg,
        });
        continue;
      }

      const opCheck = verifyRequiredOperation(nodes, edges, req, allowAsync);
      if (!opCheck.ok) {
        results.push({
          ...bp,
          survived: false,
          path: null,
          reason: opCheck.reason,
        });
        continue;
      }

      let egressPath = [req.target];
      if (req.target !== bp.to) {
        const tail = findBusinessPath(nodes, edges, req.target, bp.to, { allowAsync, serviceOnly: false });
        if (!tail.ok) {
          results.push({
            ...bp,
            survived: false,
            path: null,
            reason: tail.invalidEdge
              ? `Invalid edge ${tail.invalidEdge.from} -> ${tail.invalidEdge.to} (kind="${tail.invalidEdge.kind || "sync"}") between operation target "${req.target}" and declared endpoint "${bp.to}".`
              : `Operation target "${req.target}" does not reach declared endpoint "${bp.to}".`,
          });
          continue;
        }
        egressPath = tail.path;
      }

      const fullPath = ingressPath.concat(opCheck.viaPath.slice(1)).concat(egressPath.slice(1));
      results.push({
        ...bp,
        survived: true,
        path: fullPath,
        reason: `Operation "${req.op}" verified: ${fullPath.join(" -> ")}`,
      });
      continue;
    }

    // 2. 若定义了异步事件/回调 op 约束（严格尊重 allowAsync：显式 false 时禁止异步队列满足）
    if (bp.requiredEventOp) {
      const allowAsync = resolveAllowAsync(bp);
      if (bp.via) {
        if (!allowAsync) {
          results.push({
            ...bp,
            survived: false,
            path: null,
            reason: `Async queue delivery via "${bp.via}" is disallowed when allowAsync=false for event "${bp.requiredEventOp}".`,
          });
          continue;
        }
        const nodeMap = new Map(nodes.map((n) => [n.id, n]));
        const viaNode = nodeMap.get(bp.via);
        const pubEdges = edges.filter(
          (e) => e.to === bp.via && e.kind === "async_pub" && e.op === bp.requiredEventOp
        );
        let pubPath = null;
        let prefixInvalidEdge = null;
        for (const pe of pubEdges) {
          const prefixRes = findBusinessPath(nodes, edges, bp.from, pe.from, { allowAsync: true, serviceOnly: true });
          if (prefixRes.ok) {
            pubPath = prefixRes.path.concat(bp.via);
            break;
          }
          if (!prefixInvalidEdge && prefixRes.invalidEdge) {
            prefixInvalidEdge = prefixRes.invalidEdge;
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
              ? prefixInvalidEdge
                ? `Invalid ingress edge ${prefixInvalidEdge.from} -> ${prefixInvalidEdge.to} (kind="${prefixInvalidEdge.kind || "sync"}") before async_pub "${bp.requiredEventOp}" into "${bp.via}".`
                : `Missing async_pub with op="${bp.requiredEventOp}" into queue "${bp.via}" from ${bp.from}`
              : `Missing async_sub consumer with op="${bp.requiredEventOp}" from "${bp.via}" to "${bp.to}"`,
        });
      } else {
        const ev = verifyEventDelivery(nodes, edges, bp.from, bp.to, bp.requiredEventOp, allowAsync);
        results.push({
          ...bp,
          survived: ev.ok,
          path: ev.ok ? ev.path : null,
          reason: ev.ok ? `Event "${bp.requiredEventOp}" verified: ${ev.path.join(" -> ")}` : ev.reason,
        });
      }
      continue;
    }

    // 3. 普通业务路径与匿名拓扑可达性（校验边类型与端点角色，防 auth_check / 错误 db_write 冒充）
    if (bp.via) {
      const firstRes = findBusinessPath(nodes, edges, bp.from, bp.via, { allowAsync: Boolean(bp.allowAsync), serviceOnly: false });
      const secondRes = findBusinessPath(nodes, edges, bp.via, bp.to, { allowAsync: Boolean(bp.allowAsync), serviceOnly: false });
      const survived = Boolean(firstRes.ok && secondRes.ok);
      const bad = !firstRes.ok ? firstRes.invalidEdge : !secondRes.ok ? secondRes.invalidEdge : null;
      results.push({
        ...bp,
        survived,
        path: survived ? firstRes.path.concat(secondRes.path.slice(1)) : null,
        reason: survived
          ? `Reachability verified: ${firstRes.path.concat(secondRes.path.slice(1)).join(" -> ")}`
          : bad
            ? `Invalid edge ${bad.from} -> ${bad.to} (kind="${bad.kind || "sync"}") on path ${bp.from} -> ${bp.via} -> ${bp.to}.`
            : !firstRes.ok
              ? `No valid path from ${bp.from} to ${bp.via}`
              : `No valid path from ${bp.via} to ${bp.to}`,
      });
    } else {
      const pathRes = findBusinessPath(nodes, edges, bp.from, bp.to, { allowAsync: Boolean(bp.allowAsync), serviceOnly: false });
      const bad = !pathRes.ok ? pathRes.invalidEdge : null;
      results.push({
        ...bp,
        survived: pathRes.ok,
        path: pathRes.path,
        reason: pathRes.ok
          ? `Reachability verified: ${pathRes.path.join(" -> ")}`
          : bad
            ? `Invalid edge ${bad.from} -> ${bad.to} (kind="${bad.kind || "sync"}") on path ${bp.from} -> ${bp.to}.`
            : `No valid path from ${bp.from} to ${bp.to}`,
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
 * 构造“漏掉队列消费者”的测试反例：
 * 1. 若存在同步环（如 fragile-shop），用 async_pub 拆环但故意省略 async_sub 消费者；
 * 2. 若无同步环但存在 async_sub 消费边（如 ai-rag-platform / realtime-payments），移除该消费者边构造断链反例；
 * 3. 若均无（如 minimal-saas），返回 applicable: false 并建议切回 fragile-shop。
 */
export function buildFlawedAsyncProposal(graph) {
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

  const cycles = findSyncCycles(graph.nodes || [], graph.edges || []);
  if (cycles.length && cycles[0].length >= 3) {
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
    return { applicable: true, demoKind: "cycle-missing-consumer", ...evaluated };
  }

  // 非电商模板（RAG / Payments）：寻找受业务路径保护的 async_sub 消费者边，构造“漏掉消费者”反例
  const subIdx = next.edges.findIndex((e) => e.kind === "async_sub");
  if (subIdx >= 0) {
    const removed = next.edges[subIdx];
    next.edges.splice(subIdx, 1);
    const evaluated = evaluateProposal(
      graph,
      next,
      `Test Case Draft: Drop async consumer ${removed.from} -> ${removed.to} (op=${removed.op || "none"}) while leaving publisher intact.`
    );
    return { applicable: true, demoKind: "dropped-async-consumer", ...evaluated };
  }

  return {
    applicable: false,
    suggestPreset: "fragile-shop",
    reason:
      "Current diagram has no synchronous cycle or async queue consumer for the broken-consumer veto demo. Switch to Fragile E-Commerce to run it.",
  };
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

export async function computeAuditReceipt(graph, audit, { minimal = false, provenance = null } = {}) {
  const businessPathSpecs = (graph.businessPaths || []).map((bp) => ({
    id: bp.id,
    from: bp.from,
    ...(bp.via ? { via: bp.via } : {}),
    to: bp.to,
    allowAsync: resolveAllowAsync(bp),
    ...(bp.requiredOperation ? { requiredOperation: { ...bp.requiredOperation } } : {}),
    ...(bp.requiredEventOp ? { requiredEventOp: bp.requiredEventOp } : {}),
  }));

  const businessPathEvidence = (audit.businessPaths?.results || []).map((r) => ({
    id: r.id,
    survived: Boolean(r.survived),
    path: r.path || null,
    reason: r.reason || "",
  }));

  const canonicalInput = {
    rulesVersion: audit.rulesVersion || AUDIT_RULES_VERSION,
    nodes: (graph.nodes || []).map((n) => ({ id: n.id, type: n.type, replicas: Number(n.replicas ?? 1) })),
    edges: (graph.edges || []).map((e) =>
      minimal
        ? { from: e.from, to: e.to, kind: e.kind || "sync", ...(e.op ? { op: e.op } : {}) }
        : { from: e.from, to: e.to, kind: e.kind || "sync", op: e.op || "", label: e.label || "" }
    ),
    ...(minimal ? {} : { businessPathSpecs }),
    score: audit.score,
    grade: audit.grade,
    businessPaths: businessPathEvidence.map((r) => `${r.id}:${r.survived}`),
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
    pathsPassed: audit.businessPaths?.passed ?? 0,
    pathsTotal: audit.businessPaths?.total ?? 0,
    criticalCount: audit.criticalCount ?? 0,
    ...(minimal
      ? {}
      : {
          businessPathEvidence,
          provenance: provenance || {
            action: "audit",
            actor: "visitor",
            decision: "none",
            diffSummary: "Snapshot of committed canvas",
          },
          inputSnapshot: canonicalInput,
        }),
    issuedAt: new Date().toISOString(),
  };
}

/**
 * 独立复验导出的脱敏回执 JSON：重新执行当前审计引擎并比对 SHA-256、规则版本与业务路径结果。
 */
export async function verifyExportedReceipt(exportedReceipt) {
  if (!exportedReceipt || typeof exportedReceipt !== "object" || !exportedReceipt.inputSnapshot) {
    return { ok: false, reason: "Invalid receipt JSON: missing inputSnapshot." };
  }
  const snap = exportedReceipt.inputSnapshot;
  const reconstructedGraph = {
    nodes: (snap.nodes || []).map((n) => ({ ...n, label: n.id })),
    edges: (snap.edges || []).map((e, idx) => ({ id: `rec_e_${idx}`, ...e })),
    businessPaths: (snap.businessPathSpecs || []).map((bp) => ({ ...bp, name: bp.id })),
  };
  const freshAudit = auditArchitecture(reconstructedGraph);
  const recomputed = await computeAuditReceipt(reconstructedGraph, freshAudit);
  const hashMatched = recomputed.sha256 === exportedReceipt.sha256;
  const expectedRulesVersion = exportedReceipt.rulesVersion || snap.rulesVersion || "unknown";
  const actualRulesVersion = recomputed.rulesVersion;
  const rulesVersionMatched = actualRulesVersion === expectedRulesVersion;
  return {
    ok: true,
    hashMatched,
    rulesVersionMatched,
    expectedRulesVersion,
    actualRulesVersion,
    recomputedScore: freshAudit.score,
    recomputedPaths: `${freshAudit.businessPaths.passed}/${freshAudit.businessPaths.total}`,
    recomputedCritical: freshAudit.criticalCount,
    expectedHash: exportedReceipt.sha256,
    actualHash: recomputed.sha256,
    note: !rulesVersionMatched
      ? `Rules version changed (${expectedRulesVersion} -> ${actualRulesVersion}): recomputed under current rules.`
      : hashMatched
        ? `Recomputed under ${actualRulesVersion} with identical digest (determinism only; provenance fields are self-reported).`
        : `Digest mismatch under ${actualRulesVersion}: snapshot differs from recorded receipt.`,
  };
}
