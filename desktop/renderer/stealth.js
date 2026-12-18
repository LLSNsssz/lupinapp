"use strict";
// Shell half of the stealth features: camouflage palette, disguise screen and one-line ticker.
// The main process owns colour sampling and the cursor watcher (see ../stealth.ts).
const STEALTH_STORAGE_KEY = "sticky.desktop.stealth";
const STEALTH_AUTO_HIDE_ORDER = ["off", "cover", "fold"];
const STEALTH_SKINS = ["sheet", "notepad", "code", "mail"];
const DEFAULT_SHELL_STEALTH = {
    camouflage: false,
    autoHide: "off",
    coverOpacity: 1,
    hideDelayMs: 250,
    disguiseSkin: "sheet",
    disguiseTitle: "",
    tickerCharsPerSecond: 14
};
const DISGUISE_DEFAULT_TITLES = {
    sheet: "주간업무보고.xlsx",
    notepad: "회의록.txt - 메모장",
    code: "report_utils.py",
    mail: "새 메시지"
};
const SHELL_PALETTE_PROPERTIES = [
    "--paper",
    "--paper-strip",
    "--surface",
    "--paper-edge",
    "--surface-edge",
    "--ink",
    "--ink-soft",
    "--accent",
    "--accent-strong",
    "--control-stroke",
    "--control-stroke-strong",
    "--control-fill",
    "--control-fill-hover"
];
const TICKER_FONT = "600 12px \"Malgun Gothic\", \"Segoe UI Variable\", sans-serif";
const DISGUISE_EXTRA_SHEET_ROWS = 24;
const READER_TEXT_CONTAINERS = [
    "#sticky-munpia-reader-content",
    "#novel_drawing",
    "#novel_text",
    "#novel_content",
    "#tEND",
    "#revContents",
    ".novel_view_area",
    ".novel_view",
    ".viewer_contents",
    ".episode-content",
    ".ep-content",
    ".viewer_body",
    ".read_area",
    ".view_content",
    ".episode_viewer"
];
const stealthRuntime = {
    settings: normalizeShellStealthSettings(loadJson(STEALTH_STORAGE_KEY, null)),
    palette: null,
    backdropRevision: 0,
    mode: "reader",
    content: null,
    extractRevision: 0,
    disguiseLayer: null,
    disguiseScroller: null,
    disguiseNameBox: null,
    disguiseFormula: null,
    disguiseStatus: null,
    disguiseSelected: -1,
    disguiseRefreshTimers: [],
    awaitingEpisode: false,
    awaitingEpisodeTimer: 0,
    ticker: {
        element: null,
        text: null,
        state: null,
        progress: null,
        lines: [],
        index: 0,
        timer: 0,
        paused: false,
        hovered: false,
        collapsedByTicker: false,
        entering: false,
        resizeTimer: 0
    }
};
function normalizeShellStealthSettings(raw) {
    const value = raw && typeof raw === "object" ? raw : {};
    const numberOr = (candidate, min, max, fallback) => {
        const numeric = Number(candidate);
        return Number.isFinite(numeric) ? clamp(numeric, min, max) : fallback;
    };
    return {
        camouflage: Boolean(value.camouflage),
        autoHide: STEALTH_AUTO_HIDE_ORDER.includes(value.autoHide)
            ? value.autoHide
            : DEFAULT_SHELL_STEALTH.autoHide,
        coverOpacity: numberOr(value.coverOpacity, 0.3, 1, DEFAULT_SHELL_STEALTH.coverOpacity),
        hideDelayMs: Math.round(numberOr(value.hideDelayMs, 0, 2000, DEFAULT_SHELL_STEALTH.hideDelayMs)),
        disguiseSkin: STEALTH_SKINS.includes(value.disguiseSkin)
            ? value.disguiseSkin
            : DEFAULT_SHELL_STEALTH.disguiseSkin,
        disguiseTitle: typeof value.disguiseTitle === "string" ? value.disguiseTitle.slice(0, 80) : "",
        tickerCharsPerSecond: Math.round(numberOr(value.tickerCharsPerSecond, 4, 40, DEFAULT_SHELL_STEALTH.tickerCharsPerSecond))
    };
}
// Async work re-reads the mode through this so TypeScript does not keep a stale narrowing.
function currentStealthMode() {
    return stealthRuntime.mode;
}
function getStealthSettingsPayload() {
    return { ...stealthRuntime.settings };
}
function initializeStealth() {
    buildTickerElement();
    applyShellStealthPalette(null);
    const api = window.stickyDesktop;
    if (!api) {
        return;
    }
    api.onStealthState((payload) => {
        applyStealthStatePayload(payload);
    });
    api.onOverlayStealthUpdate((nextSettings) => {
        updateStealthSettings(nextSettings);
    });
    api.onWindowState((value) => {
        // Expanding the strip by hand (double-clicking the title) leaves the ticker.
        if (currentStealthMode() === "ticker" && !value.collapsed && !stealthRuntime.ticker.entering) {
            void exitTickerMode({ restoreWindow: false });
        }
    });
    api.configureStealth(getStealthSettingsPayload());
    api.setStealthMode("reader");
    void api.getStealthState().then(applyStealthStatePayload).catch((error) => console.error(error));
    readerController.addEventListener("did-stop-loading", handleStealthReaderLoaded);
    readerController.addEventListener("did-navigate-in-page", handleStealthReaderLoaded);
    readerController.addEventListener("did-start-loading", () => {
        if (stealthRuntime.awaitingEpisode) {
            window.clearTimeout(stealthRuntime.awaitingEpisodeTimer);
            stealthRuntime.awaitingEpisodeTimer = window.setTimeout(() => {
                stealthRuntime.awaitingEpisode = false;
            }, 15000);
        }
    });
    window.addEventListener("resize", () => {
        if (currentStealthMode() !== "ticker") {
            return;
        }
        window.clearTimeout(stealthRuntime.ticker.resizeTimer);
        stealthRuntime.ticker.resizeTimer = window.setTimeout(() => {
            relayoutTicker();
        }, 160);
    });
}
function applyStealthStatePayload(payload) {
    if (!payload) {
        return;
    }
    stealthRuntime.palette = payload.palette ?? null;
    applyShellStealthPalette(stealthRuntime.palette);
    applyShellBackdrop(stealthRuntime.palette ? payload.backdrop ?? null : null);
}
// Camouflage's rebuilt backdrop is painted behind the whole shell; the reader view above it is
// transparent, so the window shows what is probably behind it instead of one flat colour.
function applyShellBackdrop(backdrop) {
    const root = document.documentElement;
    if (!backdrop) {
        if (stealthRuntime.backdropRevision !== 0) {
            stealthRuntime.backdropRevision = 0;
            root.style.removeProperty("--stealth-backdrop");
            document.body?.classList.remove("has-backdrop");
        }
        return;
    }
    if (backdrop.revision !== stealthRuntime.backdropRevision) {
        stealthRuntime.backdropRevision = backdrop.revision;
        root.style.setProperty("--stealth-backdrop", `url("${backdrop.image}")`);
    }
    document.body?.classList.add("has-backdrop");
}
function applyShellStealthPalette(palette) {
    const root = document.documentElement;
    if (!palette) {
        SHELL_PALETTE_PROPERTIES.forEach((name) => root.style.removeProperty(name));
        document.body?.classList.remove("is-camouflaged", "is-camo-dark");
        return;
    }
    root.style.setProperty("--paper", palette.paper);
    root.style.setProperty("--paper-strip", palette.paper);
    root.style.setProperty("--surface", palette.paper);
    root.style.setProperty("--paper-edge", `rgba(${palette.lineRgb}, 0.24)`);
    root.style.setProperty("--surface-edge", `rgba(${palette.lineRgb}, 0.18)`);
    root.style.setProperty("--ink", palette.ink);
    root.style.setProperty("--ink-soft", palette.inkSoft);
    root.style.setProperty("--accent", palette.inkSoft);
    root.style.setProperty("--accent-strong", palette.ink);
    root.style.setProperty("--control-stroke", `rgba(${palette.lineRgb}, 0.22)`);
    root.style.setProperty("--control-stroke-strong", `rgba(${palette.lineRgb}, 0.4)`);
    root.style.setProperty("--control-fill", `rgba(${palette.chipRgb}, 0.5)`);
    root.style.setProperty("--control-fill-hover", `rgba(${palette.chipRgb}, 0.8)`);
    document.body?.classList.add("is-camouflaged");
    document.body?.classList.toggle("is-camo-dark", palette.dark);
}
function updateStealthSettings(next) {
    const previous = stealthRuntime.settings;
    stealthRuntime.settings = normalizeShellStealthSettings({ ...previous, ...next });
    persistJson(STEALTH_STORAGE_KEY, stealthRuntime.settings);
    window.stickyDesktop?.configureStealth(getStealthSettingsPayload());
    if (currentStealthMode() === "disguise" && (previous.disguiseSkin !== stealthRuntime.settings.disguiseSkin
        || previous.disguiseTitle !== stealthRuntime.settings.disguiseTitle)) {
        const keepIndex = getDisguiseTopParagraphIndex();
        renderDisguiseLayer(keepIndex);
        publishDisguiseWindow(true);
    }
    if (currentStealthMode() === "ticker" && previous.tickerCharsPerSecond !== stealthRuntime.settings.tickerCharsPerSecond) {
        scheduleTickerAdvance();
    }
}
let stealthTitleFlashTimer = 0;
// The reader view sits above the shell's toast, so feedback is flashed in the memo title instead.
function showStealthToast(message) {
    const titleCopy = document.querySelector(".title-copy");
    if (!titleCopy || currentStealthMode() !== "reader") {
        return;
    }
    if (titleCopy.dataset.stealthOriginal === undefined) {
        titleCopy.dataset.stealthOriginal = titleCopy.textContent ?? "";
    }
    titleCopy.textContent = message;
    titleCopy.classList.add("is-stealth-flash");
    window.clearTimeout(stealthTitleFlashTimer);
    stealthTitleFlashTimer = window.setTimeout(() => {
        titleCopy.textContent = titleCopy.dataset.stealthOriginal ?? "";
        delete titleCopy.dataset.stealthOriginal;
        titleCopy.classList.remove("is-stealth-flash");
    }, 1600);
}
function toggleCamouflage() {
    updateStealthSettings({ camouflage: !stealthRuntime.settings.camouflage });
    showStealthToast(stealthRuntime.settings.camouflage ? "Camouflage on" : "Camouflage off");
}
function cycleAutoHide() {
    const index = STEALTH_AUTO_HIDE_ORDER.indexOf(stealthRuntime.settings.autoHide);
    const nextValue = STEALTH_AUTO_HIDE_ORDER[(index + 1) % STEALTH_AUTO_HIDE_ORDER.length];
    updateStealthSettings({ autoHide: nextValue });
    const labels = {
        off: "Auto hide off",
        cover: "Auto hide: cover",
        fold: "Auto hide: fold"
    };
    showStealthToast(labels[nextValue]);
}
function setStealthMode(mode) {
    if (mode !== "reader") {
        closeReadingHandoff();
    }
    stealthRuntime.mode = mode;
    document.body.classList.toggle("is-disguised", mode === "disguise");
    document.body.classList.toggle("is-ticker", mode === "ticker");
    window.stickyDesktop?.setStealthMode(mode);
    syncReaderBounds();
}
// ---------- reader text extraction ----------
function buildStealthTextScript() {
    return `
    (() => {
      const KNOWN = ${JSON.stringify(READER_TEXT_CONTAINERS)};
      const BLOCKED = "script, style, noscript, iframe, canvas, svg, img, picture, video, audio, form, button, input, textarea, select, nav, header, footer, aside, [aria-hidden='true'], [class*='comment'], [id*='comment'], [class*='advert'], [class*='banner']";

      function clean(text) {
        return String(text || "").replace(/\\u00a0/g, " ").replace(/[ \\t\\f\\v]+/g, " ").trim();
      }

      function linesOf(text) {
        return String(text || "").replace(/\\r/g, "").split(/\\n+/).map(clean).filter(Boolean);
      }

      function visibleText(element) {
        const text = element.innerText;
        return typeof text === "string" && text.trim() ? text : element.textContent || "";
      }

      let container = null;
      for (const selector of KNOWN) {
        const element = document.querySelector(selector);
        if (element instanceof HTMLElement && clean(visibleText(element)).length > 80) {
          container = element;
          break;
        }
      }

      let paragraphs = [];
      if (container) {
        paragraphs = linesOf(visibleText(container));
      } else {
        const selectors = ["article", "main", "[role='main']", "[id*='content']", "[class*='content']", "[id*='chapter']", "[class*='chapter']", "[id*='viewer']", "[class*='viewer']"];
        const candidates = [];
        selectors.forEach((selector) => {
          document.querySelectorAll(selector).forEach((element) => {
            if (element instanceof HTMLElement && !candidates.includes(element)) {
              candidates.push(element);
            }
          });
        });
        if (document.body) {
          candidates.push(document.body);
        }

        let best = null;
        for (const element of candidates) {
          const clone = element.cloneNode(true);
          clone.querySelectorAll(BLOCKED).forEach((node) => node.remove());
          clone.querySelectorAll("br").forEach((node) => node.replaceWith("\\n"));
          clone.querySelectorAll("p, div, li, section, article, h1, h2, h3, blockquote").forEach((node) => {
            node.append(document.createTextNode("\\n"));
          });
          const lines = linesOf(clone.textContent || "");
          const longLines = lines.filter((line) => line.length > 30).length;
          const linkText = clean([...element.querySelectorAll("a")].map((node) => node.textContent || "").join(" ")).length;
          const score = lines.join("").length + (longLines * 220) - Math.min(linkText * 1.4, 900);
          if (!best || score > best.score) {
            best = { score, lines, element };
          }
        }

        if (best) {
          container = best.element;
          paragraphs = best.lines;
        }
      }

      let startIndex = 0;
      if (container && paragraphs.length > 0) {
        const blocks = container.querySelectorAll("p, div, li, h1, h2, h3, blockquote");
        for (const node of blocks) {
          if (!(node instanceof HTMLElement) || node.querySelector("p, div, li, blockquote")) {
            continue;
          }

          const rect = node.getBoundingClientRect();
          if (rect.height <= 0 || rect.bottom <= 12) {
            continue;
          }

          const text = clean(visibleText(node));
          if (!text) {
            continue;
          }

          const probe = text.slice(0, 40);
          const index = paragraphs.findIndex((paragraph) => paragraph === text || paragraph.startsWith(probe));
          if (index >= 0) {
            startIndex = index;
          }
          break;
        }
      }

      const titleNode = document.querySelector("#sticky-munpia-reader-title, .episode-title, .ep_title, .tit_episode, h1");
      return {
        title: clean((titleNode && titleNode.textContent) || document.title).slice(0, 120),
        paragraphs: paragraphs.slice(0, 5000).map((paragraph) => paragraph.slice(0, 4000)),
        startIndex,
        url: location.href
      };
    })()
  `;
}
function buildStealthScrollScript(paragraph) {
    return `
    ((target) => {
      const KNOWN = ${JSON.stringify(READER_TEXT_CONTAINERS)};
      const probe = String(target || "").replace(/\\s+/g, " ").trim().slice(0, 40);
      if (!probe) {
        return false;
      }

      let root = null;
      for (const selector of KNOWN) {
        const element = document.querySelector(selector);
        if (element instanceof HTMLElement) {
          root = element;
          break;
        }
      }

      const scope = root || document.body;
      if (!scope) {
        return false;
      }

      const blocks = scope.querySelectorAll("p, div, li, h1, h2, h3, blockquote");
      for (const node of blocks) {
        if (!(node instanceof HTMLElement) || node.querySelector("p, div, li, blockquote")) {
          continue;
        }

        const text = String(node.innerText || node.textContent || "").replace(/\\s+/g, " ").trim();
        if (text && text.startsWith(probe)) {
          // Lets the reader page record this as the new reading position.
          window.dispatchEvent(new Event("sticky-reading-intent"));
          node.scrollIntoView({ block: "start" });
          window.scrollBy(0, -16);
          return true;
        }
      }

      return false;
    })(${JSON.stringify(paragraph)})
  `;
}
function isStealthTextContent(value) {
    if (!value || typeof value !== "object") {
        return false;
    }
    const content = value;
    return Array.isArray(content.paragraphs)
        && content.paragraphs.every((paragraph) => typeof paragraph === "string")
        && typeof content.title === "string"
        && Number.isInteger(content.startIndex);
}
async function extractReaderText() {
    if (!readerController.isAttached()) {
        return null;
    }
    try {
        const value = await readerController.executeJavaScript(buildStealthTextScript(), false);
        if (!isStealthTextContent(value)) {
            return null;
        }
        return {
            title: value.title,
            paragraphs: value.paragraphs,
            startIndex: clamp(value.startIndex, 0, Math.max(0, value.paragraphs.length - 1)),
            url: typeof value.url === "string" ? value.url : ""
        };
    }
    catch (error) {
        console.error(error);
        return null;
    }
}
async function syncReaderToParagraph(index) {
    const paragraph = stealthRuntime.content?.paragraphs[index];
    if (!paragraph || index <= 0 || !readerController.isAttached()) {
        return;
    }
    try {
        await readerController.executeJavaScript(buildStealthScrollScript(paragraph), false);
    }
    catch (error) {
        console.error(error);
    }
}
function clearDisguiseRefreshTimers() {
    stealthRuntime.disguiseRefreshTimers.forEach((timerId) => window.clearTimeout(timerId));
    stealthRuntime.disguiseRefreshTimers = [];
}
function handleStealthReaderLoaded() {
    if (currentStealthMode() === "reader") {
        return;
    }
    clearDisguiseRefreshTimers();
    const revision = ++stealthRuntime.extractRevision;
    const fromEpisodeJump = stealthRuntime.awaitingEpisode;
    [450, 1400, 3200].forEach((delay, attempt) => {
        const timerId = window.setTimeout(async () => {
            if (revision !== stealthRuntime.extractRevision || currentStealthMode() === "reader") {
                return;
            }
            const content = await extractReaderText();
            if (revision !== stealthRuntime.extractRevision || currentStealthMode() === "reader") {
                return;
            }
            const usable = Boolean(content && content.paragraphs.length >= 3);
            if (!usable && attempt < 2) {
                return;
            }
            const previous = stealthRuntime.content;
            const sameDocument = Boolean(content
                && previous
                && previous.url
                && content.url === previous.url
                && content.paragraphs.length === previous.paragraphs.length
                && !fromEpisodeJump);
            if (sameDocument) {
                return;
            }
            clearDisguiseRefreshTimers();
            stealthRuntime.awaitingEpisode = false;
            stealthRuntime.content = content;
            const startIndex = fromEpisodeJump ? 0 : (content?.startIndex ?? 0);
            if (currentStealthMode() === "disguise") {
                renderDisguiseLayer(startIndex);
            }
            else if (currentStealthMode() === "ticker") {
                layoutTickerFromParagraph(startIndex);
            }
        }, delay);
        stealthRuntime.disguiseRefreshTimers.push(timerId);
    });
}
function openNextEpisodeFromStealth() {
    stealthRuntime.awaitingEpisode = true;
    window.clearTimeout(stealthRuntime.awaitingEpisodeTimer);
    stealthRuntime.awaitingEpisodeTimer = window.setTimeout(() => {
        stealthRuntime.awaitingEpisode = false;
        if (currentStealthMode() === "ticker") {
            setTickerText("다음 화를 열 수 없는 페이지입니다", false);
        }
    }, 4000);
    void runReaderActionShortcut("next-episode");
}
// ---------- disguise screen ----------
function createElement(tag, className = "", text = "") {
    const element = document.createElement(tag);
    if (className) {
        element.className = className;
    }
    if (text) {
        element.textContent = text;
    }
    return element;
}
function getDisguiseTitle() {
    return stealthRuntime.settings.disguiseTitle || DISGUISE_DEFAULT_TITLES[stealthRuntime.settings.disguiseSkin];
}
function drawDisguiseIcon(skin) {
    const canvas = document.createElement("canvas");
    canvas.width = 32;
    canvas.height = 32;
    const context = canvas.getContext("2d");
    if (!context) {
        return "";
    }
    const roundRect = (x, y, width, height, radius, fill) => {
        context.beginPath();
        context.roundRect(x, y, width, height, radius);
        context.fillStyle = fill;
        context.fill();
    };
    if (skin === "sheet") {
        roundRect(2, 2, 28, 28, 5, "#1f7a4a");
        context.strokeStyle = "rgba(255,255,255,0.92)";
        context.lineWidth = 2;
        context.strokeRect(8, 8, 16, 16);
        context.beginPath();
        context.moveTo(8, 16);
        context.lineTo(24, 16);
        context.moveTo(16, 8);
        context.lineTo(16, 24);
        context.stroke();
    }
    else if (skin === "notepad") {
        roundRect(5, 2, 22, 28, 3, "#e8f1fb");
        context.fillStyle = "#3a7bd5";
        context.fillRect(5, 2, 22, 6);
        context.fillStyle = "#7a8796";
        [13, 18, 23].forEach((y) => context.fillRect(9, y, 14, 2));
    }
    else if (skin === "code") {
        roundRect(2, 2, 28, 28, 5, "#22272e");
        context.strokeStyle = "#5fa8f5";
        context.lineWidth = 2.6;
        context.beginPath();
        context.moveTo(13, 10);
        context.lineTo(7, 16);
        context.lineTo(13, 22);
        context.moveTo(19, 10);
        context.lineTo(25, 16);
        context.lineTo(19, 22);
        context.stroke();
    }
    else {
        roundRect(2, 6, 28, 20, 3, "#1a73c9");
        context.strokeStyle = "#ffffff";
        context.lineWidth = 2;
        context.beginPath();
        context.moveTo(4, 9);
        context.lineTo(16, 18);
        context.lineTo(28, 9);
        context.stroke();
    }
    return canvas.toDataURL("image/png");
}
function publishDisguiseWindow(active) {
    window.stickyDesktop?.setDisguiseWindow({
        active,
        title: active ? getDisguiseTitle() : "",
        iconDataUrl: active ? drawDisguiseIcon(stealthRuntime.settings.disguiseSkin) : ""
    });
}
function ensureDisguiseLayer() {
    if (stealthRuntime.disguiseLayer && document.body.contains(stealthRuntime.disguiseLayer)) {
        return stealthRuntime.disguiseLayer;
    }
    const layer = createElement("section", "disguise-layer");
    layer.id = "disguise-layer";
    document.body.append(layer);
    stealthRuntime.disguiseLayer = layer;
    return layer;
}
function buildDisguiseTitleBar() {
    const bar = createElement("header", "dg-titlebar");
    const icon = createElement("img", "dg-app-icon");
    icon.alt = "";
    icon.src = drawDisguiseIcon(stealthRuntime.settings.disguiseSkin);
    const title = createElement("span", "dg-title", getDisguiseTitle());
    const controls = createElement("div", "dg-window-controls");
    const minimize = createElement("button", "dg-window-button", "\u2014");
    minimize.type = "button";
    minimize.title = "최소화";
    minimize.addEventListener("click", () => window.stickyDesktop?.minimizeWindow());
    const maximize = createElement("button", "dg-window-button", "\u25a1");
    maximize.type = "button";
    maximize.title = "최대화";
    const close = createElement("button", "dg-window-button is-close", "\u2715");
    close.type = "button";
    close.title = "닫기";
    close.addEventListener("click", () => window.stickyDesktop?.closeWindow());
    controls.append(minimize, maximize, close);
    bar.append(icon, title, controls);
    bar.addEventListener("pointerdown", (event) => {
        if (event.target instanceof HTMLElement && event.target.closest(".dg-window-button")) {
            return;
        }
        void startWindowDrag(event);
    });
    return bar;
}
function buildMenuStrip(className, items, activeIndex = -1) {
    const strip = createElement("nav", className);
    items.forEach((label, index) => {
        strip.append(createElement("span", index === activeIndex ? "dg-menu-item is-active" : "dg-menu-item", label));
    });
    return strip;
}
function getDisguiseParagraphs() {
    return stealthRuntime.content?.paragraphs ?? [];
}
function getDisguiseEmptyMessage() {
    return stealthRuntime.content
        ? "이 페이지에서 본문을 찾지 못했습니다. 회차 화면에서 다시 열어 주세요."
        : "불러오는 중...";
}
function selectSheetRow(row) {
    stealthRuntime.disguiseLayer?.querySelectorAll(".dg-row.is-selected").forEach((node) => node.classList.remove("is-selected"));
    row.classList.add("is-selected");
    const index = Number(row.dataset.row || "1");
    stealthRuntime.disguiseSelected = index;
    if (stealthRuntime.disguiseNameBox) {
        stealthRuntime.disguiseNameBox.textContent = `A${index}`;
    }
    if (stealthRuntime.disguiseFormula) {
        stealthRuntime.disguiseFormula.textContent = row.querySelector(".dg-cell")?.textContent ?? "";
    }
}
function renderSheetSkin(layer, paragraphs) {
    layer.append(buildMenuStrip("dg-ribbon-tabs", ["파일", "홈", "삽입", "페이지 레이아웃", "수식", "데이터", "검토", "보기"], 1));
    const tools = createElement("div", "dg-ribbon-tools");
    ["맑은 고딕", "11"].forEach((label) => tools.append(createElement("span", "dg-tool-box", label)));
    const bold = createElement("span", "dg-tool-button", "가");
    bold.style.fontWeight = "700";
    const italic = createElement("span", "dg-tool-button", "가");
    italic.style.fontStyle = "italic";
    const underline = createElement("span", "dg-tool-button", "가");
    underline.style.textDecoration = "underline";
    tools.append(bold, italic, underline);
    ["\u2261", "\u2263", "%", ",", ".00", "\u03a3"].forEach((label) => tools.append(createElement("span", "dg-tool-button", label)));
    layer.append(tools);
    const formula = createElement("div", "dg-formula-bar");
    const nameBox = createElement("span", "dg-name-box", "A1");
    const fx = createElement("span", "dg-fx", "fx");
    const formulaText = createElement("span", "dg-formula-text");
    formula.append(nameBox, fx, formulaText);
    layer.append(formula);
    stealthRuntime.disguiseNameBox = nameBox;
    stealthRuntime.disguiseFormula = formulaText;
    const scroller = createElement("div", "dg-scroll");
    const sheet = createElement("div", "dg-sheet");
    const header = createElement("div", "dg-col-head");
    header.append(createElement("span", "dg-corner"));
    "ABCDEF".split("").forEach((letter) => header.append(createElement("span", "dg-col", letter)));
    sheet.append(header);
    const rows = paragraphs.length > 0 ? paragraphs : [getDisguiseEmptyMessage()];
    const totalRows = rows.length + DISGUISE_EXTRA_SHEET_ROWS;
    for (let index = 0; index < totalRows; index += 1) {
        const row = createElement("div", "dg-row");
        row.dataset.row = String(index + 1);
        if (index < rows.length && paragraphs.length > 0) {
            row.dataset.index = String(index);
        }
        row.append(createElement("span", "dg-row-num", String(index + 1)), createElement("span", "dg-cell", rows[index] ?? ""));
        for (let column = 0; column < 5; column += 1) {
            row.append(createElement("span", "dg-cell is-empty"));
        }
        row.addEventListener("mousedown", () => selectSheetRow(row));
        sheet.append(row);
    }
    scroller.append(sheet);
    layer.append(scroller);
    const tabs = createElement("div", "dg-sheet-tabs");
    const first = createElement("span", "dg-sheet-tab is-active", "Sheet1");
    const second = createElement("span", "dg-sheet-tab", "Sheet2");
    second.addEventListener("click", () => openNextEpisodeFromStealth());
    tabs.append(createElement("span", "dg-sheet-nav", "\u25c2  \u25b8"), first, second, createElement("span", "dg-sheet-tab is-add", "+"));
    layer.append(tabs);
    const status = createElement("footer", "dg-status");
    status.append(createElement("span", "", "준비"), createElement("span", "dg-status-spacer"), createElement("span", "", "100%"));
    layer.append(status);
    const firstRow = sheet.querySelector(".dg-row");
    if (firstRow) {
        selectSheetRow(firstRow);
    }
    return scroller;
}
function renderNotepadSkin(layer, paragraphs) {
    layer.append(buildMenuStrip("dg-menu-bar", ["파일(F)", "편집(E)", "서식(O)", "보기(V)", "도움말(H)"]));
    const scroller = createElement("div", "dg-scroll");
    const doc = createElement("div", "dg-notepad");
    const rows = paragraphs.length > 0 ? paragraphs : [getDisguiseEmptyMessage()];
    rows.forEach((paragraph, index) => {
        const line = createElement("p", "dg-line", paragraph);
        if (paragraphs.length > 0) {
            line.dataset.index = String(index);
        }
        doc.append(line);
    });
    scroller.append(doc);
    layer.append(scroller);
    const status = createElement("footer", "dg-status");
    const position = createElement("span", "dg-status-position", "줄 1, 열 1");
    stealthRuntime.disguiseStatus = position;
    status.append(position, createElement("span", "dg-status-spacer"), createElement("span", "", "100%"), createElement("span", "", "Windows (CRLF)"), createElement("span", "", "UTF-8"));
    layer.append(status);
    return scroller;
}
function appendCodeLine(doc, lineNumber, parts, index) {
    const row = createElement("div", "dg-code-line");
    if (index !== undefined) {
        row.dataset.index = String(index);
    }
    row.append(createElement("span", "dg-gutter", String(lineNumber)));
    const code = createElement("span", "dg-code");
    parts.forEach(([className, text]) => code.append(createElement("span", className, text)));
    row.append(code);
    doc.append(row);
}
function renderCodeSkin(layer, paragraphs) {
    layer.append(buildMenuStrip("dg-menu-bar", ["파일", "편집", "선택", "보기", "이동", "실행", "터미널", "도움말"]));
    const tabs = createElement("div", "dg-editor-tabs");
    const fileName = getDisguiseTitle().replace(/\s+-.*$/, "") || "report_utils.py";
    const next = createElement("span", "dg-editor-tab", "formatters.py");
    next.addEventListener("click", () => openNextEpisodeFromStealth());
    tabs.append(createElement("span", "dg-editor-tab is-active", fileName), next);
    layer.append(tabs);
    const scroller = createElement("div", "dg-scroll");
    const doc = createElement("div", "dg-code-doc");
    let lineNumber = 1;
    appendCodeLine(doc, lineNumber++, [["dg-tok-comment", "# -*- coding: utf-8 -*-"]]);
    appendCodeLine(doc, lineNumber++, [["dg-tok-string", "\"\"\"Weekly report helpers.\"\"\""]]);
    appendCodeLine(doc, lineNumber++, []);
    appendCodeLine(doc, lineNumber++, [["dg-tok-keyword", "from"], ["", " dataclasses "], ["dg-tok-keyword", "import"], ["", " dataclass"]]);
    appendCodeLine(doc, lineNumber++, []);
    appendCodeLine(doc, lineNumber++, []);
    appendCodeLine(doc, lineNumber++, [["dg-tok-name", "NOTES"], ["", " = ["]]);
    const rows = paragraphs.length > 0 ? paragraphs : [getDisguiseEmptyMessage()];
    rows.forEach((paragraph, index) => {
        const escaped = paragraph.replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
        appendCodeLine(doc, lineNumber++, [["", "    "], ["dg-tok-string", `"${escaped}"`], ["", ","]], paragraphs.length > 0 ? index : undefined);
    });
    appendCodeLine(doc, lineNumber++, [["", "]"]]);
    appendCodeLine(doc, lineNumber++, []);
    appendCodeLine(doc, lineNumber++, []);
    appendCodeLine(doc, lineNumber++, [["dg-tok-keyword", "def"], ["dg-tok-func", " build_report"], ["", "(notes=NOTES):"]]);
    appendCodeLine(doc, lineNumber++, [["", "    "], ["dg-tok-keyword", "return"], ["dg-tok-string", " \"\\n\""], ["", ".join(notes)"]]);
    scroller.append(doc);
    layer.append(scroller);
    const status = createElement("footer", "dg-status");
    const position = createElement("span", "dg-status-position", "줄 1, 열 1");
    stealthRuntime.disguiseStatus = position;
    status.append(createElement("span", "", "\u2387 main"), createElement("span", "dg-status-spacer"), position, createElement("span", "", "UTF-8"), createElement("span", "", "LF"), createElement("span", "", "Python"));
    layer.append(status);
    return scroller;
}
function renderMailSkin(layer, paragraphs) {
    const actions = createElement("div", "dg-mail-actions");
    actions.append(createElement("span", "dg-mail-send", "보내기"));
    ["첨부", "서명", "중요도", "..."].forEach((label) => actions.append(createElement("span", "dg-tool-button", label)));
    layer.append(actions);
    const head = createElement("div", "dg-mail-head");
    [
        ["받는 사람", "팀 전체"],
        ["참조", ""],
        ["제목", "주간 업무 보고 드립니다"]
    ].forEach(([label, value]) => {
        const row = createElement("div", "dg-mail-field");
        row.append(createElement("span", "dg-mail-label", label), createElement("span", "dg-mail-value", value));
        head.append(row);
    });
    layer.append(head);
    const scroller = createElement("div", "dg-scroll");
    const doc = createElement("div", "dg-mail-body");
    doc.append(createElement("p", "dg-mail-line", "안녕하세요,"), createElement("p", "dg-mail-line", "이번 주 진행 내용 공유드립니다."));
    const rows = paragraphs.length > 0 ? paragraphs : [getDisguiseEmptyMessage()];
    rows.forEach((paragraph, index) => {
        const line = createElement("p", "dg-mail-line", paragraph);
        if (paragraphs.length > 0) {
            line.dataset.index = String(index);
        }
        doc.append(line);
    });
    doc.append(createElement("p", "dg-mail-line", "감사합니다."));
    scroller.append(doc);
    layer.append(scroller);
    return scroller;
}
function renderDisguiseLayer(startIndex = 0) {
    const layer = ensureDisguiseLayer();
    const skin = stealthRuntime.settings.disguiseSkin;
    const paragraphs = getDisguiseParagraphs();
    layer.replaceChildren();
    layer.className = `disguise-layer skin-${skin}`;
    layer.style.setProperty("--dg-scale", String(clamp(state.settings.fontSize / 18, 0.8, 1.6)));
    stealthRuntime.disguiseNameBox = null;
    stealthRuntime.disguiseFormula = null;
    stealthRuntime.disguiseStatus = null;
    layer.append(buildDisguiseTitleBar());
    let scroller;
    if (skin === "sheet") {
        scroller = renderSheetSkin(layer, paragraphs);
    }
    else if (skin === "notepad") {
        scroller = renderNotepadSkin(layer, paragraphs);
    }
    else if (skin === "code") {
        scroller = renderCodeSkin(layer, paragraphs);
    }
    else {
        scroller = renderMailSkin(layer, paragraphs);
    }
    scroller.tabIndex = 0;
    scroller.addEventListener("scroll", updateDisguiseStatusPosition, { passive: true });
    stealthRuntime.disguiseScroller = scroller;
    window.requestAnimationFrame(() => {
        scrollDisguiseToParagraph(startIndex);
        if (skin === "sheet") {
            const row = scroller.querySelector(`.dg-row[data-index="${Math.max(0, startIndex)}"]`);
            if (row) {
                selectSheetRow(row);
            }
        }
        scroller.focus({ preventScroll: true });
    });
}
function scrollDisguiseToParagraph(index) {
    const scroller = stealthRuntime.disguiseScroller;
    if (!scroller) {
        return;
    }
    if (index <= 0) {
        scroller.scrollTop = 0;
        updateDisguiseStatusPosition();
        return;
    }
    const target = scroller.querySelector(`[data-index="${index}"]`);
    if (target) {
        const offset = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        scroller.scrollTop = Math.max(0, scroller.scrollTop + offset - 28);
    }
    updateDisguiseStatusPosition();
}
function getDisguiseTopParagraphIndex() {
    const scroller = stealthRuntime.disguiseScroller;
    if (!scroller) {
        return 0;
    }
    const top = scroller.getBoundingClientRect().top + 30;
    const candidates = Array.from(scroller.querySelectorAll("[data-index]"));
    for (const node of candidates) {
        if (node.getBoundingClientRect().bottom > top) {
            return Number(node.dataset.index || "0");
        }
    }
    return 0;
}
function updateDisguiseStatusPosition() {
    if (!stealthRuntime.disguiseStatus) {
        return;
    }
    stealthRuntime.disguiseStatus.textContent = `줄 ${getDisguiseTopParagraphIndex() + 1}, 열 1`;
}
function closePanelsForStealth() {
    closeTransientPanels();
    if (activeOverlayPanelKind) {
        activeOverlayPanelKind = "";
        renderOverlayPanelState();
        void window.stickyDesktop?.closeOverlayPanel?.();
    }
}
// Reads the page while the reader view is still laid out, so the first visible paragraph is found.
function startStealthExtraction() {
    clearDisguiseRefreshTimers();
    const revision = ++stealthRuntime.extractRevision;
    return { revision, result: extractReaderText() };
}
function emptyStealthContent() {
    return { title: "", paragraphs: [], startIndex: 0, url: "" };
}
function teardownDisguise() {
    const index = getDisguiseTopParagraphIndex();
    stealthRuntime.extractRevision += 1;
    clearDisguiseRefreshTimers();
    stealthRuntime.disguiseLayer?.replaceChildren();
    stealthRuntime.disguiseScroller = null;
    stealthRuntime.disguiseStatus = null;
    publishDisguiseWindow(false);
    return index;
}
function teardownTicker() {
    const ticker = stealthRuntime.ticker;
    const paragraph = ticker.lines[Math.min(ticker.index, ticker.lines.length - 1)]?.paragraph ?? 0;
    window.clearTimeout(ticker.timer);
    ticker.timer = 0;
    stealthRuntime.extractRevision += 1;
    clearDisguiseRefreshTimers();
    return paragraph;
}
async function enterDisguiseMode() {
    const previousMode = currentStealthMode();
    if (previousMode === "disguise") {
        return;
    }
    let carriedIndex = -1;
    let extraction = null;
    if (previousMode === "ticker" && stealthRuntime.content) {
        carriedIndex = teardownTicker();
        stealthRuntime.ticker.collapsedByTicker = false;
    }
    else {
        if (previousMode === "ticker") {
            teardownTicker();
            stealthRuntime.ticker.collapsedByTicker = false;
        }
        stealthRuntime.content = null;
        extraction = startStealthExtraction();
    }
    closePanelsForStealth();
    setStealthMode("disguise");
    renderDisguiseLayer(Math.max(0, carriedIndex));
    publishDisguiseWindow(true);
    if (state.windowMeta.collapsed) {
        const nextState = await window.stickyDesktop?.toggleCollapsedWindow();
        applyWindowState(nextState);
        if (carriedIndex >= 0 && currentStealthMode() === "disguise") {
            window.requestAnimationFrame(() => scrollDisguiseToParagraph(carriedIndex));
        }
    }
    if (!extraction) {
        return;
    }
    const content = await extraction.result;
    if (extraction.revision !== stealthRuntime.extractRevision || currentStealthMode() !== "disguise") {
        return;
    }
    stealthRuntime.content = content ?? emptyStealthContent();
    renderDisguiseLayer(stealthRuntime.content.startIndex);
}
async function exitDisguiseMode(syncReader = true) {
    if (currentStealthMode() !== "disguise") {
        return;
    }
    const index = teardownDisguise();
    setStealthMode("reader");
    if (syncReader) {
        await syncReaderToParagraph(index);
    }
}
function toggleDisguiseMode() {
    if (currentStealthMode() === "disguise") {
        void exitDisguiseMode(true);
        return;
    }
    void enterDisguiseMode();
}
// ---------- one-line ticker ----------
function buildTickerElement() {
    const toolbar = document.querySelector(".browser-toolbar");
    if (!toolbar || stealthRuntime.ticker.element) {
        return;
    }
    const element = createElement("div", "ticker-line");
    element.id = "ticker-line";
    element.setAttribute("role", "status");
    const text = createElement("span", "ticker-text");
    const tickerState = createElement("span", "ticker-state");
    const progress = createElement("span", "ticker-progress");
    element.append(text, tickerState, progress);
    toolbar.append(element);
    stealthRuntime.ticker.element = element;
    stealthRuntime.ticker.text = text;
    stealthRuntime.ticker.state = tickerState;
    stealthRuntime.ticker.progress = progress;
    element.addEventListener("click", (event) => {
        event.stopPropagation();
        if (event.detail > 1) {
            return;
        }
        stealthRuntime.ticker.paused = !stealthRuntime.ticker.paused;
        renderTickerState();
        scheduleTickerAdvance();
    });
    element.addEventListener("dblclick", (event) => {
        event.stopPropagation();
        void exitTickerMode({ restoreWindow: true });
    });
    element.addEventListener("wheel", (event) => {
        event.preventDefault();
        stepTicker(event.deltaY > 0 ? 1 : -1);
    }, { passive: false });
    element.addEventListener("pointerenter", () => {
        stealthRuntime.ticker.hovered = true;
        renderTickerState();
        scheduleTickerAdvance();
    });
    element.addEventListener("pointerleave", () => {
        stealthRuntime.ticker.hovered = false;
        renderTickerState();
        scheduleTickerAdvance();
    });
    document.addEventListener("keydown", (event) => {
        if (currentStealthMode() !== "ticker" || event.ctrlKey || event.altKey || event.metaKey) {
            return;
        }
        if (event.key === "ArrowRight" || event.key === "ArrowDown" || event.key === " ") {
            event.preventDefault();
            stepTicker(1);
        }
        else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
            event.preventDefault();
            stepTicker(-1);
        }
        else if (event.key === "Escape") {
            event.preventDefault();
            void exitTickerMode({ restoreWindow: true });
        }
    });
}
function measureTickerWidth() {
    const element = stealthRuntime.ticker.element;
    const width = element?.getBoundingClientRect().width ?? 0;
    return Math.max(120, (width || (window.innerWidth - 40)) - 34);
}
let tickerMeasureContext = null;
function measureTickerText(text) {
    if (!tickerMeasureContext) {
        tickerMeasureContext = document.createElement("canvas").getContext("2d");
        if (tickerMeasureContext) {
            tickerMeasureContext.font = TICKER_FONT;
        }
    }
    return tickerMeasureContext ? tickerMeasureContext.measureText(text).width : text.length * 12;
}
function wrapTickerPiece(piece, maxWidth) {
    if (measureTickerText(piece) <= maxWidth) {
        return [piece];
    }
    const lines = [];
    let line = "";
    const words = piece.split(/(\s+)/).filter((word) => word.length > 0);
    for (const word of words) {
        const candidate = line + word;
        if (measureTickerText(candidate.trim()) <= maxWidth) {
            line = candidate;
            continue;
        }
        if (line.trim()) {
            lines.push(line.trim());
            line = "";
        }
        if (measureTickerText(word.trim()) <= maxWidth) {
            line = word.trimStart();
            continue;
        }
        let chunk = "";
        for (const character of Array.from(word.trim())) {
            if (measureTickerText(chunk + character) > maxWidth && chunk) {
                lines.push(chunk);
                chunk = "";
            }
            chunk += character;
        }
        line = chunk;
    }
    if (line.trim()) {
        lines.push(line.trim());
    }
    return lines;
}
function segmentTickerLines(paragraphs, maxWidth) {
    const lines = [];
    paragraphs.forEach((paragraph, paragraphIndex) => {
        const sentences = paragraph.split(/(?<=[.!?。…~♡」』”"')\]])\s+/).filter(Boolean);
        let line = "";
        for (const sentence of sentences) {
            const candidate = line ? `${line} ${sentence}` : sentence;
            if (measureTickerText(candidate) <= maxWidth) {
                line = candidate;
                continue;
            }
            if (line) {
                lines.push({ text: line, paragraph: paragraphIndex });
                line = "";
            }
            const wrapped = wrapTickerPiece(sentence, maxWidth);
            wrapped.slice(0, -1).forEach((piece) => lines.push({ text: piece, paragraph: paragraphIndex }));
            line = wrapped[wrapped.length - 1] ?? "";
        }
        if (line) {
            lines.push({ text: line, paragraph: paragraphIndex });
        }
    });
    return lines;
}
function setTickerText(text, hasLine) {
    if (stealthRuntime.ticker.text) {
        stealthRuntime.ticker.text.textContent = text;
    }
    stealthRuntime.ticker.element?.classList.toggle("is-message", !hasLine);
}
function renderTickerState() {
    const ticker = stealthRuntime.ticker;
    if (ticker.state) {
        ticker.state.textContent = ticker.paused ? "\u275a\u275a" : "";
    }
    ticker.element?.classList.toggle("is-paused", ticker.paused || ticker.hovered);
}
function renderTickerLine() {
    const ticker = stealthRuntime.ticker;
    const total = ticker.lines.length;
    if (total === 0) {
        setTickerText(stealthRuntime.content ? "본문을 찾지 못했습니다 (더블클릭으로 돌아가기)" : "불러오는 중...", false);
        ticker.progress?.style.setProperty("--ticker-progress", "0");
        return;
    }
    if (ticker.index >= total) {
        setTickerText("\u2014 끝 \u00b7 휠을 내리면 다음 화 \u2014", false);
        ticker.progress?.style.setProperty("--ticker-progress", "1");
        return;
    }
    setTickerText(ticker.lines[ticker.index].text, true);
    ticker.progress?.style.setProperty("--ticker-progress", String((ticker.index + 1) / total));
}
function scheduleTickerAdvance() {
    const ticker = stealthRuntime.ticker;
    window.clearTimeout(ticker.timer);
    ticker.timer = 0;
    if (currentStealthMode() !== "ticker" || ticker.paused || ticker.hovered || ticker.index >= ticker.lines.length) {
        return;
    }
    const line = ticker.lines[ticker.index];
    const cps = Math.max(1, stealthRuntime.settings.tickerCharsPerSecond);
    const duration = clamp(Math.round((Array.from(line.text).length / cps) * 1000), 1200, 14000) + 300;
    ticker.timer = window.setTimeout(() => {
        ticker.timer = 0;
        stepTicker(1, true);
    }, duration);
}
function stepTicker(step, automatic = false) {
    const ticker = stealthRuntime.ticker;
    if (currentStealthMode() !== "ticker") {
        return;
    }
    if (step > 0 && ticker.index >= ticker.lines.length) {
        // Moving past the last line only opens the next episode on an explicit wheel or key press:
        // a paid episode must never be opened by the timer.
        if (!automatic && ticker.lines.length > 0 && !stealthRuntime.awaitingEpisode) {
            setTickerText("다음 화를 여는 중...", false);
            openNextEpisodeFromStealth();
        }
        return;
    }
    ticker.index = clamp(ticker.index + step, 0, ticker.lines.length);
    renderTickerLine();
    scheduleTickerAdvance();
}
function layoutTickerFromParagraph(paragraphIndex) {
    const ticker = stealthRuntime.ticker;
    ticker.lines = segmentTickerLines(getDisguiseParagraphs(), measureTickerWidth());
    const lineIndex = ticker.lines.findIndex((line) => line.paragraph >= paragraphIndex);
    ticker.index = lineIndex >= 0 ? lineIndex : 0;
    renderTickerLine();
    renderTickerState();
    scheduleTickerAdvance();
}
function relayoutTicker() {
    const ticker = stealthRuntime.ticker;
    const currentParagraph = ticker.lines[Math.min(ticker.index, ticker.lines.length - 1)]?.paragraph ?? 0;
    layoutTickerFromParagraph(currentParagraph);
}
async function enterTickerMode() {
    const previousMode = currentStealthMode();
    if (previousMode === "ticker") {
        return;
    }
    let carriedIndex = -1;
    let extraction = null;
    if (previousMode === "disguise" && stealthRuntime.content && stealthRuntime.content.paragraphs.length > 0) {
        carriedIndex = teardownDisguise();
    }
    else {
        if (previousMode === "disguise") {
            teardownDisguise();
        }
        stealthRuntime.content = null;
        extraction = startStealthExtraction();
    }
    closePanelsForStealth();
    const ticker = stealthRuntime.ticker;
    ticker.paused = false;
    ticker.hovered = false;
    ticker.lines = [];
    ticker.index = 0;
    ticker.collapsedByTicker = false;
    setStealthMode("ticker");
    renderTickerLine();
    renderTickerState();
    if (!state.windowMeta.collapsed) {
        ticker.collapsedByTicker = true;
        ticker.entering = true;
        try {
            const nextState = await window.stickyDesktop?.toggleCollapsedWindow();
            applyWindowState(nextState);
        }
        finally {
            ticker.entering = false;
        }
    }
    if (currentStealthMode() !== "ticker") {
        return;
    }
    if (!extraction) {
        window.requestAnimationFrame(() => layoutTickerFromParagraph(Math.max(0, carriedIndex)));
        return;
    }
    const content = await extraction.result;
    if (extraction.revision !== stealthRuntime.extractRevision || currentStealthMode() !== "ticker") {
        return;
    }
    stealthRuntime.content = content ?? emptyStealthContent();
    window.requestAnimationFrame(() => {
        layoutTickerFromParagraph(stealthRuntime.content?.startIndex ?? 0);
    });
}
async function exitTickerMode(options) {
    if (currentStealthMode() !== "ticker") {
        return;
    }
    const ticker = stealthRuntime.ticker;
    const paragraph = teardownTicker();
    setStealthMode("reader");
    if (options.restoreWindow && ticker.collapsedByTicker && state.windowMeta.collapsed) {
        const nextState = await window.stickyDesktop?.toggleCollapsedWindow();
        applyWindowState(nextState);
    }
    ticker.collapsedByTicker = false;
    if (options.syncReader !== false) {
        await syncReaderToParagraph(paragraph);
    }
}
function toggleTickerMode() {
    if (currentStealthMode() === "ticker") {
        void exitTickerMode({ restoreWindow: true });
        return;
    }
    void enterTickerMode();
}
