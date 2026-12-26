/**
 * FlowForge 瑞士先锋工程制图纸 SVG 画布引擎 v3.0
 * 审美原则：暖白工程制图纸底 + 纯黑锐利墨线 + 朱红审图批注（VETO 印章与断链标记）
 * 交互升级：
 * 1. 节点拖拽 + 右侧端口（○）直接拖拽连线（Port-to-Port Drag Connect）
 * 2. 点击连线选中并支持一键在线上插节点或断开
 * 3. 多跳 BFS 调用链追踪 + 双向边对称防重叠 + 缩放控制
 */

import { NODE_TYPES } from "./presets.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const NODE_W = 160;
const NODE_H = 68;

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

const INK_MAP = {
  client: "#0f172a",
  gateway: "#0369a1",
  auth: "#0f766e",
  service: "#1e293b",
  ai: "#9f1239",
  cache: "#0d9488",
  queue: "#b45309",
  database: "#1d4ed8",
};

export class ArchitectureCanvas {
  constructor(svgElement, { onSelectNode, onSelectEdge, onConnectDrag, onGraphMoved } = {}) {
    this.svg = svgElement;
    this.onSelectNode = onSelectNode || (() => {});
    this.onSelectEdge = onSelectEdge || (() => {});
    this.onConnectDrag = onConnectDrag || (() => {});
    this.onGraphMoved = onGraphMoved || (() => {});

    this.graph = { nodes: [], edges: [] };
    this.audit = null;
    this.brokenPathOverlay = [];
    this.verdictStamp = null;
    this.selectedNodeId = null;
    this.selectedEdgeId = null;
    this.dragging = null;
    this.connecting = null;
    this.zoom = 1;

    this._bindEvents();
  }

  _contentHeight() {
    let maxY = 560;
    for (const n of this.graph.nodes || []) {
      const bottom = (n.y || 0) + NODE_H + 56;
      if (bottom > maxY) maxY = bottom;
    }
    return maxY;
  }

  setZoom(nextZoom) {
    this.zoom = Math.max(0.75, Math.min(1.4, nextZoom));
    const baseH = this._contentHeight();
    const w = Math.round(1020 / this.zoom);
    const h = Math.round(baseH / this.zoom);
    const x = Math.round((1020 - w) / 2);
    const y = Math.round((baseH - h) / 2);
    this.svg.setAttribute("viewBox", `${x} ${y} ${w} ${h}`);
  }

  _bindEvents() {
    this.svg.addEventListener("pointermove", (evt) => {
      const pt = this._clientToSvg(evt.clientX, evt.clientY);
      if (this.dragging) {
        const node = this.graph.nodes.find((n) => n.id === this.dragging.id);
        if (!node) return;
        node.x = Math.max(24, Math.min(840, Math.round(pt.x - this.dragging.dx)));
        node.y = Math.max(24, Math.min(470, Math.round(pt.y - this.dragging.dy)));
        this.render();
      } else if (this.connecting) {
        this.connecting.curX = pt.x;
        this.connecting.curY = pt.y;
        this.render();
      }
    });

    const endInteraction = (evt) => {
      if (this.dragging) {
        this.dragging = null;
        this.onGraphMoved();
      }
      if (this.connecting) {
        const pt = this._clientToSvg(evt.clientX, evt.clientY);
        const target = this.graph.nodes.find(
          (n) =>
            n.id !== this.connecting.fromId &&
            pt.x >= n.x - 10 &&
            pt.x <= n.x + NODE_W + 10 &&
            pt.y >= n.y - 10 &&
            pt.y <= n.y + NODE_H + 10
        );
        const fromId = this.connecting.fromId;
        this.connecting = null;
        if (target) {
          this.onConnectDrag(fromId, target.id);
        } else {
          this.render();
        }
      }
    };
    window.addEventListener("pointerup", endInteraction);
    window.addEventListener("pointercancel", endInteraction);

    this.svg.addEventListener("click", (evt) => {
      if (evt.target === this.svg || evt.target.dataset?.canvasBg === "true") {
        this.selectedNodeId = null;
        this.selectedEdgeId = null;
        this.onSelectNode(null);
        this.onSelectEdge(null);
        this.render();
      }
    });
  }

  _clientToSvg(clientX, clientY) {
    const rect = this.svg.getBoundingClientRect();
    const vb = this.svg.viewBox.baseVal;
    const scaleX = vb.width / (rect.width || 1);
    const scaleY = vb.height / (rect.height || 1);
    return {
      x: vb.x + (clientX - rect.left) * scaleX,
      y: vb.y + (clientY - rect.top) * scaleY,
    };
  }

