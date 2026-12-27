/**
 * FlowForge 极简双语字典（默认英文 en，支持一键切换简体中文 zh）
 */

export const I18N = {
  en: {
    healthLabel: "SCORE",
    btnDemoVeto: "Demo Veto",
    btnAutoFix: "Auto-Fix",
    btnAudit: "Audit",
    btnLayout: "Layout",
    btnUndo: "Undo",
    btnSvg: "SVG",
    btnMermaid: "Mermaid",
    pipe1: "01 ARCHITECT",
    pipe2: "02 BUILDER",
    pipe3: "03 AUDITOR",
    pipe4: "04 DECISION",
    dismissPreview: "Dismiss",
    reverifyDigest: "Re-verify",
    exportReceipt: "Export JSON",
    verifyReceiptJson: "Verify JSON",
    challengeKicker: "NO-KEY CHALLENGE · LIVE ENGINE",
    challengeTitle: "Same connections. Same score. Which diagram still writes the order?",
    challengeReset: "Reset Default",
    challengeHide: "Hide",
    challengeShow: "Challenge",
    challengeLoadA: "Load A on Canvas",
    challengeLoadB: "Load B on Canvas",
    deleteSelected: "Delete",
    insertOnEdgeBtn: "Insert Node",
    quickAddNode: "Node",
    quickEdge: "Edge",
    btnAdd: "Add",
    btnConnect: "Connect",
    btnDisconnect: "Cut",
    bpTitle: "Business Paths",
    auditTitle: "Audit",
    agentTitle: "Agents",
    boundaryTitle: "Data Scope",
    bLocalTitle: "Local",
    bLocalDesc: "Audit, path checks, undo, SHA-256",
    bModelTitle: "BYOK Model",
    bModelDesc: "Only when chatting with your own key",
    bBridgeTitle: "Peer Bridge",
    bBridgeDesc: "Read-only presets & anonymous graphs",
    mermaidTitle: "Mermaid",
    langToggle: "中文",
  },
  zh: {
    healthLabel: "评分",
    btnDemoVeto: "演示否决",
    btnAutoFix: "一键加固",
    btnAudit: "审计",
    btnLayout: "排版",
    btnUndo: "撤销",
    btnSvg: "SVG",
    btnMermaid: "Mermaid",
    pipe1: "01 架构师",
    pipe2: "02 提案",
    pipe3: "03 审图闸门",
    pipe4: "04 拍板",
    dismissPreview: "关闭预览",
    reverifyDigest: "重验摘要",
    exportReceipt: "导出 JSON",
    verifyReceiptJson: "独立复验",
    challengeKicker: "免密钥挑战 · 真实引擎实时验证",
    challengeTitle: "连线一样，分数一样，哪张图仍保留了订单写入？",
    challengeReset: "恢复默认",
    challengeHide: "收起",
    challengeShow: "展开挑战",
    challengeLoadA: "载入 A 到画布",
    challengeLoadB: "载入 B 到画布",
    deleteSelected: "删除节点",
    insertOnEdgeBtn: "线上插节点",
    quickAddNode: "节点",
    quickEdge: "连线",
    btnAdd: "添加",
    btnConnect: "连接",
    btnDisconnect: "断开",
    bpTitle: "业务路径",
    auditTitle: "审计结果",
    agentTitle: "多智能体",
    boundaryTitle: "数据边界",
    bLocalTitle: "本机",
    bLocalDesc: "图论审计、路径核验、撤销与 SHA-256",
    bModelTitle: "自填模型",
    bModelDesc: "仅在填入 Key 对话时发送上下文",
    bBridgeTitle: "跨站只读桥",
    bBridgeDesc: "仅开放公开预置与匿名拓扑审计",
    mermaidTitle: "Mermaid",
    langToggle: "EN",
  },
};

export function getSavedLang() {
  try {
    const saved = localStorage.getItem("flowforge_lang");
    return saved === "zh" ? "zh" : "en";
  } catch {
    return "en";
  }
}

export function setSavedLang(lang) {
  try {
    localStorage.setItem("flowforge_lang", lang);
  } catch {
    // 忽略隐私模式存储限制
  }
}
