/**
 * "增强" (Boost) Tab Hub:
 * - Three independent opt-in AI acceleration toggles (ALL OFF by default):
 *   1. batchOps   ("打包合并做")
 *   2. ttftBoost  ("首字优化")
 *   3. auditSaver ("防审省额度")
 * - Top bar with one-click Enable All / Disable All buttons.
 * - Each row stays ultra-clean (<= 30 chars) with a dedicated small info button:
 *   hover -> side mini preview card; click -> fullscreen detail modal (<= 100 chars).
 */

export const BOOST_ITEMS = Object.freeze([
  Object.freeze({
    key: "batchOps",
    title: "打包合并做",
    shortDesc: "批量搜代码、改文件并顺手跑测试",
    intro:
      "启用后为 AI 提供批量搜索、多文件原子编辑与并发检查工具。AI 一次调用就能同时查多处代码、改多个文件并顺手校验，减少来回轮次，更快更省额度。",
  }),
  Object.freeze({
    key: "ttftBoost",
    title: "首字优化",
    shortDesc: "读图先压 WebP 缩尺寸，减少首字卡顿",
    intro:
      "启用后为 AI 提供轻量读图工具：读本地大图前自动压成 WebP 并缩至 1280px 以内，大幅减少每轮重复上传耗时；看图结束后引导清理历史图片，显著加快 Gemini 首字速度。",
    imageAssetId: "ttft-benchmark",
    imageAlt: "首字优化实测对比：4 张 2560×1600 截图带图 3 轮平均 TTFT 从 9.76s 降至 5.65s（-42.1%）",
    imageCaption: "实测对比（同模型 4 张 2560×1600 截图）：带图平均首字 9.76s → 5.65s（-42.1%），点击可放大",
  }),
  Object.freeze({
    key: "auditSaver",
    title: "防审省额度",
    shortDesc: "顺应白名单减少误审，监测隐性消耗",
    intro:
      "启用后引导 AI 顺应官方白名单：常规读文件直走原生工具、少拼复杂管道命令、避开高敏规则误报，并提供 4× 自定义代理自检与后台三级审查消耗监测，减少静默扣额。",
    hasLiveAudit: true,
  }),
]);

const BOOST_ITEM_BY_KEY = new Map(BOOST_ITEMS.map((item) => [item.key, item]));

function getBoostAssetUrl(assetId) {
  const params = new URLSearchParams({
    kind: "boost",
    id: String(assetId),
  });
  const basePath =
    typeof window !== "undefined" && typeof window.location?.pathname === "string"
      ? window.location.pathname.replace(/[^/]*$/, "")
      : "/";
  const prefix = basePath && basePath !== "/" ? basePath.replace(/\/+$/, "") : "";
  return `${prefix}/api/asset?${params.toString()}`;
}