  setState(graph, audit, brokenPaths = [], verdictStamp = null) {
    this.graph = graph;
    this.audit = audit;
    this.brokenPathOverlay = brokenPaths || [];
    this.verdictStamp = verdictStamp;
    if (this.selectedNodeId && !graph.nodes.some((n) => n.id === this.selectedNodeId)) {
      this.selectedNodeId = null;
    }
    if (this.selectedEdgeId && !graph.edges.some((e) => e.id === this.selectedEdgeId)) {
      this.selectedEdgeId = null;
    }
    this.render();
  }

  selectNode(nodeId) {
    this.selectedNodeId = nodeId;
    this.selectedEdgeId = null;
    this.onSelectNode(nodeId);
    this.onSelectEdge(null);
    this.render();
  }

  _getMultiHopRelated(nodeId) {
    if (!nodeId) return null;
    const relatedNodes = new Set([nodeId]);
    const relatedEdges = new Set();

    const downQ = [nodeId];
    const downSeen = new Set([nodeId]);
    while (downQ.length) {
      const cur = downQ.shift();
      for (const e of this.graph.edges) {
        if (e.from === cur) {
          relatedEdges.add(e.id);
          relatedNodes.add(e.to);
          if (!downSeen.has(e.to)) {
            downSeen.add(e.to);
            downQ.push(e.to);
          }
        }
      }
    }

    const upQ = [nodeId];
    const upSeen = new Set([nodeId]);
    while (upQ.length) {
      const cur = upQ.shift();
      for (const e of this.graph.edges) {
        if (e.to === cur) {
          relatedEdges.add(e.id);
          relatedNodes.add(e.from);
          if (!upSeen.has(e.from)) {
            upSeen.add(e.from);
            upQ.push(e.from);
          }
        }
      }
    }
    return { relatedNodes, relatedEdges };
  }

