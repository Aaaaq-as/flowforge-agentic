/**
 * FlowForge 官方 Open Agentic Web Runtime 挂载器 v2.0
 * 严格适配 runtime/actions.js 传入的数组格式 onActionConfirm(pendingList)，
 * 让手动按钮和 Agent 触发共享同一份差异、分数与业务路径保留预览！
 */

import { buildResiliencePatch } from "./js/audit-engine.js";
import { App } from "./js/app.js";

async function startAssistant() {
  const statusEl = document.getElementById("assistant-status");
  const siteBase = new URL("./", import.meta.url).href;

  try {
    const { boot } = await import("./runtime/index.js");
    const booted = await boot("#agent-app", {
      originUrl: siteBase,
      sandboxWorkerUrl: new URL("runtime/sandbox-worker.js", siteBase).href,
    });

    const defaultConfirm = booted.engine.onActionConfirm;
    booted.engine.onActionConfirm = async (pending) => {
      // runtime/actions.js 传入数组 [{ action: "apply_resilience_patch", ... }]
      const items = Array.isArray(pending) ? pending : pending ? [pending] : [];
      const hasPatch = items.some((item) => {
        const name = typeof item?.action === "string" ? item.action : item?.action?.name || item?.name;
        return name === "apply_resilience_patch";
      });

      if (hasPatch) {
        const preview = buildResiliencePatch(App.page.graph);
        if (preview.verdict === "VETOED") {
          App.page.pendingProposal = preview;
          App.page.refresh();
          return false;
        }
        // 在保留官方确认弹窗机制的同时，把详细差异与业务路径保留摘要补充进默认弹窗上下文
        if (defaultConfirm) {
          const enriched = items.map((item) => {
            const name = typeof item?.action === "string" ? item.action : item?.action?.name || item?.name;
            if (name !== "apply_resilience_patch") return item;
            return {
              ...item,
              description:
                `Apply ${preview.actionsTaken.length} verified fix(es): Score ${preview.beforeScore} -> ${preview.afterScore}, ` +
                `Business Paths ${preview.afterAudit.businessPaths.passed}/${preview.afterAudit.businessPaths.total} preserved. ` +
                `Changes: ${preview.actionsTaken.join("; ")}`,
            };
          });
          return defaultConfirm(Array.isArray(pending) ? enriched : enriched[0]);
        }
      }
      return defaultConfirm ? defaultConfirm(pending) : true;
    };

    if (statusEl) {
      statusEl.textContent =
        "3-Agent Runtime Active · Bring your own API key (Gemini / OpenAI / Otari) to run conversational architecture edits & audits.";
    }
  } catch (err) {
    console.error("FlowForge runtime startup failed:", err);
    if (statusEl) {
      statusEl.textContent =
        "Agent runtime unavailable; direct canvas editing and deterministic audit remain fully functional.";
    }
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", startAssistant);
} else {
  startAssistant();
}
