/**
 * 下载器：把一条直链，安安稳稳放到用户挑的文件夹里。
 *
 * 真正的字节搬运在启动器那边，这里只负责三件事：
 * 问清楚要下什么、把用户的选择记住、把后台的进度翻译成人能看懂的一句话。
 */

const STORE_KEY = "novalink.downloader.state.v1";
const MAX_RECENT = 4;
const MAX_HISTORY = 20;
const POLL_MS = 700;

/** 原版启动器自己那条资源下载通道的进度任务前缀。 */
const STOCK_TASK_PREFIX = "res-download-";

function tauriInvoke(command, args) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) return Promise.reject(new Error("当前窗口没有连上启动器"));
  return invoke(command, args);
}

function fileNameFromUrl(raw) {
  try {
    const path = new URL(raw).pathname;
    const last = decodeURIComponent(path.split("/").filter(Boolean).pop() || "");
    return last || "download.bin";
  } catch {
    return "download.bin";
  }
}

/** 这些是面板自己的形状，和启动器的 Task 保持同名，少一层翻译 */
function emptyTask() {
  return {
    id: "",
    url: "",
    name: "",
    dir: "",
    path: "",
    total: 0,
    done: 0,
    speed: 0,
    state: "running",
    phase: "正在连接",
    error: "",
    at: Date.now(),
  };
}

function isText(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function readStore() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  const digits = size >= 100 || unit === 0 ? 0 : 1;
  return `${size.toFixed(digits)} ${units[unit]}`;
}

function formatSpeed(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return "";
  return `${formatBytes(value)}/s`;
}

function percentOf(task) {
  if (!task.total) return null;
  return Math.max(0, Math.min(100, Math.round((task.done / task.total) * 100)));
}

function normalizeUrl(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return `https://${value}`;
  return value;
}

function looksHttp(url) {
  return /^https?:\/\//i.test(url);
}

function hostNameOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return "这个地址";
  }
}

function errorText(error, fallback) {
  const raw = String((error && error.message) || error || "").trim();
  if (!raw) return fallback;
  // Tauri 的报错有时带一层前缀，留最后一句最像人话的
  const tail = raw.split(/\n/).filter(Boolean).pop() || raw;
  return tail.replace(/^Error:\s*/i, "").slice(0, 120);
}

/**
 * @param {PluginHost} host
 */