  render() {
    while (this.svg.firstChild) this.svg.removeChild(this.svg.firstChild);

    const defs = svgEl("defs");
    // 瑞士工程制图纸点阵网格
    const grid = svgEl("pattern", { id: "ff-paper-grid", width: 24, height: 24, patternUnits: "userSpaceOnUse" });
    grid.appendChild(svgEl("circle", { cx: 1, cy: 1, r: 0.9, fill: "rgba(15,23,42,0.16)" }));
    defs.appendChild(grid);

    const makeArrow = (id, color) => {
      const m = svgEl("marker", {
        id,
        viewBox: "0 0 10 10",
        refX: 8.5,
        refY: 5,
        markerWidth: 6.5,
        markerHeight: 6.5,
        orient: "auto-start-reverse",
      });
      m.appendChild(svgEl("path", { d: "M 0 1 L 10 5 L 0 9 z", fill: color }));
      return m;
    };
    defs.appendChild(makeArrow("arr-ink", "#1e293b"));
    defs.appendChild(makeArrow("arr-async", "#0f766e"));
    defs.appendChild(makeArrow("arr-active", "#0369a1"));
    defs.appendChild(makeArrow("arr-danger", "#dc2626"));
    this.svg.appendChild(defs);

    // 工程纸背景与微缩技术标尺（按节点实际分布动态扩展画布高度，第 5+ 个节点绝不裁切）
    const canvasH = this._contentHeight();
    if (this.zoom === 1) {
      this.svg.setAttribute("viewBox", `0 0 1020 ${canvasH}`);
      this.svg.style.aspectRatio = `1020 / ${canvasH}`;
    }
    this.svg.appendChild(
      svgEl("rect", { x: 0, y: 0, width: 1020, height: canvasH, fill: "#f8f7f3", "data-canvas-bg": "true" })
    );
    this.svg.appendChild(
      svgEl("rect", { x: 0, y: 0, width: 1020, height: canvasH, fill: "url(#ff-paper-grid)", "data-canvas-bg": "true" })
    );

    const rulerLabels = ["01 · EDGE", "02 · PERIMETER", "03 · SERVICES", "04 · ASYNC / CACHE", "05 · STORAGE"];
    const rulerX = [125, 315, 520, 725, 910];
    rulerLabels.forEach((txt, idx) => {
      const t = svgEl("text", {
        x: rulerX[idx],
        y: 22,
        "text-anchor": "middle",
        fill: "rgba(15,23,42,0.38)",
        "font-size": 9.5,
        "font-weight": 700,
        "letter-spacing": "0.1em",
        "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
      });
      t.textContent = txt;
      this.svg.appendChild(t);
    });

    const nodeSeverity = new Map();
    const dangerEdges = new Set();
    for (const f of this.audit?.findings || []) {
      if (f.affectedEdge) dangerEdges.add(f.affectedEdge);
      for (const nid of f.affectedNodes || []) {
        const prev = nodeSeverity.get(nid);
        if (f.severity === "critical" || !prev) nodeSeverity.set(nid, f.severity);
      }
    }

    const related = this._getMultiHopRelated(this.selectedNodeId);
    const nodeMap = new Map(this.graph.nodes.map((n) => [n.id, n]));
    const edgePairSet = new Set(this.graph.edges.map((e) => `${e.from}->${e.to}`));

    // 绘制连线
    const edgeLayer = svgEl("g");
    for (const e of this.graph.edges) {
      const src = nodeMap.get(e.from);
      const dst = nodeMap.get(e.to);
      if (!src || !dst) continue;

      const isDanger = dangerEdges.has(e.id);
      const isAsync = e.kind === "async_pub" || e.kind === "async_sub";
      const isSelectedEdge = e.id === this.selectedEdgeId;
      const isHighlighted = isSelectedEdge || (related ? related.relatedEdges.has(e.id) : false);
      const dimmed = related && !isHighlighted;
      const isBidirectional = edgePairSet.has(`${e.to}->${e.from}`);

      let pathD;
      let lx;
      let ly;

      if (Math.abs(src.x - dst.x) < 48) {
        const goDown = src.y < dst.y;
        const side = isBidirectional ? (goDown ? 1 : -1) : 1;
        const startX = side > 0 ? src.x + NODE_W : src.x;
        const endX = side > 0 ? dst.x + NODE_W : dst.x;
        const sy = src.y + NODE_H / 2;
        const ty = dst.y + NODE_H / 2;
        const bendX = side > 0 ? Math.max(startX, endX) + 56 : Math.min(startX, endX) - 56;
        pathD = `M ${startX} ${sy} C ${bendX} ${sy}, ${bendX} ${ty}, ${endX} ${ty}`;
        lx = bendX + (side > 0 ? 8 : -8);
        ly = (sy + ty) / 2;
      } else if (dst.x < src.x) {
        const sx = src.x + NODE_W / 2;
        const tx = dst.x + NODE_W / 2;
        const topArc = isBidirectional ? src.y <= dst.y : true;
        const sy = topArc ? src.y : src.y + NODE_H;
        const ty = topArc ? dst.y : dst.y + NODE_H;
        const ctrlY = topArc ? Math.min(sy, ty) - 58 : Math.max(sy, ty) + 58;
        pathD = `M ${sx} ${sy} Q ${(sx + tx) / 2} ${ctrlY}, ${tx} ${ty}`;
        lx = (sx + tx) / 2;
        ly = topArc ? ctrlY + 11 : ctrlY - 6;
      } else {
        const sx = src.x + NODE_W;
        const sy = src.y + NODE_H / 2 + (isBidirectional ? -10 : 0);
        const tx = dst.x;
        const ty = dst.y + NODE_H / 2 + (isBidirectional ? -10 : 0);
        const dx = Math.max(40, (tx - sx) * 0.45);
        pathD = `M ${sx} ${sy} C ${sx + dx} ${sy}, ${tx - dx} ${ty}, ${tx} ${ty}`;
        lx = (sx + tx) / 2;
        ly = (sy + ty) / 2 - 8;
      }

      const stroke = isDanger ? "#dc2626" : isSelectedEdge || isHighlighted ? "#0369a1" : isAsync ? "#0f766e" : "#1e293b";
      const marker = isDanger
        ? "url(#arr-danger)"
        : isSelectedEdge || isHighlighted
          ? "url(#arr-active)"
          : isAsync
            ? "url(#arr-async)"
            : "url(#arr-ink)";

      const edgeClass = isDanger
        ? "ff-edge-danger"
        : isSelectedEdge || isHighlighted
          ? "ff-edge-flow-fast"
          : isAsync
            ? "ff-edge-flow"
            : "";

      const edgeGroup = svgEl("g", { style: "cursor: pointer;" });
      // 透明宽热区方便点击连线
      edgeGroup.appendChild(svgEl("path", { d: pathD, fill: "none", stroke: "transparent", "stroke-width": 12 }));
      edgeGroup.appendChild(
        svgEl("path", {
          d: pathD,
          fill: "none",
          stroke,
          class: edgeClass,
          "stroke-width": isSelectedEdge || isDanger ? 2.4 : isHighlighted ? 2.1 : 1.5,
          "stroke-dasharray": isDanger || isAsync ? "6 4" : isSelectedEdge || isHighlighted ? "10 4" : "none",
          "marker-end": marker,
          opacity: dimmed ? 0.16 : 0.95,
        })
      );

      if (e.label) {
        const anchor = Math.abs(src.x - dst.x) < 48 ? (lx > src.x + NODE_W ? "start" : "end") : "middle";
        const lbl = svgEl("text", {
          x: lx,
          y: ly,
          "text-anchor": anchor,
          fill: isDanger ? "#b91c1c" : isSelectedEdge ? "#0369a1" : isAsync ? "#0f766e" : "#334155",
          "font-size": 10.5,
          "font-weight": isDanger || isSelectedEdge ? 700 : 500,
          "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
          opacity: dimmed ? 0.18 : 1,
        });
        lbl.textContent = e.label;
        edgeGroup.appendChild(lbl);
      }

      edgeGroup.addEventListener("click", (evt) => {
        evt.stopPropagation();
        this.selectedEdgeId = e.id;
        this.selectedNodeId = null;
        this.onSelectNode(null);
        this.onSelectEdge(e);
        this.render();
      });
      edgeLayer.appendChild(edgeGroup);
    }

    // 端口拖拽实时连线预览
    if (this.connecting) {
      edgeLayer.appendChild(
        svgEl("line", {
          x1: this.connecting.startX,
          y1: this.connecting.startY,
          x2: this.connecting.curX,
          y2: this.connecting.curY,
          stroke: "#0369a1",
          "stroke-width": 2,
          "stroke-dasharray": "4 4",
        })
      );
    }

    // 朱红断路警告叠加层（VETO 否决时高亮断开的业务路径 + 断口 × 标）
    for (const bp of this.brokenPathOverlay) {
      const src = nodeMap.get(bp.from);
      const dst = nodeMap.get(bp.to);
      if (!src || !dst) continue;
      const sx = src.x + NODE_W / 2;
      const sy = src.y + NODE_H / 2;
      const tx = dst.x + NODE_W / 2;
      const ty = dst.y + NODE_H / 2;
      const mx = (sx + tx) / 2;
      const my = (sy + ty) / 2;

      edgeLayer.appendChild(
        svgEl("line", {
          x1: sx,
          y1: sy,
          x2: tx,
          y2: ty,
          stroke: "#dc2626",
          class: "ff-edge-danger",
          "stroke-width": 2.6,
          "stroke-dasharray": "6 4",
        })
      );
      const crossWrap = svgEl("g", { class: "ff-broken-cross" });
      crossWrap.appendChild(svgEl("circle", { cx: mx, cy: my, r: 10, fill: "#fef2f2", stroke: "#dc2626", "stroke-width": 2 }));
      const cross = svgEl("text", {
        x: mx,
        y: my + 4,
        "text-anchor": "middle",
        fill: "#dc2626",
        "font-size": 12,
        "font-weight": 800,
        "font-family": "ui-monospace, monospace",
      });
      cross.textContent = "×";
      crossWrap.appendChild(cross);
      edgeLayer.appendChild(crossWrap);

      const tag = svgEl("text", {
        x: mx,
        y: my - 15,
        "text-anchor": "middle",
        fill: "#b91c1c",
        "font-size": 11,
        "font-weight": 800,
        "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
      });
      tag.textContent = `BROKEN PATH: ${bp.name}`;
      edgeLayer.appendChild(tag);
    }

    this.svg.appendChild(edgeLayer);

    // 绘制节点纸片卡片
    const nodeLayer = svgEl("g");
    for (const n of this.graph.nodes) {
      const meta = NODE_TYPES[n.type] || NODE_TYPES.service;
      const ink = INK_MAP[n.type] || "#1e293b";
      const sev = nodeSeverity.get(n.id);
      const isSelected = n.id === this.selectedNodeId;
      const dimmed = related && !related.relatedNodes.has(n.id);

      const g = svgEl("g", {
        transform: `translate(${n.x}, ${n.y})`,
        class: "ff-node-card",
        style: "cursor: grab;",
        opacity: dimmed ? 0.24 : 1,
      });

      // 拖拽连线悬停目标吸附提示
      const isConnectTarget =
        this.connecting &&
        n.id !== this.connecting.fromId &&
        this.connecting.curX >= n.x - 10 &&
        this.connecting.curX <= n.x + NODE_W + 10 &&
        this.connecting.curY >= n.y - 10 &&
        this.connecting.curY <= n.y + NODE_H + 10;

      // 纸面硬投影（建筑制图风）
      g.appendChild(svgEl("rect", { x: 3, y: 3, width: NODE_W, height: NODE_H, rx: 4, fill: "rgba(15,23,42,0.09)" }));

      const borderStroke = isConnectTarget
        ? "#0369a1"
        : isSelected
          ? "#0369a1"
          : sev === "critical"
            ? "#dc2626"
            : sev === "warning"
              ? "#d97706"
              : "#111827";

      const bodyG = svgEl("g", { class: "ff-node-body" });
      bodyG.appendChild(
        svgEl("rect", {
          x: 0,
          y: 0,
          width: NODE_W,
          height: NODE_H,
          rx: 4,
          fill: isConnectTarget ? "#f0f9ff" : "#ffffff",
          stroke: borderStroke,
          "stroke-width": isConnectTarget || isSelected || sev === "critical" ? 2.3 : 1.4,
        })
      );

      // 左侧实心色条
      bodyG.appendChild(svgEl("rect", { x: 0, y: 0, width: 5, height: NODE_H, fill: sev === "critical" ? "#dc2626" : ink }));

      const badgeText = svgEl("text", {
        x: 13,
        y: 19,
        fill: sev === "critical" ? "#dc2626" : ink,
        "font-size": 9.8,
        "font-weight": 800,
        "letter-spacing": "0.05em",
        "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
      });
      badgeText.textContent = `${meta.badge} · x${n.replicas ?? 1}`;
      bodyG.appendChild(badgeText);

      if (sev === "critical" || sev === "warning") {
        bodyG.appendChild(
          svgEl("circle", {
            cx: NODE_W - 15,
            cy: 15,
            r: 4.5,
            fill: sev === "critical" ? "#dc2626" : "#d97706",
          })
        );
      }

      const title = svgEl("text", {
        x: 13,
        y: 41,
        fill: "#0f172a",
        "font-size": 12.5,
        "font-weight": 700,
        "font-family": "system-ui, -apple-system, sans-serif",
      });
      title.textContent = n.label.length > 18 ? `${n.label.slice(0, 17)}…` : n.label;
      bodyG.appendChild(title);

      const sub = svgEl("text", {
        x: 13,
        y: 57,
        fill: "#64748b",
        "font-size": 9.5,
        "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
      });
      sub.textContent = n.id;
      bodyG.appendChild(sub);

      // 右侧输出连接端口（按住拖拽即可连线）
      const port = svgEl("circle", {
        cx: NODE_W,
        cy: NODE_H / 2,
        r: 5.5,
        class: "ff-port",
        fill: "#ffffff",
        stroke: "#0f172a",
        "stroke-width": 1.6,
        style: "cursor: crosshair;",
      });
      port.addEventListener("pointerdown", (evt) => {
        evt.stopPropagation();
        const startX = n.x + NODE_W;
        const startY = n.y + NODE_H / 2;
        this.connecting = { fromId: n.id, startX, startY, curX: startX, curY: startY };
        this.render();
      });
      bodyG.appendChild(port);
      g.appendChild(bodyG);

      g.addEventListener("pointerdown", (evt) => {
        if (evt.target === port) return;
        evt.stopPropagation();
        const pt = this._clientToSvg(evt.clientX, evt.clientY);
        this.dragging = { id: n.id, dx: pt.x - n.x, dy: pt.y - n.y };
        this.selectNode(n.id);
      });

      nodeLayer.appendChild(g);
    }
    this.svg.appendChild(nodeLayer);

    // 右上角朱红审图印章（带物理砸章入场动画）
    if (this.verdictStamp === "VETOED") {
      const stampOuter = svgEl("g", { transform: "translate(835, 42)" });
      const stamp = svgEl("g", { class: "ff-veto-stamp" });
      stamp.appendChild(
        svgEl("rect", {
          x: 0,
          y: 0,
          width: 146,
          height: 36,
          rx: 3,
          fill: "rgba(254,242,242,0.94)",
          stroke: "#dc2626",
          "stroke-width": 2.4,
        })
      );
      const stTxt = svgEl("text", {
        x: 73,
        y: 23,
        "text-anchor": "middle",
        fill: "#dc2626",
        "font-size": 14,
        "font-weight": 900,
        "letter-spacing": "0.14em",
        "font-family": "ui-monospace, SFMono-Regular, Menlo, monospace",
      });
      stTxt.textContent = "VETOED";
      stamp.appendChild(stTxt);
      stampOuter.appendChild(stamp);
      this.svg.appendChild(stampOuter);
    }
  }

  exportSvgMarkup() {
    const clone = this.svg.cloneNode(true);
    clone.setAttribute("xmlns", SVG_NS);
    return new XMLSerializer().serializeToString(clone);
  }
}
