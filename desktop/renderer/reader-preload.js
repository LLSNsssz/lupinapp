"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const electron_1 = require("electron");
const STICKY_READER_BASE_STYLE_ID = "sticky-reader-base-style";
const STICKY_READER_SITE_STYLE_ID = "sticky-reader-site-style";
const STICKY_READER_MASK_ID = "sticky-reader-mask";
const STICKY_READER_READY_ATTR = "data-sticky-reader-ready";
const READER_MASK_FAIL_OPEN_DELAY = 1800;
let readerMaskFailOpenTimer = 0;
const NON_VISUAL_ELEMENT_SELECTOR = "script, style, noscript, template, link, meta, title, base";
const STICKY_READER_BASE_THEME = `
  :root {
    color-scheme: light !important;
    --sticky-paper: #f6efb6;
    --sticky-ink: #231f15;
  }

  html,
  body {
    background: var(--sticky-paper) !important;
    background-color: var(--sticky-paper) !important;
    background-image: none !important;
    color: var(--sticky-ink) !important;
    scrollbar-width: none !important;
  }

  body,
  body::before,
  body::after,
  [style*="background-image"] {
    background-image: none !important;
  }

  *::-webkit-scrollbar {
    width: 0 !important;
    height: 0 !important;
    display: none !important;
  }

  script,
  style,
  noscript,
  template,
  link,
  meta,
  title,
  base {
    display: none !important;
    visibility: hidden !important;
    pointer-events: none !important;
  }

  #${STICKY_READER_MASK_ID} {
    position: fixed !important;
    inset: 0 !important;
    z-index: 2147483647 !important;
    background: var(--sticky-paper) !important;
    opacity: 1 !important;
    visibility: visible !important;
    pointer-events: none !important;
    transition: opacity 80ms linear, visibility 80ms linear !important;
  }

  html[${STICKY_READER_READY_ATTR}="1"] #${STICKY_READER_MASK_ID} {
    opacity: 0 !important;
    visibility: hidden !important;
  }
`;
let lastSiteStyleSignature = "";
const READER_PRELOAD_SITE_RULES = [
    {
        id: "novelpia",
        hosts: ["novelpia.com"],
        readingTokens: ["/viewer/", "/reader/", "/episode/", "viewer", "reader", "episode", "chapter", "read"]
    },
    {
        id: "munpia",
        hosts: ["munpia.com"],
        readingTokens: ["/novel/", "/page/", "work/view", "action=view", "entry_id=", "viewratetype=list", "?num=", "&num="]
    },
    {
        id: "kakaopage",
        hosts: ["page.kakao.com"],
        readingTokens: ["/content/"]
    },
    {
        id: "joara",
        hosts: ["joara.com"],
        readingTokens: ["/book/", "/viewer/", "book", "viewer", "read", "episode", "chapter", "story"]
    }
];
function normalizeReaderPreloadUrl(url) {
    return String(url || "").toLowerCase();
}
function getReaderPreloadSiteRule(url) {
    const value = normalizeReaderPreloadUrl(url);
    return READER_PRELOAD_SITE_RULES.find((rule) => rule.hosts.some((host) => value.includes(host))) ?? null;
}
function isMunpiaPreloadReadingUrl(url) {
    const value = normalizeReaderPreloadUrl(url);
    if (!value.includes("munpia.com")) {
        return false;
    }
    if (value.includes("/novel/detail/") || value.includes("viewratetype=list")) {
        return false;
    }
    return ((value.includes("action=view") && value.includes("entry_id="))
        || value.includes("viewratetype=continue")
        || value.includes("viewratetype=replay")
        || value.includes("/viewer/")
        || value.includes("/read/")
        || value.includes("?num=")
        || value.includes("&num="));
}
function isReaderPreloadReadingPage(siteId, url) {
    const value = normalizeReaderPreloadUrl(url);
    const rule = getReaderPreloadSiteRule(value);
    if (!rule || rule.id !== siteId) {
        return false;
    }
    if (siteId === "munpia") {
        return isMunpiaPreloadReadingUrl(value);
    }
    return rule.readingTokens.some((token) => value.includes(token));
}
function getStyleHost() {
    return document.head ?? document.documentElement ?? document.body;
}
function getMaskHost() {
    return document.body ?? document.documentElement;
}
const READER_PALETTE_VARIABLES = [
    ["--sticky-paper", "paper"],
    ["--sticky-paper-strong", "paperStrong"],
    ["--sticky-ink", "ink"],
    ["--sticky-ink-soft", "inkSoft"],
    ["--sticky-line-rgb", "lineRgb"],
    ["--sticky-chip-rgb", "chipRgb"]
];
function isReaderStealthPalette(value) {
    if (!value || typeof value !== "object") {
        return false;
    }
    const palette = value;
    const hexPattern = /^#[0-9a-f]{6}$/i;
    const rgbPattern = /^\d{1,3}, \d{1,3}, \d{1,3}$/;
    return hexPattern.test(String(palette.paper))
        && hexPattern.test(String(palette.paperStrong))
        && hexPattern.test(String(palette.ink))
        && hexPattern.test(String(palette.inkSoft))
        && rgbPattern.test(String(palette.lineRgb))
        && rgbPattern.test(String(palette.chipRgb));
}
function readInitialReaderPalette() {
    try {
        const value = electron_1.ipcRenderer.sendSync("stealth:get-palette");
        return isReaderStealthPalette(value) ? value : null;
    }
    catch {
        return null;
    }
}
let readerStealthPalette = readInitialReaderPalette();
// Camouflage colours are set as inline custom properties on <html>, which outrank the
// memo stylesheet defaults while every rule keeps its original colour as the fallback.
function applyReaderStealthPalette() {
    const root = document.documentElement;
    if (!root) {
        return;
    }
    if (!readerStealthPalette) {
        READER_PALETTE_VARIABLES.forEach(([name]) => root.style.removeProperty(name));
        root.removeAttribute("data-sticky-camouflage");
        return;
    }
    const palette = readerStealthPalette;
    READER_PALETTE_VARIABLES.forEach(([name, key]) => {
        root.style.setProperty(name, String(palette[key]), "important");
    });
    root.setAttribute("data-sticky-camouflage", palette.dark ? "dark" : "light");
}
electron_1.ipcRenderer.on("stealth:palette", (_event, value) => {
    readerStealthPalette = isReaderStealthPalette(value) ? value : null;
    applyReaderStealthPalette();
});
function paintRootSurface() {
    applyReaderStealthPalette();
    if (document.documentElement) {
        document.documentElement.style.backgroundColor = "var(--sticky-paper, #f6efb6)";
        document.documentElement.style.backgroundImage = "none";
        document.documentElement.style.color = "var(--sticky-ink, #231f15)";
    }
    if (document.body) {
        document.body.style.backgroundColor = "var(--sticky-paper, #f6efb6)";
        document.body.style.backgroundImage = "none";
        document.body.style.color = "var(--sticky-ink, #231f15)";
    }
}
function ensureBaseThemeStyle() {
    paintRootSurface();
    const styleHost = getStyleHost();
    if (!styleHost) {
        return;
    }
    let styleElement = document.getElementById(STICKY_READER_BASE_STYLE_ID);
    if (!styleElement) {
        styleElement = document.createElement("style");
        styleElement.id = STICKY_READER_BASE_STYLE_ID;
        styleElement.textContent = STICKY_READER_BASE_THEME;
        styleHost.appendChild(styleElement);
        return;
    }
    if (styleElement.textContent !== STICKY_READER_BASE_THEME) {
        styleElement.textContent = STICKY_READER_BASE_THEME;
    }
    if (styleElement.parentElement !== styleHost) {
        styleHost.appendChild(styleElement);
    }
}
function ensureReaderMask() {
    const maskHost = getMaskHost();
    if (!maskHost) {
        return;
    }
    let maskElement = document.getElementById(STICKY_READER_MASK_ID);
    if (!maskElement) {
        maskElement = document.createElement("div");
        maskElement.id = STICKY_READER_MASK_ID;
        maskHost.appendChild(maskElement);
        return;
    }
    if (maskElement.parentElement !== maskHost) {
        maskHost.appendChild(maskElement);
    }
}
function ensureReaderShell() {
    ensureBaseThemeStyle();
    ensureReaderMask();
    suppressNonVisualElements(document);
}
function hideNonVisualElement(element) {
    if (!(element instanceof HTMLElement) || !element.matches(NON_VISUAL_ELEMENT_SELECTOR)) {
        return;
    }
    element.style.setProperty("display", "none", "important");
    element.style.setProperty("visibility", "hidden", "important");
    element.style.setProperty("pointer-events", "none", "important");
}
function suppressNonVisualElements(root) {
    if (root instanceof Element) {
        hideNonVisualElement(root);
    }
    root.querySelectorAll(NON_VISUAL_ELEMENT_SELECTOR).forEach((element) => {
        hideNonVisualElement(element);
    });
}
function clearReaderMaskFailOpenTimer() {
    window.clearTimeout(readerMaskFailOpenTimer);
    readerMaskFailOpenTimer = 0;
}
function scheduleReaderMaskFailOpen() {
    if (document.documentElement?.getAttribute(STICKY_READER_READY_ATTR) === "1") {
        clearReaderMaskFailOpenTimer();
        return;
    }
    if (readerMaskFailOpenTimer) {
        return;
    }
    readerMaskFailOpenTimer = window.setTimeout(() => {
        readerMaskFailOpenTimer = 0;
        document.documentElement?.setAttribute(STICKY_READER_READY_ATTR, "1");
    }, READER_MASK_FAIL_OPEN_DELAY);
}
function setReaderMaskReady(isReady) {
    if (!document.documentElement) {
        return;
    }
    document.documentElement.setAttribute(STICKY_READER_READY_ATTR, isReady ? "1" : "0");
    if (isReady) {
        clearReaderMaskFailOpenTimer();
    }
    else {
        scheduleReaderMaskFailOpen();
    }
}
function syncReadyState() {
    if (!document.documentElement) {
        return;
    }
    if (document.documentElement.getAttribute(STICKY_READER_READY_ATTR) !== "1") {
        setReaderMaskReady(false);
    }
}
function isNovelpiaReadingPage(url) {
    return isReaderPreloadReadingPage("novelpia", url);
}
function isMunpiaReadingPage(url) {
    return isReaderPreloadReadingPage("munpia", url);
}
function getSiteStyleHost() {
    return document.head ?? document.documentElement ?? document.body;
}
function buildDynamicSiteTheme(url) {
    if (isNovelpiaReadingPage(url)) {
        return `
      html,
      body,
      main,
      article,
      section,
      div,
      ul,
      ol,
      li,
      table,
      tr,
      td,
      th,
      p,
      span,
      strong,
      em,
      h1,
      h2,
      h3,
      h4,
      h5,
      h6,
      [class*='wrap'],
      [id*='wrap'],
      [class*='container'],
      [id*='container'],
      [class*='content'],
      [id*='content'],
      [class*='viewer'],
      [id*='viewer'],
      [class*='episode'],
      [id*='episode'] {
        background: var(--sticky-paper) !important;
        background-color: var(--sticky-paper) !important;
        background-image: none !important;
        color: var(--sticky-ink) !important;
        box-shadow: none !important;
        border-color: rgba(var(--sticky-line-rgb, 120, 109, 36), 0.24) !important;
      }

      header,
      footer,
      nav,
      aside,
      [class*='toolbar'],
      [id*='toolbar'],
      [class*='viewer_top'],
      [id*='viewer_top'],
      [class*='viewer-header'],
      [id*='viewer-header'],
      [class*='topbar'],
      [id*='topbar'],
      [class*='title_box'],
      [id*='title_box'],
      [class*='read_option'],
      [id*='read_option'],
      [class*='view_option'],
      [id*='view_option'],
      #i-am-progress-indicator,
      #back_info_layer,
      #next_info_layer {
        display: none !important;
        visibility: hidden !important;
        max-height: 0 !important;
        overflow: hidden !important;
        opacity: 0 !important;
        pointer-events: none !important;
      }

      img,
      picture,
      video,
      svg,
      canvas,
      figure,
      source,
      [class*='thumb'],
      [id*='thumb'],
      [class*='thumbnail'],
      [id*='thumbnail'],
      [class*='cover'],
      [id*='cover'],
      [class*='poster'],
      [id*='poster'],
      [class*='banner'],
      [id*='banner'] {
        display: none !important;
        visibility: hidden !important;
      }

      hr,
      [class*='divider'],
      [id*='divider'],
      [class*='separator'],
      [id*='separator'],
      [class*='split-line'],
      [id*='split-line'] {
        display: none !important;
        visibility: hidden !important;
        border: 0 !important;
        background: transparent !important;
      }

      #novel_content p,
      #novelContent p,
      .novel_view_area p,
      .novel_view p,
      .viewer_contents p,
      .viewer_body p,
      .episode-content p,
      .read_area p,
      article p,
      main p,
      #novel_content span,
      #novelContent span,
      .novel_view_area span,
      .novel_view span,
      .viewer_contents span,
      .viewer_body span,
      .episode-content span,
      .read_area span,
      article span,
      main span {
        text-decoration: none !important;
        border-top: 0 !important;
        border-bottom: 0 !important;
        box-shadow: none !important;
      }
    `;
    }
    if (isMunpiaReadingPage(url)) {
        return `
      html,
      body {
        background: var(--sticky-paper) !important;
        background-color: var(--sticky-paper) !important;
        background-image: none !important;
        color: var(--sticky-ink) !important;
      }

      header,
      footer,
      nav,
      aside,
      [class*='toolbar'],
      [id*='toolbar'],
      [class*='viewer_top'],
      [id*='viewer_top'],
      [class*='viewer-header'],
      [id*='viewer-header'],
      [class*='topbar'],
      [id*='topbar'],
      [class*='read_option'],
      [id*='read_option'],
      [class*='view_option'],
      [id*='view_option'],
      [class*='comment'],
      [id*='comment'],
      [class*='reply'],
      [id*='reply'],
      [class*='share'],
      [id*='share'],
      [class*='option'],
      [id*='option'],
      [class*='util'],
      [id*='util'] {
        background: var(--sticky-paper) !important;
        background-color: var(--sticky-paper) !important;
        background-image: none !important;
        box-shadow: none !important;
        border-color: rgba(var(--sticky-line-rgb, 120, 109, 36), 0.24) !important;
      }
    `;
    }
    return "";
}
function normalizeReaderText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
}
function isNextEpisodeActionText(text) {
    return /다음\s*화|다음화|next/i.test(normalizeReaderText(text));
}
function isVisibleReaderElement(node) {
    if (!(node instanceof HTMLElement)) {
        return false;
    }
    const style = window.getComputedStyle(node);
    const rect = node.getBoundingClientRect();
    return style.display !== "none"
        && style.visibility !== "hidden"
        && Number(style.opacity || "1") > 0
        && rect.width > 0
        && rect.height > 0;
}
function hideMunpiaChromeEarly() {
    if (!isMunpiaReadingPage(window.location.href)) {
        return;
    }
    const viewportWidth = Math.max(window.innerWidth || 0, document.documentElement?.clientWidth || 0);
    const viewportHeight = Math.max(window.innerHeight || 0, document.documentElement?.clientHeight || 0);
    const looksLikeThinDivider = (node, rect, text, style) => {
        const descriptor = [
            node.tagName,
            node.className,
            node.id,
            node.getAttribute('role')
        ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
        const controlCount = node.querySelectorAll('button, [role="button"], a, input, select, textarea').length;
        const borderTop = Number.parseFloat(style.borderTopWidth || '0');
        const borderBottom = Number.parseFloat(style.borderBottomWidth || '0');
        return controlCount === 0
            && (node.tagName.toLowerCase() === 'hr'
                || descriptor.includes('divider')
                || descriptor.includes('separator')
                || descriptor.includes('split')
                || (text.length === 0 && rect.width >= 120 && rect.height <= 4)
                || (text.length === 0 && rect.width >= 120 && rect.height <= 12 && (borderTop >= 1 || borderBottom >= 1)));
    };
    document.querySelectorAll("body *").forEach((node) => {
        if (!isVisibleReaderElement(node)) {
            return;
        }
        const style = window.getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        const text = normalizeReaderText(node.innerText || node.textContent || "");
        if (isNextEpisodeActionText(text)) {
            return;
        }
        if ((style.position === "fixed" || style.position === "sticky") && rect.width >= viewportWidth * 0.4 && rect.height <= 120) {
            const nearTop = rect.top <= 18 && rect.bottom <= 140;
            const nearBottom = rect.bottom >= viewportHeight - 10 && rect.top >= viewportHeight - 180;
            if (nearTop || nearBottom) {
                node.style.display = "none";
                return;
            }
        }
        const controlCount = node.querySelectorAll("button, [role='button'], a, input, select, textarea").length;
        const iconCount = node.querySelectorAll("svg, img, i").length;
        const nearBottomAction = rect.bottom >= viewportHeight - 8 && rect.top >= viewportHeight - 220 && rect.height <= 100;
        const looksLikeBottomAction = /목록|댓글|댓글로|위로|설정|가기|공유/.test(text) || controlCount >= 3;
        if (nearBottomAction && looksLikeBottomAction) {
            node.style.display = "none";
            return;
        }
        const nearUpperAction = rect.top > 90 && rect.top < 320 && rect.height <= 96;
        const looksLikeUpperAction = /조회|댓글|추천|선호|공유|가기/.test(text)
            || controlCount >= 2
            || iconCount >= 2;
        if (nearUpperAction && looksLikeUpperAction && text.length <= 80) {
            node.style.display = "none";
            return;
        }
        const nearUpperDivider = rect.top > 40 && rect.top < 260 && rect.width >= viewportWidth * 0.45;
        if (nearUpperDivider && looksLikeThinDivider(node, rect, text, style)) {
            node.style.display = 'none';
        }
    });
}
function hideNovelpiaInlineOverlays() {
    if (!isNovelpiaReadingPage(window.location.href)) {
        return;
    }
    if (document.body?.getAttribute("data-sticky-novelpia-adapter") === "1") {
        return;
    }
    const readerRoot = (document.getElementById("novel_drawing_page")
        || document.getElementById("novel_drawing")
        || document.getElementById("novel_text")
        || document.getElementById("novel_box"));
    if (!(readerRoot instanceof HTMLElement)) {
        return;
    }
    const readerRect = readerRoot.getBoundingClientRect();
    if (readerRect.width < 120 || readerRect.height < 80) {
        return;
    }
    const preserveSelector = [
        "#header_bar",
        "#footer_bar",
        "#theme_box",
        "#comment_box",
        "#list_box",
        "#float-menu",
        "#scroll_up_btn",
        "#scroll_down_btn",
        "#back_info_layer",
        "#next_info_layer",
        "#load_bar",
        "#novel_box",
        "#novel_text",
        "#novel_drawing",
        "#novel_drawing_page",
        "#novel_drawing_page_c",
        "#novel_drawing_left",
        "#novel_drawing_right"
    ].join(", ");
    const topMin = readerRect.top + 12;
    const topMax = readerRect.top + Math.min(260, Math.max(120, readerRect.height * 0.22));
    const likelyMetaText = (text) => {
        return /(댓글|comment|추천|recommend|더보기|미보유콘|작가티콘|\(\d+\)|\d+\s*개|>\s*$)/i.test(text);
    };
    [
        document.getElementById("writer_comments_box"),
        ...Array.from(document.querySelectorAll("[id*='writer_comment'], [class*='writer-comment']"))
    ].forEach((node) => {
        if (node instanceof HTMLElement) {
            node.style.display = "none";
        }
    });
    readerRoot.querySelectorAll("*").forEach((node) => {
        if (!isVisibleReaderElement(node)) {
            return;
        }
        if (node.matches("font, p, span, br, strong, em, b, i")) {
            return;
        }
        const preservedAncestor = node.closest(preserveSelector);
        if (preservedAncestor && preservedAncestor !== node) {
            return;
        }
        if (readerRoot.contains(node) && node.closest("font.line, .line, p")) {
            return;
        }
        const style = window.getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        if (rect.top < topMin || rect.top > topMax || rect.width < 120 || rect.height > 56) {
            return;
        }
        const text = normalizeReaderText(node.innerText || node.textContent || "");
        const controlCount = node.querySelectorAll("button, [role='button'], a, input, select, textarea").length;
        const isOverlayPosition = style.position === "absolute" || style.position === "fixed" || style.position === "sticky";
        const descriptor = [
            node.id,
            node.className,
            node.getAttribute("role")
        ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
        if (likelyMetaText(text)
            && text.length <= 32
            && controlCount <= 2
            && (isOverlayPosition || !readerRoot.contains(node) || descriptor.includes("comment") || descriptor.includes("recommend"))) {
            node.style.display = "none";
            return;
        }
        const looksLikeThinDivider = text.length === 0
            && rect.height <= 8
            && rect.width >= Math.max(160, readerRect.width * 0.45);
        if (looksLikeThinDivider
            && (isOverlayPosition || descriptor.includes("divider") || descriptor.includes("separator") || descriptor.includes("comment"))) {
            node.style.display = "none";
        }
    });
}
function ensureDynamicSiteStyle() {
    const siteStyleHost = getSiteStyleHost();
    if (!siteStyleHost) {
        return;
    }
    const siteStyle = buildDynamicSiteTheme(window.location.href);
    const nextSignature = `${window.location.href}|${siteStyle.length}`;
    let styleElement = document.getElementById(STICKY_READER_SITE_STYLE_ID);
    if (!siteStyle) {
        if (styleElement) {
            styleElement.remove();
        }
        lastSiteStyleSignature = "";
        return;
    }
    if (!styleElement) {
        styleElement = document.createElement("style");
        styleElement.id = STICKY_READER_SITE_STYLE_ID;
        siteStyleHost.appendChild(styleElement);
    }
    else if (styleElement.parentElement !== siteStyleHost) {
        siteStyleHost.appendChild(styleElement);
    }
    if (lastSiteStyleSignature !== nextSignature || styleElement.textContent !== siteStyle) {
        styleElement.textContent = siteStyle;
        lastSiteStyleSignature = nextSignature;
    }
}
const readerReadyAttributeObserver = new MutationObserver(() => {
    if (document.documentElement?.getAttribute(STICKY_READER_READY_ATTR) === "1") {
        clearReaderMaskFailOpenTimer();
        return;
    }
    scheduleReaderMaskFailOpen();
});
let preloadMaintenanceTimer = 0;
let preloadMaintenanceQueued = false;
let observerStarted = false;
let nonVisualObserverStarted = false;
const observer = new MutationObserver(() => {
    scheduleReaderPreloadMaintenance(80);
});
const nonVisualObserver = new MutationObserver((records) => {
    records.forEach((record) => {
        record.addedNodes.forEach((node) => {
            if (node instanceof Element) {
                suppressNonVisualElements(node);
            }
        });
    });
});
function ensureNonVisualObserver() {
    if (nonVisualObserverStarted || !(document.documentElement instanceof Node)) {
        return;
    }
    nonVisualObserver.observe(document.documentElement, {
        childList: true,
        subtree: true
    });
    nonVisualObserverStarted = true;
}
function ensurePreloadObserver() {
    if (observerStarted) {
        return;
    }
    const target = document.body ?? document.documentElement;
    if (!(target instanceof Node)) {
        return;
    }
    observer.observe(target, {
        childList: true,
        subtree: true
    });
    observerStarted = true;
}
function runReaderPreloadMaintenance() {
    ensureNonVisualObserver();
    ensurePreloadObserver();
    ensureReaderShell();
    syncReadyState();
    ensureDynamicSiteStyle();
    hideNovelpiaInlineOverlays();
    hideMunpiaChromeEarly();
}
function scheduleReaderPreloadMaintenance(delay = 80) {
    if (preloadMaintenanceQueued) {
        return;
    }
    preloadMaintenanceQueued = true;
    preloadMaintenanceTimer = window.setTimeout(() => {
        preloadMaintenanceQueued = false;
        preloadMaintenanceTimer = 0;
        runReaderPreloadMaintenance();
    }, delay);
}
runReaderPreloadMaintenance();
if (document.documentElement) {
    readerReadyAttributeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: [STICKY_READER_READY_ATTR]
    });
}
scheduleReaderMaskFailOpen();
document.addEventListener("readystatechange", () => {
    scheduleReaderPreloadMaintenance(0);
});
window.addEventListener("DOMContentLoaded", () => {
    scheduleReaderPreloadMaintenance(0);
});
window.addEventListener("load", () => {
    scheduleReaderPreloadMaintenance(0);
});
window.addEventListener("pageshow", () => {
    scheduleReaderPreloadMaintenance(0);
});
window.setTimeout(() => {
    observer.disconnect();
    if (preloadMaintenanceTimer) {
        window.clearTimeout(preloadMaintenanceTimer);
        preloadMaintenanceTimer = 0;
    }
    preloadMaintenanceQueued = false;
}, 5000);
window.addEventListener("sticky-reader-go-back", () => {
    electron_1.ipcRenderer.send("reader:go-back");
});
const READING_ROOT_SELECTORS = [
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
    ".episode_viewer",
    "main",
    "article"
];
const READING_MIN_TEXT_LENGTH = 300;
const READING_IDLE_MS = 700;
const READING_INTENT_WINDOW_MS = 4000;
const READING_TOP_OFFSET_PX = 12;
const READING_RESTORE_TIMEOUT_MS = 10000;
const READING_RESTORE_RETRY_MS = 300;
const READING_QUOTE_MIN = 18;
const READING_QUOTE_MAX = 60;
let readingIdleTimer = 0;
let readingIntentAt = 0;
let readingRestoreToken = 0;
function isReadingPositionPage() {
    const url = location.href;
    const rule = getReaderPreloadSiteRule(url);
    return Boolean(rule && isReaderPreloadReadingPage(rule.id, url));
}
function normalizeReadingText(text) {
    return text.replace(/\s+/g, " ").trim();
}
function findReadingRoot() {
    for (const selector of READING_ROOT_SELECTORS) {
        const element = document.querySelector(selector);
        if (element instanceof HTMLElement && normalizeReadingText(element.textContent || "").length >= READING_MIN_TEXT_LENGTH) {
            return element;
        }
    }
    return null;
}
function collectReadingTextNodes(root) {
    const nodes = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
            const parent = node.parentElement;
            if (!parent || parent.closest(NON_VISUAL_ELEMENT_SELECTOR) || !node.data.trim()) {
                return NodeFilter.FILTER_REJECT;
            }
            return NodeFilter.FILTER_ACCEPT;
        }
    });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        nodes.push(node);
    }
    return nodes;
}
function getTextNodeRect(node) {
    const range = document.createRange();
    range.selectNodeContents(node);
    return range.getBoundingClientRect();
}
// Text nodes run top to bottom, so the first one whose bottom edge is below the top of the
// viewport is the line being read.
function findFirstVisibleTextNode(nodes) {
    let low = 0;
    let high = nodes.length - 1;
    let found = nodes.length - 1;
    while (low <= high) {
        const middle = (low + high) >> 1;
        const rect = getTextNodeRect(nodes[middle]);
        if (rect.bottom > READING_TOP_OFFSET_PX) {
            found = middle;
            high = middle - 1;
        }
        else {
            low = middle + 1;
        }
    }
    return found;
}
function buildReadingQuote(nodes, index) {
    let quote = "";
    for (let cursor = index; cursor < nodes.length && quote.length < READING_QUOTE_MIN; cursor += 1) {
        const text = normalizeReadingText(nodes[cursor].data);
        quote = quote ? `${quote} ${text}` : text;
    }
    return quote.length > READING_QUOTE_MAX ? `${quote.slice(0, READING_QUOTE_MAX).trimEnd()}…` : quote;
}
function readEpisodeLabel() {
    const heading = document.querySelector("#sticky-munpia-reader-title, .episode-title, .ep_title, .tit_episode, h1");
    const sources = [document.title, heading?.textContent || ""];
    const patterns = [/제?\s*(\d{1,5})\s*화/, /(\d{1,5})\s*회/, /\bEP\.?\s*(\d{1,5})/i, /(\d{1,5})\s*장/];
    for (const source of sources) {
        for (const pattern of patterns) {
            const match = source.match(pattern);
            if (match) {
                return `${match[1]}화`;
            }
        }
    }
    return "";
}
function readReadingTitle() {
    const heading = document.querySelector("#sticky-munpia-reader-title, .episode-title, .ep_title, .tit_episode, h1");
    return normalizeReadingText(heading?.textContent || document.title || "").slice(0, 120);
}
function computeReadingPosition() {
    if (!isReadingPositionPage()) {
        return null;
    }
    const root = findReadingRoot();
    const nodes = root ? collectReadingTextNodes(root) : [];
    if (nodes.length < 3) {
        return null;
    }
    const index = findFirstVisibleTextNode(nodes);
    let total = 0;
    let before = 0;
    nodes.forEach((node, cursor) => {
        const length = normalizeReadingText(node.data).length;
        total += length;
        if (cursor < index) {
            before += length;
        }
    });
    const scroller = document.scrollingElement;
    const atEnd = Boolean(scroller && scroller.scrollTop > 0 && scroller.scrollTop + window.innerHeight >= scroller.scrollHeight - 4);
    return {
        url: location.href,
        title: readReadingTitle(),
        episode: readEpisodeLabel(),
        percent: atEnd ? 100 : Math.round((before / Math.max(1, total)) * 100),
        quote: buildReadingQuote(nodes, index)
    };
}
function reportReadingPosition(restored = false) {
    const position = computeReadingPosition();
    if (position) {
        electron_1.ipcRenderer.send("reading:report", restored ? { ...position, restored: true } : position);
    }
}
function markReadingIntent() {
    readingIntentAt = Date.now();
}
// Only scrolling the reader asked for is recorded; layout jumps (memo mode rebuilding the page,
// late-loading content) must not overwrite a saved spot with the top of the page.
function handleReadingScroll() {
    if (Date.now() - readingIntentAt > READING_INTENT_WINDOW_MS) {
        return;
    }
    window.clearTimeout(readingIdleTimer);
    readingIdleTimer = window.setTimeout(() => {
        readingIdleTimer = 0;
        reportReadingPosition();
    }, READING_IDLE_MS);
}
const READING_RESTORE_TOP_PX = 24;
const READING_RESTORE_TOLERANCE_PX = 8;
const READING_RESTORE_STABLE_CHECKS = 3;
function scrollTextNodeIntoView(node) {
    const target = node.parentElement;
    if (!target) {
        return;
    }
    // Reading pages get smooth scrolling from the site theme; the restore jumps instead of animating.
    target.scrollIntoView({ block: "start", behavior: "instant" });
    const rect = getTextNodeRect(node);
    if (Math.abs(rect.top - READING_RESTORE_TOP_PX) > 2) {
        window.scrollBy({ top: rect.top - READING_RESTORE_TOP_PX, behavior: "instant" });
    }
}
// Finds the saved line by its quote; repeated lines ("……") are resolved by the saved percentage,
// and a quote that no longer exists falls back to the percentage alone.
function findStoredReadingTarget(nodes, stored) {
    const lengths = nodes.map((node) => normalizeReadingText(node.data).length);
    const total = lengths.reduce((sum, length) => sum + length, 0);
    const probe = normalizeReadingText(stored.quote.replace(/…$/, "")).slice(0, 24);
    let best = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    let offset = 0;
    nodes.forEach((node, index) => {
        const text = normalizeReadingText(node.data);
        if (probe && (text.startsWith(probe) || (text.length < probe.length && probe.startsWith(text)))) {
            const distance = Math.abs((offset / Math.max(1, total)) * 100 - stored.percent);
            if (distance < bestDistance) {
                best = index;
                bestDistance = distance;
            }
        }
        offset += lengths[index];
    });
    if (best >= 0) {
        return best;
    }
    const goal = (stored.percent / 100) * total;
    let running = 0;
    for (let index = 0; index < nodes.length; index += 1) {
        if (running + lengths[index] > goal) {
            return index;
        }
        running += lengths[index];
    }
    return nodes.length - 1;
}
async function restoreReadingPosition() {
    const token = ++readingRestoreToken;
    if (!isReadingPositionPage()) {
        return;
    }
    const url = location.href;
    let stored = null;
    try {
        const value = await electron_1.ipcRenderer.invoke("reading:get", url);
        if (value && typeof value === "object") {
            const candidate = value;
            if (typeof candidate.quote === "string" && Number.isFinite(candidate.percent)) {
                stored = { url, percent: Number(candidate.percent), quote: candidate.quote };
            }
        }
    }
    catch {
        return;
    }
    if (!stored || (stored.percent <= 0 && !stored.quote)) {
        return;
    }
    const target = stored;
    const armedAt = Date.now();
    let applied = false;
    let stableChecks = 0;
    let lastTop = Number.NaN;
    // The viewport and late-loading text can still shift right after load, so the line is put back
    // until it stays put for a few checks. Nothing is re-measured: the saved record is announced as is.
    const attempt = () => {
        if (token !== readingRestoreToken || location.href !== url || readingIntentAt > armedAt) {
            return;
        }
        const root = findReadingRoot();
        const nodes = root ? collectReadingTextNodes(root) : [];
        if (nodes.length >= 3) {
            if (!applied) {
                const current = computeReadingPosition();
                if (current && current.percent > 2) {
                    return;
                }
            }
            const node = nodes[findStoredReadingTarget(nodes, target)];
            const top = getTextNodeRect(node).top;
            // A line near the end cannot reach the top of the view; it is settled once scrolling stops moving it.
            const settled = Math.abs(top - READING_RESTORE_TOP_PX) <= READING_RESTORE_TOLERANCE_PX || Math.abs(top - lastTop) <= 1;
            lastTop = top;
            if (applied && settled) {
                stableChecks += 1;
                if (stableChecks >= READING_RESTORE_STABLE_CHECKS) {
                    const position = computeReadingPosition();
                    if (position) {
                        electron_1.ipcRenderer.send("reading:report", { ...position, percent: target.percent, quote: target.quote, restored: true });
                    }
                    return;
                }
            }
            else {
                stableChecks = 0;
                applied = true;
                scrollTextNodeIntoView(node);
            }
        }
        if (Date.now() - armedAt < READING_RESTORE_TIMEOUT_MS) {
            window.setTimeout(attempt, READING_RESTORE_RETRY_MS);
        }
    };
    window.setTimeout(attempt, READING_RESTORE_RETRY_MS);
}
["wheel", "keydown", "mousedown", "touchstart"].forEach((type) => {
    window.addEventListener(type, markReadingIntent, { capture: true, passive: true });
});
// The shell dispatches this before it scrolls the page on the reader's behalf (leaving the disguise screen).
window.addEventListener("sticky-reading-intent", markReadingIntent);
document.addEventListener("scroll", handleReadingScroll, { capture: true, passive: true });
let readingWatchedUrl = location.href;
window.addEventListener("load", () => {
    readingWatchedUrl = location.href;
    void restoreReadingPosition();
});
// Single-page viewers swap episodes without a load event; a URL change starts a new restore.
window.setInterval(() => {
    if (location.href !== readingWatchedUrl && document.readyState === "complete") {
        readingWatchedUrl = location.href;
        void restoreReadingPosition();
    }
}, 1000);
// A scroll that has not been saved yet is saved on the way out.
window.addEventListener("pagehide", () => {
    if (readingIdleTimer) {
        window.clearTimeout(readingIdleTimer);
        readingIdleTimer = 0;
        reportReadingPosition();
    }
});
