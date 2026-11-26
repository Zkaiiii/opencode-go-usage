// OpenCode Go 用量浮层 —— 渲染进程侧（由 loader.cjs 注入执行）。
// 挂在对话框工具栏里「上下文容量」环的右侧：document.querySelector('[data-testid="chat-context-usage-trigger"]')。
// 只在当前选中的模型属于 OpenCode 时显示（模型列表由主进程从 ZCode provider 配置里读出后下发）。
// 幂等：重复执行只更新状态，不会叠加节点。
(function () {
  if (window.__ocgInstalled) return;
  window.__ocgInstalled = true;

  const ANCHOR = '[data-testid="chat-context-usage-trigger"]';
  const MODEL = '[data-testid="chat-model-select-trigger"]';
  const ID = "ocg-usage-pill";
  const PANEL_ID = "ocg-usage-panel";
  const WARN = 70;
  const DANGER = 90;

  let payload = null;
  let models = [];
  let open = false;
  let observer = null;
  let remountTimer = 0;

  function dark() {
    try {
      return window.matchMedia("(prefers-color-scheme: dark)").matches;
    } catch {
      return false;
    }
  }

  function tone(percent) {
    if (percent >= DANGER) return "#ef4444";
    if (percent >= WARN) return "#f59e0b";
    return "#22c55e";
  }

  function stateOf() {
    if (!payload) return { color: "#9ca3af", title: "OpenCode Go：正在查询用量…" };
    if (payload.ok === false) {
      return {
        color: "#ef4444",
        title: `OpenCode Go：查询失败 [${payload.code}] ${payload.message}${payload.hint ? "\n" + payload.hint : ""}`,
      };
    }
    let worst = 0;
    for (const w of payload.windows) worst = Math.max(worst, w.percent);
    return { color: tone(worst), title: "OpenCode Go 套餐用量（点击查看详情）" };
  }

  function summary() {
    if (!payload) return "Go …";
    if (payload.ok === false) return "Go 查询失败";
    return "Go " + payload.windows.map((w) => `${w.narrow} ${fmt(w.percent)}%`).join(" · ");
  }

  function fmt(n) {
    return Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10);
  }

  function rel(iso) {
    if (!iso) return "";
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return "";
    const diff = t - Date.now();
    if (diff <= 0) return "已到期";
    const mins = Math.round(diff / 60000);
    const d = Math.floor(mins / 1440);
    const h = Math.floor((mins % 1440) / 60);
    const m = mins % 60;
    const parts = [];
    if (d) parts.push(`${d} 天`);
    if (h) parts.push(`${h} 小时`);
    if (!d && m) parts.push(`${m} 分钟`);
    return (parts.join(" ") || "不到 1 分钟") + "后重置";
  }

  function norm(s) {
    return String(s || "")
      .toLowerCase()
      .replace(/\s+/g, "");
  }

  /** 当前选中的模型名（模型选择器触发器上的文字）。 */
  function modelLabel() {
    const el = document.querySelector(MODEL);
    return el ? String(el.textContent || "").trim() : "";
  }

  /**
   * 当前模型是否属于 OpenCode。模型列表拿不到时（配置为空/读取失败）宁可显示，
   * 至少功能不会因为判定不出来而消失。
   */
  function isOpencodeModel() {
    if (!models.length) return true;
    const label = norm(modelLabel());
    if (!label) return false;
    return models.some((m) => {
      const n = norm(m);
      return n && (label.includes(n) || n.includes(label));
    });
  }

  function buildPill() {
    const pill = document.createElement("button");
    pill.id = ID;
    pill.type = "button";
    pill.style.cssText = [
      "all:unset",
      "display:inline-flex",
      "align-items:center",
      "align-self:center",
      "gap:5px",
      "padding:0 6px",
      "margin-left:2px",
      "border-radius:6px",
      "line-height:1",
      "font-family:inherit",
      "color:inherit",
      "opacity:.8",
      "cursor:pointer",
      "white-space:nowrap",
      "user-select:none",
      "transition:opacity .15s,background .15s",
    ].join(";");
    pill.addEventListener("mouseenter", () => {
      pill.style.opacity = "1";
      pill.style.background = dark() ? "rgba(255,255,255,.08)" : "rgba(0,0,0,.05)";
    });
    pill.addEventListener("mouseleave", () => {
      pill.style.opacity = ".8";
      pill.style.background = "transparent";
    });
    pill.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      togglePanel(pill);
    });
    return pill;
  }

  /** 字号/行高/字体跟随模型选择器，避免比旁边文字小一号。 */
  function syncTypography(pill) {
    const src = document.querySelector(MODEL) || document.querySelector(ANCHOR);
    if (!src) return;
    try {
      const cs = getComputedStyle(src);
      if (cs.fontSize) pill.style.fontSize = cs.fontSize;
      if (cs.fontFamily) pill.style.fontFamily = cs.fontFamily;
      if (cs.lineHeight && cs.lineHeight !== "normal") pill.style.lineHeight = cs.lineHeight;
      if (cs.fontWeight) pill.style.fontWeight = cs.fontWeight === "400" ? "400" : cs.fontWeight;
    } catch {
      /* 拿不到计算样式就沿用默认 */
    }
  }

  function ensurePanel() {
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;
    panel = document.createElement("div");
    panel.id = PANEL_ID;
    panel.style.cssText = [
      "position:fixed",
      "z-index:2147483000",
      "min-width:250px",
      "padding:10px 12px",
      "border-radius:10px",
      "font-size:12px",
      "line-height:1.6",
      "box-shadow:0 8px 28px rgba(0,0,0,.22)",
      "display:none",
      "font-family:inherit",
    ].join(";");
    document.body.appendChild(panel);
    return panel;
  }

  function closePanel() {
    open = false;
    const panel = document.getElementById(PANEL_ID);
    if (panel) panel.style.display = "none";
  }

  function togglePanel(pill) {
    const panel = ensurePanel();
    open = !open;
    if (!open) {
      panel.style.display = "none";
      return;
    }
    renderPanel(panel);
    const r = pill.getBoundingClientRect();
    panel.style.display = "block";
    const pr = panel.getBoundingClientRect();
    panel.style.left = Math.max(8, Math.min(r.left, window.innerWidth - pr.width - 8)) + "px";
    panel.style.top = Math.max(8, r.top - pr.height - 8) + "px";
    setTimeout(() => {
      const close = (ev) => {
        if (!panel.contains(ev.target) && ev.target !== pill) {
          panel.style.display = "none";
          open = false;
          document.removeEventListener("mousedown", close, true);
        }
      };
      document.addEventListener("mousedown", close, true);
    }, 0);
  }

  function renderPanel(panel) {
    const isDark = dark();
    panel.style.background = isDark ? "#1f1f23" : "#ffffff";
    panel.style.color = isDark ? "#e5e7eb" : "#111827";
    panel.style.border = `1px solid ${isDark ? "rgba(255,255,255,.12)" : "rgba(0,0,0,.08)"}`;

    if (!payload) {
      panel.textContent = "正在查询…";
      return;
    }
    panel.innerHTML = "";
    if (payload.ok === false) {
      const t = document.createElement("div");
      t.style.fontWeight = "600";
      t.textContent = `查询失败 [${payload.code}]`;
      const m = document.createElement("div");
      m.style.opacity = ".75";
      m.style.whiteSpace = "pre-wrap";
      m.textContent = payload.message + (payload.hint ? "\n" + payload.hint : "");
      panel.append(t, m);
      return;
    }

    const head = document.createElement("div");
    head.style.cssText = "font-weight:600;margin-bottom:8px;display:flex;justify-content:space-between;gap:12px";
    head.textContent = "OpenCode Go 用量";
    panel.appendChild(head);

    for (const w of payload.windows) {
      const row = document.createElement("div");
      row.style.cssText = "margin:6px 0";

      const top = document.createElement("div");
      top.style.cssText = "display:flex;justify-content:space-between;gap:12px;margin-bottom:3px";
      const name = document.createElement("span");
      name.textContent = w.label;
      const val = document.createElement("span");
      val.style.cssText = `font-variant-numeric:tabular-nums;color:${tone(w.percent)}`;
      val.textContent = `${fmt(w.percent)}% 已用`;
      top.append(name, val);

      const track = document.createElement("div");
      track.style.cssText = `height:5px;border-radius:3px;overflow:hidden;background:${
        isDark ? "rgba(255,255,255,.12)" : "rgba(0,0,0,.08)"
      }`;
      const fill = document.createElement("div");
      fill.style.cssText = `height:100%;width:${Math.max(0, Math.min(100, w.percent))}%;background:${tone(w.percent)};border-radius:3px`;
      track.appendChild(fill);

      row.append(top, track);
      if (w.resetsAt) {
        const reset = document.createElement("div");
        reset.style.cssText = "opacity:.6;font-size:11px;margin-top:2px";
        reset.textContent = rel(w.resetsAt);
        row.appendChild(reset);
      }
      panel.appendChild(row);
    }

    const foot = document.createElement("div");
    foot.style.cssText = "opacity:.5;font-size:11px;margin-top:8px;display:flex;justify-content:space-between;gap:12px";
    const left = document.createElement("span");
    left.textContent = "凭据 " + (payload.credential || "-");
    const right = document.createElement("span");
    right.textContent = payload.fetchedAt ? new Date(payload.fetchedAt).toLocaleTimeString() : "";
    foot.append(left, right);
    panel.appendChild(foot);
  }

  function render() {
    const pill = document.getElementById(ID);
    if (!pill) return;
    const s = stateOf();
    pill.title = s.title;
    const dot = pill.firstElementChild;
    if (dot) dot.style.background = s.color;
    const text = pill.lastElementChild;
    if (text) text.textContent = summary();
    if (open) {
      const panel = document.getElementById(PANEL_ID);
      if (panel) renderPanel(panel);
    }
  }

  function mount() {
    const anchor = document.querySelector(ANCHOR);
    let pill = document.getElementById(ID);

    // 不在 OpenCode 模型下就彻底不显示（关掉面板、移除节点）
    if (!isOpencodeModel()) {
      closePanel();
      if (pill) pill.remove();
      return;
    }

    if (!anchor) {
      // 兜底：找不到工具栏时固定右下角，至少可用
      if (!pill) {
        pill = buildPill();
        pill.style.position = "fixed";
        pill.style.right = "12px";
        pill.style.bottom = "12px";
        pill.style.zIndex = "2147482999";
        pill.style.background = dark() ? "rgba(40,40,44,.92)" : "rgba(255,255,255,.94)";
        pill.style.boxShadow = "0 2px 10px rgba(0,0,0,.18)";
        document.body.appendChild(pill);
      }
      syncTypography(pill);
      render();
      return;
    }

    if (pill && pill.parentElement === anchor.parentElement) {
      syncTypography(pill);
      render();
      return;
    }
    if (pill) pill.remove();
    pill = buildPill();
    const dot = document.createElement("span");
    dot.style.cssText = "width:6px;height:6px;border-radius:50%;background:#9ca3af;flex:none";
    const label = document.createElement("span");
    label.style.cssText = "font-variant-numeric:tabular-nums";
    label.textContent = "Go";
    pill.append(dot, label);
    anchor.parentElement.insertBefore(pill, anchor.nextSibling);
    syncTypography(pill);
    render();
  }

  function scheduleMount() {
    if (remountTimer) return;
    remountTimer = setTimeout(() => {
      remountTimer = 0;
      try {
        mount();
      } catch {
        /* DOM 还没准备好，下次 observer 再试 */
      }
    }, 120);
  }

  window.__ocgPush = function (next) {
    payload = next;
    if (next && Array.isArray(next.models)) models = next.models;
    scheduleMount();
    render();
  };

  // characterData：模型名变化（切换模型）时文字节点改动不一定触发 childList
  observer = new MutationObserver(scheduleMount);
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  window.addEventListener("resize", () => {
    if (open) closePanel();
  });

  scheduleMount();
})();