export async function init(host) {
  // 原版 0.1.4 的插件运行时没有把 ui.css 注入页面，样式得自己补一次；
  // 宿主带这个命令就直接取插件目录里的样式，取不到也不影响功能。
  void (async () => {
    try {
      const css = await tauriInvoke("lumen_plugin_style", { id: "novalink-downloader" });
      if (!css) return;
      // 插件被重新装载时，旧的样式标签不能留成第二份
      document.querySelectorAll('style[data-plugin="novalink-downloader"]').forEach((old) => old.remove());
      const tag = document.createElement("style");
      tag.dataset.plugin = "novalink-downloader";
      tag.textContent = css;
      document.head.appendChild(tag);
    } catch {
      // 没有样式命令就保持原生控件外观，下载本身照常
    }
  })();
  const saved = readStore();
  const recentDirs = Array.isArray(saved.dirs)
    ? saved.dirs.filter(isText).slice(0, MAX_RECENT)
    : [];
  const finishedTasks = Array.isArray(saved.tasks)
    ? saved.tasks
        .filter((task) => task && isText(task.name) && task.state !== "running")
        .slice(0, MAX_HISTORY)
    : [];

  const state = {
    open: false,
    supported: true,
    mode: "unknown",
    busy: false,
    dirs: recentDirs,
    tasks: finishedTasks,
    threads: 0,
    probeName: "",
    probeSize: 0,
    probeToken: 0,
  };

  let root = null;
  let trigger = null;
  let listEl = null;
  let poller = 0;
  let progressBound = false;
  let unlistenProgress = null;
  let lastFocus = null;

  ensureProgressListener();

  const $ = (selector) => root && root.querySelector(selector);

  /* ---------------- 持久化 ---------------- */

  function saveStore() {
    try {
      const tasks = state.tasks
        .filter((task) => task.state !== "running")
        .slice(0, MAX_HISTORY)
        .map((task) => ({
          id: task.id,
          url: task.url,
          name: task.name,
          dir: task.dir,
          path: task.path,
          total: task.total,
          done: task.done,
          state: task.state,
          error: task.error,
          at: task.at,
        }));
      localStorage.setItem(
        STORE_KEY,
        JSON.stringify({ dirs: state.dirs.slice(0, MAX_RECENT), tasks }),
      );
    } catch {
      // 记不住就记不住，别为了偏好把下载本身弄坏
    }
  }

  function rememberDir(dir) {
    if (!isText(dir)) return;
    state.dirs = [dir, ...state.dirs.filter((item) => item !== dir)].slice(0, MAX_RECENT);
    saveStore();
    renderDirs();
  }

  /* ---------------- 提示 ---------------- */

  function toast(text, kind = "ok") {
    host.invoke("toast", { text, kind }).catch(() => {});
  }

  function setError(text) {
    const box = $("#nl-dl-error");
    if (!box) return;
    box.textContent = text || "";
    box.classList.toggle("is-on", Boolean(text));
  }

  /* ---------------- 骨架 ---------------- */

  const ICONS = {
    download:
      '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v10"/><path d="m8 11 4 4 4-4"/><path d="M4 19h16"/></svg>',
    close:
      '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="m6 6 12 12M18 6 6 18"/></svg>',
    link:
      '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M10 13a4 4 0 0 0 5.7.3l2-2a4 4 0 0 0-5.7-5.7l-1.2 1.2"/><path d="M14 11a4 4 0 0 0-5.7-.3l-2 2a4 4 0 0 0 5.7 5.7l1.2-1.2"/></svg>',
    folder:
      '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M3.5 7.5A1.5 1.5 0 0 1 5 6h4l2 2h8a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z"/></svg>',
    spark:
      '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 13h4l1.5-6 3 12 1.5-6h4"/></svg>',
    arrow:
      '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h15"/><path d="m14 7 5 5-5 5"/></svg>',
    check:
      '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
    alert:
      '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M12 8v5"/><path d="M12 16.5v.1"/><circle cx="12" cy="12" r="9"/></svg>',
    stop:
      '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>',
    open:
      '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6"/><path d="m20 4-9 9"/><path d="M19 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h4"/></svg>',
    retry:
      '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10a8 8 0 1 1 2.3 6"/><path d="M4 4v6h6"/></svg>',
  };

  function ensureDrawer() {
    if (root) return root;
    root = document.createElement("div");
    root.className = "nl-dl-root";
    root.style.zIndex = "2147483647";
    root.innerHTML = `
      <div class="nl-dl-scrim" data-close="1"></div>
      <aside class="nl-dl-drawer" role="dialog" aria-modal="true" aria-labelledby="nl-dl-title" aria-hidden="true">
        <header class="nl-dl-head">
          <span class="nl-dl-mark" aria-hidden="true">${ICONS.download}</span>
          <div class="nl-dl-heading">
            <h2 id="nl-dl-title">下载器</h2>
            <p>把链接里的文件，安稳放到你选的位置。</p>
          </div>
          <button type="button" class="nl-dl-close" aria-label="关闭下载器">${ICONS.close}</button>
        </header>

        <div class="nl-dl-body">
          <section class="nl-dl-card" aria-label="新建下载">
            <form class="nl-dl-form" novalidate>
              <label class="nl-dl-label" for="nl-dl-url">下载链接</label>
              <div class="nl-dl-field">
                <span class="nl-dl-field-icon" aria-hidden="true">${ICONS.link}</span>
                <input id="nl-dl-url" name="url" type="text" inputmode="url" spellcheck="false"
                  autocomplete="off" placeholder="粘贴 http / https 直链" />
              </div>
              <p class="nl-dl-hint" data-probe-hint>支持常见的文件直链，粘贴后就能开始。</p>

              <label class="nl-dl-label" for="nl-dl-name">保存为 <span>可留空</span></label>
              <input id="nl-dl-name" name="name" class="nl-dl-input" type="text" spellcheck="false"
                autocomplete="off" placeholder="留空就用链接里的文件名" />

              <label class="nl-dl-label">下载位置</label>
              <div class="nl-dl-dirrow">
                <div class="nl-dl-field nl-dl-dirfield">
                  <span class="nl-dl-field-icon" aria-hidden="true">${ICONS.folder}</span>
                  <input id="nl-dl-dir" name="dir" type="text" spellcheck="false" autocomplete="off"
                    placeholder="选一个文件夹" />
                </div>
                <button type="button" class="nl-dl-choose">选择</button>
              </div>
              <div class="nl-dl-recents" data-recents hidden></div>

              <div class="nl-dl-threadnote">
                <span class="nl-dl-threadicon" aria-hidden="true">${ICONS.spark}</span>
                <span>多线程下载</span>
                <b data-threads>自动</b>
                <em id="nl-dl-thread-hint">线程数跟随启动器设置</em>
              </div>

              <p class="nl-dl-error" id="nl-dl-error" role="alert"></p>
              <button type="submit" class="nl-dl-start">
                <span class="nl-dl-starttext">开始下载</span>
                <span class="nl-dl-spinner" aria-hidden="true"></span>
                <span class="nl-dl-starticon" aria-hidden="true">${ICONS.arrow}</span>
              </button>
            </form>
          </section>

          <section class="nl-dl-tasks" aria-label="下载任务">
            <div class="nl-dl-sectionhead">
              <h3>下载任务</h3>
              <button type="button" class="nl-dl-clear" hidden>清空记录</button>
            </div>
            <div class="nl-dl-list" data-list></div>
          </section>
        </div>
      </aside>
    `;
    document.body.appendChild(root);
    listEl = root.querySelector("[data-list]");
    bindDrawer();
    return root;
  }

  function ensureTrigger() {
    const point = host.getMountPoint("nav.footer");
    if (!point) return null;
    const existing = point.querySelector(".nl-dl-trigger");
    if (existing) {
      trigger = existing;
      return existing;
    }
    const button = document.createElement("button");
    button.type = "button";
    button.className = "nav nl-dl-trigger";
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-expanded", "false");
    button.innerHTML = `${ICONS.download}<span>下载器</span>`;
    button.addEventListener("click", () => (state.open ? close() : open()));
    point.appendChild(button);
    trigger = button;
    return button;
  }

  /* ---------------- 开关与焦点 ---------------- */

  function open() {
    try {
      ensureDrawer();
      lastFocus = document.activeElement;
      state.open = true;
      root.classList.add("is-open");
      root.style.display = "block";
      root.style.opacity = "1";
      root.style.visibility = "visible";
      document.body.classList.add("nl-dl-lock");
      const drawer = root.querySelector(".nl-dl-drawer");
      if (drawer) drawer.setAttribute("aria-hidden", "false");
      if (trigger) trigger.setAttribute("aria-expanded", "true");
      setError("");
      refreshThreads();
      ensureDefaultDir();
      window.setTimeout(() => {
        const url = $("#nl-dl-url");
        if (url && !url.value) url.focus({ preventScroll: true });
      }, 280);
    } catch (error) {
      toast(errorText(error, "下载器没能打开，稍后再试。"), "warn");
    }
  }

  function close() {
    if (!state.open) return;
    state.open = false;
    root.classList.remove("is-open");
    document.body.classList.remove("nl-dl-lock");
    const drawer = root.querySelector(".nl-dl-drawer");
    if (drawer) drawer.setAttribute("aria-hidden", "true");
    if (trigger) trigger.setAttribute("aria-expanded", "false");
    if (lastFocus && typeof lastFocus.focus === "function") {
      lastFocus.focus({ preventScroll: true });
    }
  }

  function bindDrawer() {
    root.querySelector("[data-close]").addEventListener("click", close);
    root.querySelector(".nl-dl-close").addEventListener("click", close);
    root.querySelector(".nl-dl-form").addEventListener("submit", (event) => {
      event.preventDefault();
      void startDownload();
    });
    root.querySelector(".nl-dl-choose").addEventListener("click", () => void chooseDir());
    root.querySelector(".nl-dl-clear").addEventListener("click", () => {
      state.tasks = state.tasks.filter((task) => task.state === "running");
      saveStore();
      renderTasks();
      toast("记录已经清掉了", "ok");
    });
    const url = $("#nl-dl-url");
    url.addEventListener("input", () => {
      clearProbe();
      setError("");
    });
    url.addEventListener("blur", () => {
      const value = normalizeUrl(url.value);
      if (looksHttp(value) && value.length > 12) void probe(value, { quiet: true });
    });
    $("#nl-dl-dir").addEventListener("input", () => setError(""));
    root.addEventListener("keydown", onKeydown);
  }

  function onKeydown(event) {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== "Tab") return;
    const focusable = [...root.querySelectorAll(
      'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )].filter((node) => node.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  /* ---------------- 线程数与默认位置 ---------------- */

  async function refreshThreads() {
    const label = $("[data-threads]");
    const hint = $("#nl-dl-thread-hint");
    if (hint) hint.textContent = "读取中…";
    try {
      const count = await host.invoke("download.threads");
      state.threads = Number(count) || 0;
      state.supported = true;
      state.mode = "full";
    } catch {
      // 原版启动器没有下载插件的后台命令，但自带一条资源下载通道；
      // 线程数读不到也不影响下载，门闩在启动器里按设置生效。
      state.mode = "stock";
      state.supported = true;
      try {
        const env = await tauriInvoke("lumen_env");
        state.threads = Number(env && env.downloadThreads) || 0;
      } catch {
        state.threads = 0;
      }
    }
    if (label) {
      label.textContent = state.threads > 0 ? `${state.threads} 路` : "自动";
    }
    if (hint) {
      hint.textContent = state.threads > 0
        ? `启动器设置：${state.threads} 线程`
        : "跟随启动器设置";
    }
    const start = $(".nl-dl-start");
    if (start) {
      start.disabled = !state.supported;
      start.title = state.supported ? "" : "当前启动器版本还没带下载能力";
    }
    if (!state.supported) {
      setError("这个启动器版本还没带下载能力，更新后再试。");
    }
    renderTasks();
  }

  async function ensureDefaultDir() {
    const input = $("#nl-dl-dir");
    if (!input || input.value.trim()) return;
    if (state.dirs.length) {
      input.value = state.dirs[0];
      return;
    }
    try {
      const dir = await host.invoke("download.defaultDir");
      if (isText(dir) && !input.value.trim()) input.value = dir;
    } catch {
      // 原版没有默认目录命令，退回系统下载文件夹；拿不到就让用户自己选
      try {
        const dir = await window.__TAURI__.path.downloadDir();
        if (isText(dir) && !input.value.trim()) {
          input.value = dir;
          rememberDir(dir);
        }
      } catch {
        // 不知道默认目录也不要紧，用户自己选一个就行
      }
    }
  }

  async function chooseDir() {
    const current = $("#nl-dl-dir").value.trim() || state.dirs[0] || "";
    try {
      const picked = state.mode === "stock"
        ? await tauriInvoke("lumen_pick_dir", { kind: "mods", id: null })
        : await host.invoke("download.pickDir", { start: current || null });
      if (isText(picked)) {
        $("#nl-dl-dir").value = picked;
        rememberDir(picked);
        setError("");
      }
    } catch (error) {
      toast(errorText(error, "打不开选择窗口，直接输入路径也可以。"), "warn");
    }
  }

  /* ---------------- 链接探测 ---------------- */

  function clearProbe() {
    state.probeName = "";
    state.probeSize = 0;
    state.probeToken += 1;
    const hint = $("[data-probe-hint]");
    if (hint) hint.textContent = "支持常见的文件直链，粘贴后就能开始。";
  }

  async function probe(url, options = {}) {
    const token = ++state.probeToken;
    const hint = $("[data-probe-hint]");
    if (hint && !options.quiet) hint.textContent = "正在看看这个文件有多大…";
    if (state.mode === "stock") {
      // 原版没有探测命令；它会在下载时自己问大小，这里先按链接里的文件名给个准话。
      if (hint) hint.textContent = `将保存为 ${fileNameFromUrl(url)}`;
      return null;
    }
    try {
      const result = await host.invoke("download.probe", { url });
      if (token !== state.probeToken) return null;
      state.probeName = isText(result && result.name) ? result.name : "";
      state.probeSize = Number(result && result.size) || 0;
      if (hint) {
        const size = state.probeSize > 0 ? formatBytes(state.probeSize) : "大小未知";
        hint.textContent = state.probeName
          ? `将保存为 ${state.probeName} · ${size}`
          : `文件大小 ${size}，开始后按实际内容保存。`;
      }
      return result;
    } catch (error) {
      if (token !== state.probeToken) return null;
      if (hint) hint.textContent = "先开始也行，文件名和大小会在下载时补上。";
      if (!options.quiet) setError(errorText(error, "这个链接读不出文件信息，确认一下是不是直链。"));
      return null;
    }
  }

  /* ---------------- 下载 ---------------- */

  async function startDownload() {
    if (state.busy) return;
    if (!state.supported) {
      setError("这个启动器版本还没带下载能力，更新后再试。");
      return;
    }

    const url = normalizeUrl($("#nl-dl-url").value);
    if (!url) {
      setError("先粘一条下载链接，再开始。");
      $("#nl-dl-url").focus();
      return;
    }
    if (!looksHttp(url)) {
      setError("只支持 http 或 https 的直链，换一条链接试试。");
      $("#nl-dl-url").focus();
      return;
    }
    const dir = $("#nl-dl-dir").value.trim();
    if (!dir) {
      setError("还没选保存位置，先挑一个文件夹。");
      $("#nl-dl-dir").focus();
      return;
    }

    const typedName = $("#nl-dl-name").value.trim();
    setBusy(true);
    setError("");
    try {
      if (state.mode === "stock") {
        const filename = typedName || state.probeName || fileNameFromUrl(url);
        await tauriInvoke("lumen_res_download", {
          url,
          dir,
          filename,
          label: filename,
          size: state.probeSize > 0 ? state.probeSize : null,
        });

        const task = {
          ...emptyTask(),
          id: `stock-${Date.now()}`,
          url,
          name: filename,
          dir,
          total: state.probeSize,
          backendLabel: `下载 ${filename}`,
          at: Date.now(),
        };
        state.tasks = [task, ...state.tasks.filter((item) => item.id !== task.id)];
        rememberDir(dir);
        renderTasks();
        ensureProgressListener();

        $("#nl-dl-url").value = "";
        $("#nl-dl-name").value = "";
        clearProbe();
        toast(`开始下载 ${task.name}`, "ok");
        $("#nl-dl-url").focus();
        return;
      }

      let probed = null;
      if (!typedName || !state.probeName) probed = await probe(url, { quiet: true });
      const filename = typedName || state.probeName || (probed && probed.name) || null;
      const size = state.probeSize > 0 ? state.probeSize : 0;

      const started = await host.invoke("download.start", {
        url,
        dir,
        filename,
        size: size || null,
      });

      const task = {
        ...emptyTask(),
        id: String(started.taskId),
        url,
        name: String(started.name || filename || "download.bin"),
        dir,
        path: String(started.path || ""),
        total: size,
        at: Date.now(),
      };
      state.tasks = [task, ...state.tasks.filter((item) => item.id !== task.id)];
      rememberDir(dir);
      renderTasks();
      startPolling();

      $("#nl-dl-url").value = "";
      $("#nl-dl-name").value = "";
      clearProbe();
      toast(`开始下载 ${task.name}`, "ok");
      $("#nl-dl-url").focus();
    } catch (error) {
      setError(errorText(error, "这次没开始成功，检查一下链接和保存位置。"));
    } finally {
      setBusy(false);
    }
  }

  function setBusy(busy) {
    state.busy = busy;
    const button = $(".nl-dl-start");
    if (!button) return;
    button.classList.toggle("is-busy", busy);
    button.disabled = busy || !state.supported;
    const text = $(".nl-dl-starttext");
    if (text) text.textContent = busy ? "正在开始" : "开始下载";
  }

  function startPolling() {
    if (poller) return;
    poller = window.setInterval(() => void poll(), POLL_MS);
    void poll();
  }

  function stopPolling() {
    if (!poller) return;
    window.clearInterval(poller);
    poller = 0;
  }

  /**
   * 原版启动器的资源下载进度也发在同一个事件里；只认 res-download 前缀，
   * 按启动时记下的标签认领，避免把其它资源下载混进这份列表。
   */
  function ensureProgressListener() {
    if (progressBound) return;
    const t = window.__TAURI__;
    if (!t?.event?.listen) return;
    progressBound = true;
    t.event.listen("progress://update", (event) => handleStockProgress(event.payload)).then((off) => {
      if (progressBound) unlistenProgress = off;
      else off();
    });
  }

  function handleStockProgress(rows) {
    if (!Array.isArray(rows) || !state.tasks.length) return;
    const stock = rows.filter(
      (row) => row && typeof row.id === "string" && row.id.startsWith(STOCK_TASK_PREFIX),
    );
    if (!stock.length) return;

    let changed = false;
    const completed = [];
    for (const task of state.tasks) {
      if (!task.backendLabel) continue;
      const claimed = new Set(
        state.tasks
          .filter((item) => item !== task && item.backendId)
          .map((item) => item.backendId),
      );
      const row =
        stock.find((item) => item.id === task.backendId) ||
        stock.find((item) => item.label === task.backendLabel && !claimed.has(item.id));
      if (!row) continue;
      task.backendId = row.id;
      const before = `${task.state}|${task.done}|${task.total}|${task.phase}`;
      task.done = Number(row.done) || 0;
      task.total = Number(row.total) || task.total || 0;
      task.speed = Number(row.speed) || 0;
      task.phase = String(row.phase || task.phase);
      if (row.state === "done") {
        if (task.state !== "done") {
          task.state = "done";
          task.done = task.total || task.done;
          completed.push(task.name);
        }
      } else if (row.state === "error") {
        if (task.state !== "error") {
          task.state = "error";
          task.error = String(row.error || "下载没有完成，再试一次。");
        }
      } else if (row.state === "cancelled") {
        task.state = "cancelled";
      }
      if (`${task.state}|${task.done}|${task.total}|${task.phase}` !== before) changed = true;
      patchTask(task);
    }
    if (!changed) return;
    saveStore();
    renderTasks();
    if (completed.length) toast(`${completed[0]} 下好了`, "ok");
  }

  async function poll() {
    const running = state.tasks.filter((task) => task.state === "running");
    if (!running.length) {
      stopPolling();
      return;
    }
    const ids = running.map((task) => task.id);
    try {
      const rows = await host.invoke("download.tasks", { ids });
      const byId = new Map((Array.isArray(rows) ? rows : []).map((row) => [row.id, row]));
      const completed = [];
      let settled = false;
      for (const task of running) {
        const row = byId.get(task.id);
        if (!row) continue;
        task.done = Number(row.done) || 0;
        task.total = Number(row.total) || task.total || 0;
        task.speed = Number(row.speed) || 0;
        task.phase = String(row.phase || task.phase);
        if (row.state === "done") {
          task.state = "done";
          task.done = task.total || task.done;
          task.finishedAt = Date.now();
          completed.push(task.name);
          settled = true;
        } else if (row.state === "error") {
          task.state = "error";
          task.error = String(row.error || "下载没有完成，再试一次。");
          settled = true;
        } else if (row.state === "cancelled") {
          task.state = "cancelled";
          settled = true;
        }
        patchTask(task);
      }
      if (settled) {
        saveStore();
        renderTasks();
        if (completed.length) toast(`${completed[0]} 下好了`, "ok");
        if (!state.tasks.some((task) => task.state === "running")) stopPolling();
      }
    } catch {
      // 一次读不到进度不算失败，下一轮接着问
    }
  }

  async function cancelTask(id) {
    if (state.mode === "stock") {
      toast("原版启动器的下载只能等它跑完，没法单独停。", "warn");
      return;
    }
    const task = state.tasks.find((item) => item.id === id);
    if (!task) return;
    try {
      await host.invoke("download.cancel", { id });
      task.phase = "正在停下";
      patchTask(task);
    } catch (error) {
      toast(errorText(error, "这一条停不下来，稍后再试。"), "warn");
    }
  }

  async function revealTask(id) {
    if (state.mode === "stock") {
      toast("去保存的文件夹里就能看到文件。", "warn");
      return;
    }
    const task = state.tasks.find((item) => item.id === id);
    if (!task) return;
    try {
      await host.invoke("download.reveal", { path: task.path || task.dir });
    } catch (error) {
      toast(errorText(error, "文件可能被移动或删除了。"), "warn");
    }
  }

  async function retryTask(id) {
    const task = state.tasks.find((item) => item.id === id);
    if (!task) return;
    $("#nl-dl-url").value = task.url;
    $("#nl-dl-dir").value = task.dir;
    $("#nl-dl-name").value = task.name;
    state.tasks = state.tasks.filter((item) => item.id !== id);
    renderTasks();
    await startDownload();
  }

  function removeTask(id) {
    state.tasks = state.tasks.filter((task) => task.id !== id);
    saveStore();
    renderTasks();
  }

  /* ---------------- 任务列表 ---------------- */

  function renderDirs() {
    const box = $("[data-recents]");
    if (!box) return;
    box.replaceChildren();
    const dirs = state.dirs.slice(0, MAX_RECENT);
    box.hidden = dirs.length === 0;
    for (const dir of dirs) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "nl-dl-chip";
      chip.title = dir;
      chip.textContent = dir.split(/[\\/]/).filter(Boolean).pop() || dir;
      chip.addEventListener("click", () => {
        $("#nl-dl-dir").value = dir;
        rememberDir(dir);
        setError("");
      });
      box.appendChild(chip);
    }
  }

  function renderTasks() {
    if (!listEl) return;
    const clear = $(".nl-dl-clear");
    const hasFinished = state.tasks.some((task) => task.state !== "running");
    if (clear) clear.hidden = !hasFinished;
    listEl.replaceChildren();
    if (!state.tasks.length) {
      const empty = document.createElement("div");
      empty.className = "nl-dl-empty";
      empty.innerHTML = `
        <span class="nl-dl-emptyicon" aria-hidden="true">${ICONS.download}</span>
        <p>还没有下载任务</p>
        <small>贴一条链接，选个位置，就能开始。</small>
      `;
      listEl.appendChild(empty);
      return;
    }
    for (const task of state.tasks) listEl.appendChild(taskNode(task));
  }

  function taskNode(task) {
    const node = document.createElement("article");
    node.className = `nl-dl-task is-${task.state}`;
    node.dataset.id = task.id;
    node.innerHTML = `
      <div class="nl-dl-taskmain">
        <span class="nl-dl-taskicon" aria-hidden="true">${ICONS.download}</span>
        <div class="nl-dl-taskmeta">
          <b class="nl-dl-taskname" title="${escapeAttr(task.name)}">${escapeHtml(task.name)}</b>
          <small class="nl-dl-taskline"></small>
        </div>
        <button type="button" class="nl-dl-taskact" data-act="cancel" title="停止下载">${ICONS.stop}</button>
      </div>
      <div class="nl-dl-bar"><i></i></div>
      <div class="nl-dl-taskfoot">
        <span class="nl-dl-taskpath" title="${escapeAttr(task.dir)}">${escapeHtml(task.dir)}</span>
        <span class="nl-dl-taskpct"></span>
      </div>
    `;
    node.querySelector('[data-act="cancel"]').addEventListener("click", (event) => {
      const action = event.currentTarget.dataset.act;
      if (action === "cancel") void cancelTask(task.id);
      else if (action === "reveal") void revealTask(task.id);
      else if (action === "retry") void retryTask(task.id);
      else if (action === "remove") removeTask(task.id);
    });
    patchTaskNode(node, task);
    return node;
  }

  function patchTask(task) {
    if (!listEl) return;
    const node = [...listEl.querySelectorAll(".nl-dl-task")].find(
      (item) => item.dataset.id === task.id,
    );
    if (node) patchTaskNode(node, task);
  }

  function patchTaskNode(node, task) {
    const previous = node.dataset.state;
    node.dataset.state = task.state;
    node.className = `nl-dl-task is-${task.state}`;
    const line = node.querySelector(".nl-dl-taskline");
    const pct = node.querySelector(".nl-dl-taskpct");
    const fill = node.querySelector(".nl-dl-bar > i");
    const action = node.querySelector(".nl-dl-taskacts, .nl-dl-taskact");
    const icon = node.querySelector(".nl-dl-taskicon");
    const percent = percentOf(task);

    if (state.mode === "stock" && task.state === "running" && action) {
      action.remove();
    }

    if (fill) {
      fill.style.width = percent === null ? "34%" : `${percent}%`;
      fill.classList.toggle("is-waiting", task.state === "running" && percent === null);
    }
    if (pct) {
      if (task.state === "done") pct.textContent = "已完成";
      else if (task.state === "cancelled") pct.textContent = "已停下";
      else if (task.state === "error") pct.textContent = "没完成";
      else pct.textContent = percent === null ? "" : `${percent}%`;
    }
    if (line) {
      if (task.state === "done") {
        line.textContent = `已保存 · ${formatBytes(task.total || task.done)}`;
      } else if (task.state === "cancelled") {
        line.textContent = "已停下，没有留下半截文件";
      } else if (task.state === "error") {
        line.textContent = task.error || "下载没有完成，再试一次。";
      } else {
        const parts = [];
        parts.push(task.total ? `${formatBytes(task.done)} / ${formatBytes(task.total)}` : formatBytes(task.done));
        if (task.speed > 0) parts.push(formatSpeed(task.speed));
        else if (task.phase) parts.push(task.phase);
        line.textContent = parts.join(" · ");
      }
    }
    if (icon) {
      if (task.state === "done") icon.innerHTML = ICONS.check;
      else if (task.state === "error") icon.innerHTML = ICONS.alert;
      else icon.innerHTML = ICONS.download;
    }
    if (action && previous !== task.state) {
      const next = actionButtonFor(task);
      if (next) action.replaceWith(next);
      else action.remove();
    }
  }

  function actionButtonFor(task) {
    if (task.state === "done") {
      const holder = document.createElement("span");
      holder.className = "nl-dl-taskacts";
      if (state.mode !== "stock") {
        const open = document.createElement("button");
        open.type = "button";
        open.className = "nl-dl-taskact is-text";
        open.title = "打开所在位置";
        open.innerHTML = `${ICONS.open}<span>打开位置</span>`;
        open.addEventListener("click", (event) => {
          event.stopPropagation();
          void revealTask(task.id);
        });
        holder.append(open);
      }
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "nl-dl-taskact is-text is-quiet";
      remove.title = "从列表移除";
      remove.textContent = "移除";
      remove.addEventListener("click", (event) => {
        event.stopPropagation();
        removeTask(task.id);
      });
      holder.append(remove);
      return holder;
    }

    if (task.state === "error" || task.state === "cancelled") {
      const holder = document.createElement("span");
      holder.className = "nl-dl-taskacts";
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "nl-dl-taskact is-text";
      retry.title = "重新下载";
      retry.innerHTML = `${ICONS.retry}<span>重试</span>`;
      retry.addEventListener("click", (event) => {
        event.stopPropagation();
        void retryTask(task.id);
      });
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "nl-dl-taskact is-text is-quiet";
      remove.title = "从列表移除";
      remove.textContent = "移除";
      remove.addEventListener("click", (event) => {
        event.stopPropagation();
        removeTask(task.id);
      });
      holder.append(retry, remove);
      return holder;
    }

    if (state.mode === "stock") return null;

    const stop = document.createElement("button");
    stop.type = "button";
    stop.className = "nl-dl-taskact";
    stop.title = "停止下载";
    stop.innerHTML = ICONS.stop;
    stop.addEventListener("click", (event) => {
      event.stopPropagation();
      void cancelTask(task.id);
    });
    return stop;
  }

  /* ---------------- 工具 ---------------- */

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function escapeAttr(value) {
    return escapeHtml(value).replace(/"/g, "&quot;");
  }

  /* ---------------- 挂载 ---------------- */

  return {
    ui: {
      // 声明具体的锚点，宿主换页时会把导航重新画一遍，也能把入口补回来；
      // 写成无参 mount 会被当成“只挂一次”，切到设置页再回来入口就没了。
      mount: {
        "nav.footer"() {
          ensureTrigger();
          ensureDrawer();
          renderDirs();
          renderTasks();
          void refreshThreads();
        },
      },
    },
    dispose() {
      stopPolling();
      progressBound = false;
      if (unlistenProgress) {
        unlistenProgress();
        unlistenProgress = null;
      }
      close();
      if (root) root.remove();
      if (trigger) trigger.remove();
      document
        .querySelectorAll('style[data-plugin="novalink-downloader"]')
        .forEach((tag) => tag.remove());
      root = null;
      trigger = null;
      listEl = null;
    },
  };
}