export function createBoostHub({ apiFetch, onBoostChange, onToast } = {}) {
  const panelEl = document.getElementById("panelBoost");
  const countBadgeEl = document.getElementById("boostCountBadge");
  const enableAllBtn = document.getElementById("boostEnableAllBtn");
  const disableAllBtn = document.getElementById("boostDisableAllBtn");
  const hoverCardEl = document.getElementById("boostHoverCard");
  const hoverTitleEl = document.getElementById("boostHoverTitle");
  const hoverTextEl = document.getElementById("boostHoverText");
  const hoverMediaEl = document.getElementById("boostHoverMedia");
  const hoverImgEl = document.getElementById("boostHoverImg");
  const modalEl = document.getElementById("boostDetailModal");
  const modalTitleEl = document.getElementById("boostDetailTitle");
  const modalStatusEl = document.getElementById("boostDetailStatus");
  const modalTextEl = document.getElementById("boostDetailText");
  const modalMediaEl = document.getElementById("boostDetailMedia");
  const modalImgEl = document.getElementById("boostDetailImg");
  const modalCaptionEl = document.getElementById("boostDetailCaption");
  const auditPanelEl = document.getElementById("boostDetailAudit");
  const auditBadgeEl = document.getElementById("boostDetailAuditBadge");
  const auditRefreshBtn = document.getElementById("boostDetailAuditRefreshBtn");
  const audit4xValEl = document.getElementById("boostAudit4xVal");
  const auditS1ValEl = document.getElementById("boostAuditS1Val");
  const auditS2ValEl = document.getElementById("boostAuditS2Val");
  const auditS3ValEl = document.getElementById("boostAuditS3Val");
  const auditSummaryEl = document.getElementById("boostAuditSummary");
  const modalToggleBtn = document.getElementById("boostDetailToggleBtn");
  const modalCloseBtn = document.getElementById("boostDetailCloseBtn");

  const state = {
    boost: {
      batchOps: false,
      ttftBoost: false,
      auditSaver: false,
    },
    busy: false,
    hoveredKey: "",
    modalKey: "",
  };

  let hoverHideTimer = null;
  let auditReqSeq = 0;
  let destroyed = false;
  const cleanups = [];

  async function postBoost(payload) {
    const res = await apiFetch("/api/preferences/boost", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function countEnabled() {
    let n = 0;
    for (const item of BOOST_ITEMS) {
      if (state.boost[item.key]) n += 1;
    }
    return n;
  }

  function render() {
    const enabledCount = countEnabled();
    const total = BOOST_ITEMS.length;

    if (countBadgeEl) {
      countBadgeEl.textContent = `${enabledCount}/${total}`;
      countBadgeEl.className = `other-status-pill ${enabledCount > 0 ? "is-on" : "is-muted"}`;
    }

    if (enableAllBtn) {
      enableAllBtn.disabled = state.busy || enabledCount === total;
    }
    if (disableAllBtn) {
      disableAllBtn.disabled = state.busy || enabledCount === 0;
    }

    if (panelEl) {
      panelEl.querySelectorAll("[data-boost-toggle]").forEach((input) => {
        const key = input.getAttribute("data-boost-toggle");
        const on = Boolean(state.boost[key]);
        input.checked = on;
        input.disabled = state.busy;
        input.setAttribute("aria-checked", String(on));
        const row = input.closest?.(".boost-row");
        if (row) row.classList.toggle("is-enabled", on);
      });
    }

    if (state.modalKey && modalEl && !modalEl.hidden) {
      renderModalContent(state.modalKey);
    }
  }

  function formatAuditChars(chars) {
    const n = Number(chars) || 0;
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M 字符`;
    if (n >= 1000) return `${Math.round(n / 1000)}K 字符`;
    return `${n} 字符`;
  }

  function renderAuditData(data) {
    if (!auditPanelEl || !data || typeof data !== "object") return;
    const lvl = data.level === "danger" ? "danger" : data.level === "warn" ? "warn" : "ok";
    if (auditBadgeEl) {
      auditBadgeEl.textContent = lvl === "danger" ? "高风险" : lvl === "warn" ? "有隐性消耗" : "状态良好";
      auditBadgeEl.className = `other-status-pill ${lvl === "danger" ? "is-off" : lvl === "warn" ? "is-warn" : "is-on"}`;
    }
    if (audit4xValEl) {
      const ca = data.customAgents || {};
      audit4xValEl.textContent = ca.risk4x
        ? `检出 ${ca.hits?.length || 1} 处 (4×)`
        : `安全 1× (${ca.installedPlugins || 0} 插件)`;
    }
    if (auditS1ValEl) {
      const s1 = data.stage1 || {};
      auditS1ValEl.textContent = s1.total > 0 ? `${s1.allowed}/${s1.total} (${s1.allowPct}%)` : "暂无记录";
    }
    if (auditS2ValEl) {
      const s2 = data.stage2 || {};
      auditS2ValEl.textContent = `${s2.calls || 0} 次 · ${s2.rateLimited429 || 0} 次 429`;
    }
    if (auditS3ValEl) {
      const s3 = data.stage3 || {};
      auditS3ValEl.textContent =
        (s3.calls || 0) > 0
          ? `${s3.calls} 次 (${formatAuditChars(s3.totalChars)})`
          : "0 次 (0 消耗)";
    }
    if (auditSummaryEl) {
      auditSummaryEl.textContent = data.summary || "只读监测完成";
    }
  }

  async function loadAuditStatus() {
    if (!auditPanelEl || typeof apiFetch !== "function" || destroyed) return;
    const seq = ++auditReqSeq;
    if (auditRefreshBtn) auditRefreshBtn.disabled = true;
    if (auditBadgeEl) {
      auditBadgeEl.textContent = "检测中";
      auditBadgeEl.className = "other-status-pill is-muted";
    }
    try {
      const res = await apiFetch("/api/boost/audit-status", { method: "GET" });
      const data = await res?.json?.().catch(() => null);
      if (destroyed || seq !== auditReqSeq || state.modalKey !== "auditSaver") return;
      if (res?.ok && data?.ok) {
        renderAuditData(data);
      } else if (auditSummaryEl) {
        auditSummaryEl.textContent = data?.error || "暂无法读取本机审查日志";
      }
    } catch {
      if (destroyed || seq !== auditReqSeq || state.modalKey !== "auditSaver") return;
      if (auditSummaryEl) auditSummaryEl.textContent = "暂无法读取本机审查日志";
    } finally {
      if (auditRefreshBtn && seq === auditReqSeq) auditRefreshBtn.disabled = false;
    }
  }

  function renderModalContent(key) {
    const item = BOOST_ITEM_BY_KEY.get(key);
    if (!item) return;
    const on = Boolean(state.boost[key]);
    if (modalTitleEl) modalTitleEl.textContent = item.title;
    if (modalTextEl) modalTextEl.textContent = item.intro;
    if (modalMediaEl && modalImgEl) {
      if (item.imageAssetId) {
        modalImgEl.src = getBoostAssetUrl(item.imageAssetId);
        modalImgEl.alt = item.imageAlt || item.title;
        modalImgEl.classList?.toggle("is-zoomed", false);
        if (modalCaptionEl) {
          modalCaptionEl.textContent = item.imageCaption || "";
          modalCaptionEl.hidden = !item.imageCaption;
        }
        modalMediaEl.hidden = false;
      } else {
        modalMediaEl.hidden = true;
        modalImgEl.removeAttribute?.("src");
        modalImgEl.src = "";
        modalImgEl.alt = "";
        modalImgEl.classList?.toggle("is-zoomed", false);
        if (modalCaptionEl) {
          modalCaptionEl.textContent = "";
          modalCaptionEl.hidden = true;
        }
      }
    }
    if (auditPanelEl) {
      auditPanelEl.hidden = !item.hasLiveAudit;
    }
    if (modalStatusEl) {
      modalStatusEl.textContent = on ? "已启用" : "已关闭";
      modalStatusEl.className = `other-status-pill ${on ? "is-on" : "is-muted"}`;
    }
    if (modalToggleBtn) {
      modalToggleBtn.disabled = state.busy;
      modalToggleBtn.textContent = on ? "关闭此功能" : "立即启用";
      modalToggleBtn.classList.toggle("is-primary", !on);
    }
  }

  function hideHoverCardImmediate() {
    if (hoverHideTimer) {
      clearTimeout(hoverHideTimer);
      hoverHideTimer = null;
    }
    state.hoveredKey = "";
    if (hoverCardEl) hoverCardEl.hidden = true;
  }

  function scheduleHideHoverCard() {
    if (hoverHideTimer) clearTimeout(hoverHideTimer);
    hoverHideTimer = setTimeout(() => {
      hoverHideTimer = null;
      state.hoveredKey = "";
      if (hoverCardEl) hoverCardEl.hidden = true;
    }, 120);
  }

  function positionHoverCard(anchorEl) {
    if (!hoverCardEl || !anchorEl || typeof anchorEl.getBoundingClientRect !== "function") return;
    const rect = anchorEl.getBoundingClientRect();
    const vw = typeof window !== "undefined" ? window.innerWidth || 380 : 380;
    const vh = typeof window !== "undefined" ? window.innerHeight || 640 : 640;
    const cardW = Math.min(236, Math.max(176, vw - 24));
    hoverCardEl.style.width = `${cardW}px`;

    // Prefer placing cleanly to the left of the info button (or below if narrow)
    let left = rect.left - cardW - 8;
    let top = rect.top - 6;
    if (left < 10) {
      left = Math.max(10, Math.min(vw - cardW - 10, rect.right - cardW));
      top = rect.bottom + 6;
    }
    const estH = hoverCardEl.offsetHeight || 110;
    if (top + estH > vh - 10) {
      top = Math.max(10, vh - estH - 10);
    }
    hoverCardEl.style.left = `${Math.round(left)}px`;
    hoverCardEl.style.top = `${Math.round(top)}px`;
  }

  function showHoverCard(key, anchorEl) {
    if (destroyed || !hoverCardEl) return;
    if (modalEl && !modalEl.hidden) return;
    const item = BOOST_ITEM_BY_KEY.get(key);
    if (!item) return;
    if (hoverHideTimer) {
      clearTimeout(hoverHideTimer);
      hoverHideTimer = null;
    }
    state.hoveredKey = key;
    if (hoverTitleEl) hoverTitleEl.textContent = item.title;
    if (hoverTextEl) hoverTextEl.textContent = item.intro;
    if (hoverMediaEl && hoverImgEl) {
      if (item.imageAssetId) {
        hoverImgEl.src = getBoostAssetUrl(item.imageAssetId);
        hoverImgEl.alt = item.imageAlt || item.title;
        hoverMediaEl.hidden = false;
      } else {
        hoverMediaEl.hidden = true;
        hoverImgEl.removeAttribute?.("src");
        hoverImgEl.src = "";
        hoverImgEl.alt = "";
      }
    }
    hoverCardEl.hidden = false;
    positionHoverCard(anchorEl);
  }

  function openFullscreenModal(key) {
    const item = BOOST_ITEM_BY_KEY.get(key);
    if (!item || !modalEl) return;
    hideHoverCardImmediate();
    state.modalKey = key;
    renderModalContent(key);
    modalEl.hidden = false;
    if (item.hasLiveAudit) {
      void loadAuditStatus();
    }
  }

  function closeFullscreenModal() {
    state.modalKey = "";
    if (modalEl) modalEl.hidden = true;
  }

  async function applyBoostPatch(payload, toastMessage) {
    if (state.busy || destroyed) return;
    const prev = { ...state.boost };
    if (typeof payload.all === "boolean") {
      state.boost = {
        batchOps: payload.all,
        ttftBoost: payload.all,
        auditSaver: payload.all,
      };
    } else {
      state.boost = { ...state.boost, ...payload };
    }
    state.busy = true;
    render();

    try {
      const res = await postBoost(payload);
      if (destroyed) return;
      if (res?.boost && typeof res.boost === "object") {
        state.boost = {
          batchOps: res.boost.batchOps === true,
          ttftBoost: res.boost.ttftBoost === true,
          auditSaver: res.boost.auditSaver === true,
        };
      }
      onBoostChange?.(state.boost, res);
      if (toastMessage) onToast?.(toastMessage, "success");
    } catch (err) {
      if (destroyed) return;
      state.boost = prev;
      onToast?.(err?.message || "保存增强设置失败", "error");
    } finally {
      state.busy = false;
      render();
    }
  }

  if (enableAllBtn) {
    const onEnableAll = () =>
      void applyBoostPatch({ all: true }, `已启用全部 ${BOOST_ITEMS.length} 项增强功能`);
    enableAllBtn.addEventListener("click", onEnableAll);
    cleanups.push(() => enableAllBtn.removeEventListener("click", onEnableAll));
  }

  if (disableAllBtn) {
    const onDisableAll = () => void applyBoostPatch({ all: false }, "已关闭全部增强功能");
    disableAllBtn.addEventListener("click", onDisableAll);
    cleanups.push(() => disableAllBtn.removeEventListener("click", onDisableAll));
  }

  if (panelEl) {
    panelEl.querySelectorAll("[data-boost-toggle]").forEach((input) => {
      const key = input.getAttribute("data-boost-toggle");
      const item = BOOST_ITEM_BY_KEY.get(key);
      const onChange = () => {
        const nextVal = Boolean(input.checked);
        void applyBoostPatch(
          { [key]: nextVal },
          nextVal ? `已开启「${item?.title || key}」` : `已关闭「${item?.title || key}」`
        );
      };
      input.addEventListener("change", onChange);
      cleanups.push(() => input.removeEventListener("change", onChange));
    });

    panelEl.querySelectorAll("[data-boost-info]").forEach((btn) => {
      const key = btn.getAttribute("data-boost-info");
      const onEnter = () => showHoverCard(key, btn);
      const onLeave = () => scheduleHideHoverCard();
      const onClick = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openFullscreenModal(key);
      };
      btn.addEventListener("mouseenter", onEnter);
      btn.addEventListener("focus", onEnter);
      btn.addEventListener("mouseleave", onLeave);
      btn.addEventListener("blur", onLeave);
      btn.addEventListener("click", onClick);
      cleanups.push(() => {
        btn.removeEventListener("mouseenter", onEnter);
        btn.removeEventListener("focus", onEnter);
        btn.removeEventListener("mouseleave", onLeave);
        btn.removeEventListener("blur", onLeave);
        btn.removeEventListener("click", onClick);
      });
    });
  }

  if (hoverCardEl) {
    const onCardEnter = () => {
      if (hoverHideTimer) {
        clearTimeout(hoverHideTimer);
        hoverHideTimer = null;
      }
    };
    const onCardLeave = () => scheduleHideHoverCard();
    const onCardClick = () => {
      if (state.hoveredKey) openFullscreenModal(state.hoveredKey);
    };
    hoverCardEl.addEventListener("mouseenter", onCardEnter);
    hoverCardEl.addEventListener("mouseleave", onCardLeave);
    hoverCardEl.addEventListener("click", onCardClick);
    cleanups.push(() => {
      hoverCardEl.removeEventListener("mouseenter", onCardEnter);
      hoverCardEl.removeEventListener("mouseleave", onCardLeave);
      hoverCardEl.removeEventListener("click", onCardClick);
    });
  }

  if (modalImgEl) {
    const onImgToggleZoom = () => {
      const nextZoomed = !modalImgEl.classList?.contains("is-zoomed");
      modalImgEl.classList?.toggle("is-zoomed", nextZoomed);
    };
    modalImgEl.addEventListener("click", onImgToggleZoom);
    cleanups.push(() => modalImgEl.removeEventListener("click", onImgToggleZoom));
  }

  if (auditRefreshBtn) {
    const onAuditRefresh = () => {
      void loadAuditStatus();
    };
    auditRefreshBtn.addEventListener("click", onAuditRefresh);
    cleanups.push(() => auditRefreshBtn.removeEventListener("click", onAuditRefresh));
  }

  if (modalCloseBtn) {
    const onClose = () => closeFullscreenModal();
    modalCloseBtn.addEventListener("click", onClose);
    cleanups.push(() => modalCloseBtn.removeEventListener("click", onClose));
  }

  if (modalToggleBtn) {
    const onModalToggle = () => {
      if (!state.modalKey) return;
      const key = state.modalKey;
      const item = BOOST_ITEM_BY_KEY.get(key);
      const nextVal = !state.boost[key];
      void applyBoostPatch(
        { [key]: nextVal },
        nextVal ? `已开启「${item?.title || key}」` : `已关闭「${item?.title || key}」`
      );
    };
    modalToggleBtn.addEventListener("click", onModalToggle);
    cleanups.push(() => modalToggleBtn.removeEventListener("click", onModalToggle));
  }

  if (modalEl) {
    const onBackdropClick = (ev) => {
      if (ev.target === modalEl) closeFullscreenModal();
    };
    modalEl.addEventListener("click", onBackdropClick);
    cleanups.push(() => modalEl.removeEventListener("click", onBackdropClick));
  }

  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    const onKeyDown = (ev) => {
      if (ev.key === "Escape" && modalEl && !modalEl.hidden) {
        closeFullscreenModal();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    cleanups.push(() => document.removeEventListener("keydown", onKeyDown));
  }

  render();

  return {
    updateFromPreferences(prefs) {
      if (!prefs || typeof prefs !== "object") return;
      const b = prefs.boost && typeof prefs.boost === "object" ? prefs.boost : {};
      state.boost = {
        batchOps: b.batchOps === true,
        ttftBoost: b.ttftBoost === true,
        auditSaver: b.auditSaver === true,
      };
      render();
    },
    setTabActive(active) {
      if (!active) {
        hideHoverCardImmediate();
        closeFullscreenModal();
      }
    },
    destroy() {
      destroyed = true;
      hideHoverCardImmediate();
      closeFullscreenModal();
      cleanups.forEach((fn) => fn());
      cleanups.length = 0;
    },
  };
}
