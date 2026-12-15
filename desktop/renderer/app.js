"use strict";
// Incremental TypeScript migration source-of-truth for the renderer entry.
const DEFAULT_BOOKMARKS = SITE_PRESETS.map((site) => ({
    id: site.id,
    name: site.name,
    url: getPresetHomeUrl(site),
    meta: getPresetMeta(site)
}));
const DEFAULT_SETTINGS = DEFAULT_RENDERER_SETTINGS;
const STORAGE_KEYS = {
    bookmarks: "sticky.desktop.bookmarks",
    recentPages: "sticky.desktop.recentPages",
    settings: "sticky.desktop.settings",
    novelpiaTypography: "sticky.desktop.novelpiaTypography",
    currentUrl: "sticky.desktop.currentUrl",
    simplifyEnabled: "sticky.desktop.simplifyEnabled"
};
const DEFAULT_STAGE_NOTICE = {
    eyebrow: "",
    title: "Loading",
    body: ""
};
const state = {
    bookmarks: mergePresetBookmarks(loadJson(STORAGE_KEYS.bookmarks, DEFAULT_BOOKMARKS)),
    recentPages: loadJson(STORAGE_KEYS.recentPages, []),
    settings: normalizeRendererSettings(loadJson(STORAGE_KEYS.settings, DEFAULT_SETTINGS)),
    novelpiaTypography: loadJson(STORAGE_KEYS.novelpiaTypography, null),
    currentUrl: getInitialUrl(),
    simplifyEnabled: localStorage.getItem(STORAGE_KEYS.simplifyEnabled) === "true",
    ambientThemeKey: "",
    windowMeta: {
        collapsed: false,
        alwaysOnTop: false
    }
};
const elements = {};
let activeDrawer = "";
let activeOverlayPanelKind = "";
let siteSwitchToastTimer = 0;
let loadingFallbackTimer = 0;
let requestedSimplifyEnabled = state.simplifyEnabled;
let memoModeIntentRevision = 0;
let appliedMemoModeIntentRevision = 0;
let memoModeTransitionGeneration = 0;
let activeMemoModeTransitionGuard = null;
let memoModeTransitionPromise = null;
let settingsRefreshTimer = 0;
let settingsRefreshRequested = false;
let settingsRefreshPromise = null;
let overlayPanelToggleQueue = Promise.resolve();
const windowDrag = {
    active: false,
    pointerId: null,
    requestId: 0,
    originX: 0,
    originY: 0,
    startScreenX: 0,
    startScreenY: 0,
    currentX: 0,
    currentY: 0,
    moved: false
};
document.addEventListener("DOMContentLoaded", initialize);
window.addEventListener("error", handleGlobalError);
window.addEventListener("unhandledrejection", handleUnhandledRejection);
function shouldAdoptStoredNovelpiaTypography() {
    const settings = normalizeRendererSettings(state.settings);
    return Boolean(state.novelpiaTypography
        && !settings.initializedFromNovelpia
        && settings.fontSize === DEFAULT_RENDERER_SETTINGS.fontSize
        && settings.lineHeight === DEFAULT_RENDERER_SETTINGS.lineHeight
        && settings.letterSpacing === DEFAULT_RENDERER_SETTINGS.letterSpacing
        && settings.fontFamilyPreset === DEFAULT_RENDERER_SETTINGS.fontFamilyPreset);
}
function adoptStoredNovelpiaTypography() {
    if (!shouldAdoptStoredNovelpiaTypography() || !state.novelpiaTypography) {
        return;
    }
    state.settings.fontSize = Number(state.novelpiaTypography.fontSize.toFixed(0));
    state.settings.lineHeight = Number(state.novelpiaTypography.lineHeight.toFixed(2));
    state.settings.letterSpacing = parseLetterSpacingValue(state.novelpiaTypography.letterSpacing, state.novelpiaTypography.fontSize);
    state.settings.fontFamilyPreset = "site";
    state.settings.initializedFromNovelpia = true;
    state.settings = normalizeRendererSettings(state.settings);
    persistJson(STORAGE_KEYS.settings, state.settings);
}
function initialize() {
    adoptStoredNovelpiaTypography();
    cacheElements();
    startReaderController();
    bindEvents();
    applySettings();
    renderBookmarks();
    renderRecentPages();
    renderHelpSiteList();
    renderState();
    attachReaderEvents();
    hydrateWindowState();
    hydrateShortcutCommands();
    hydrateOverlayPanelBridge();
    initializeStealth();
    initializeReadingHandoff();
    queueInitialNavigation();
    void hydrateStartupStatus();
    scheduleRendererReadyReport();
}
function scheduleRendererReadyReport() {
    window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
            const stageRect = elements.browserStage?.getBoundingClientRect();
            window.stickyDesktop?.reportRendererReady({
                shellElementCount: document.querySelectorAll(".compact-shell, .browser-toolbar, .browser-stage").length,
                stageWidth: Math.round(stageRect?.width ?? 0),
                stageHeight: Math.round(stageRect?.height ?? 0)
            });
        });
    });
}
async function hydrateStartupStatus() {
    if (!window.stickyDesktop?.getStartupStatus) {
        return;
    }
    try {
        const startupStatus = await window.stickyDesktop.getStartupStatus();
        if (startupStatus.profileRecovered) {
            showStartupNotice("WINDOWS RECOVERY", "Saved reading data was kept. Please sign in to each site again.", 9000);
            return;
        }
        if (startupStatus.legacyDataMigrated) {
            showStartupNotice("DATA MOVED", "Reader data is now stored in the Windows local app folder.", 6000);
        }
    }
    catch (error) {
        console.error(error);
    }
}
function showStartupNotice(title, message, durationMs) {
    if (!elements.siteSwitchToast) {
        return;
    }
    window.clearTimeout(siteSwitchToastTimer);
    elements.siteSwitchToast.innerHTML = `<strong>${escapeHtml(title)}</strong><span>${escapeHtml(message)}</span>`;
    elements.siteSwitchToast.classList.remove("is-hidden");
    siteSwitchToastTimer = window.setTimeout(() => {
        elements.siteSwitchToast?.classList.add("is-hidden");
    }, durationMs);
}
function queryElement(selector) {
    return document.querySelector(selector);
}
function cacheElements() {
    elements.bookmarkList = queryElement("#bookmark-list");
    elements.bookmarkForm = queryElement("#bookmark-form");
    elements.bookmarkName = queryElement("#bookmark-name");
    elements.bookmarkUrl = queryElement("#bookmark-url");
    elements.recentList = queryElement("#recent-list");
    elements.addressForm = queryElement("#address-form");
    elements.addressInput = queryElement("#address-input");
    elements.browserStage = queryElement(".browser-stage");
    elements.titleHitArea = queryElement("#title-hit-area");
    elements.toggleHelpButton = queryElement("#toggle-help");
    elements.helpPopup = queryElement("#help-popup");
    elements.closeHelpButton = queryElement("#close-help");
    elements.settingsPopup = queryElement("#settings-popup");
    elements.closeSettingsButton = queryElement("#close-settings");
    elements.siteHelpList = queryElement("#site-help-list");
    elements.closeWindowButton = queryElement("#close-window");
    elements.minimizeWindowButton = queryElement("#minimize-window");
    elements.maximizeWindowButton = queryElement("#maximize-window");
    elements.backButton = queryElement("#go-back");
    elements.forwardButton = queryElement("#go-forward");
    elements.reloadButton = queryElement("#reload-page");
    elements.toggleSimplifyButton = queryElement("#toggle-simplify");
    elements.toggleBookmarksButton = queryElement("#toggle-bookmarks");
    elements.toggleHistoryButton = queryElement("#toggle-history");
    elements.toggleSettingsButton = queryElement("#toggle-settings");
    elements.statusText = queryElement("#status-text");
    elements.pageTitle = queryElement("#page-title");
    elements.stagePlaceholder = queryElement("#stage-placeholder");
    elements.stageCover = queryElement("#stage-cover");
    elements.stagePlaceholderEyebrow = queryElement("#stage-placeholder .eyebrow");
    elements.stagePlaceholderTitle = queryElement("#stage-placeholder h2");
    elements.stagePlaceholderBody = queryElement("#stage-placeholder .muted");
    elements.readerStageHost = queryElement("#reader-stage-host");
    elements.siteSwitchToast = queryElement("#site-switch-toast");
    elements.bookmarkDrawer = queryElement("#bookmark-drawer");
    elements.recentDrawer = queryElement("#recent-drawer");
    elements.fontSize = queryElement("#font-size");
    elements.fontSizeValue = queryElement("#font-size-value");
    elements.lineHeight = queryElement("#line-height");
    elements.lineHeightValue = queryElement("#line-height-value");
    elements.letterSpacing = queryElement("#letter-spacing");
    elements.letterSpacingValue = queryElement("#letter-spacing-value");
    elements.fontFamilyPreset = queryElement("#font-family-preset");
}
function waitForRendererPaint() {
    return new Promise((resolve) => {
        window.requestAnimationFrame(() => {
            window.requestAnimationFrame(() => resolve());
        });
    });
}
function waitForBoundedReaderTask(task, timeoutMs, fallback, label, expire) {
    return new Promise((resolve) => {
        let completed = false;
        const timerId = window.setTimeout(() => {
            if (completed) {
                return;
            }
            completed = true;
            expire?.();
            console.warn(`${label} exceeded ${timeoutMs}ms; restoring the last visible frame.`);
            resolve(fallback);
        }, timeoutMs);
        task.then((value) => {
            if (completed) {
                return;
            }
            completed = true;
            window.clearTimeout(timerId);
            resolve(value);
        }, (error) => {
            console.error(error);
            if (completed) {
                return;
            }
            completed = true;
            expire?.();
            window.clearTimeout(timerId);
            resolve(fallback);
        });
    });
}
async function flushSettingsReaderRefreshes() {
    if (settingsRefreshPromise) {
        return settingsRefreshPromise;
    }
    settingsRefreshPromise = (async () => {
        try {
            await acquireReaderVisualHold("settings-refresh");
            while (settingsRefreshRequested) {
                settingsRefreshRequested = false;
                if (memoModeTransitionPromise) {
                    await memoModeTransitionPromise;
                }
                if (!readerController.isAttached()) {
                    continue;
                }
                if (state.simplifyEnabled) {
                    const applied = await waitForBoundedReaderTask(applySimplifyMode(), 4000, true, "Settings memo refresh");
                    if (!applied) {
                        requestedSimplifyEnabled = state.simplifyEnabled;
                    }
                }
                else {
                    await waitForBoundedReaderTask((async () => {
                        await applyAmbientPageTheme();
                        await applySiteDomAdapter();
                    })(), 4000, undefined, "Settings web refresh");
                }
                await ensureReaderSurfaceVisibleAfterTransition();
            }
        }
        finally {
            releaseReaderVisualHold("settings-refresh");
        }
    })();
    try {
        await settingsRefreshPromise;
    }
    finally {
        settingsRefreshPromise = null;
        if (settingsRefreshRequested) {
            window.clearTimeout(settingsRefreshTimer);
            settingsRefreshTimer = window.setTimeout(() => {
                settingsRefreshTimer = 0;
                void flushSettingsReaderRefreshes();
            }, 0);
        }
    }
}
function scheduleSettingsReaderRefresh() {
    settingsRefreshRequested = true;
    window.clearTimeout(settingsRefreshTimer);
    settingsRefreshTimer = window.setTimeout(() => {
        settingsRefreshTimer = 0;
        void flushSettingsReaderRefreshes();
    }, 90);
}
async function persistSettingsAndRefresh() {
    state.settings = normalizeRendererSettings(state.settings);
    applySettings();
    persistJson(STORAGE_KEYS.settings, state.settings);
    scheduleSettingsReaderRefresh();
}
function createMemoModeTransitionGuard(revision) {
    const generation = ++memoModeTransitionGeneration;
    let expired = false;
    let guard;
    guard = {
        revision,
        generation,
        get expired() {
            return expired;
        },
        isCurrent: () => (!expired
            && activeMemoModeTransitionGuard === guard
            && memoModeIntentRevision === revision
            && memoModeTransitionGeneration === generation),
        expire: () => {
            expired = true;
        }
    };
    activeMemoModeTransitionGuard = guard;
    return guard;
}
function expireMemoModeTransitionGuard(guard) {
    guard?.expire();
    if (guard && activeMemoModeTransitionGuard === guard) {
        activeMemoModeTransitionGuard = null;
    }
}
async function commitMemoModeTarget(isEnabled, guard) {
    if (!canCommitMemoModeTransition(guard)) {
        return false;
    }
    state.simplifyEnabled = isEnabled;
    persistScalar(STORAGE_KEYS.simplifyEnabled, isEnabled ? "true" : "false");
    updateSimplifyButton();
    if (!readerController.isAttached()) {
        return true;
    }
    if (!isEnabled) {
        setStatus("Switching to web mode");
        const reloadCompletion = waitForReaderReloadCompletion(10000);
        readerController.reload();
        const settled = await reloadCompletion;
        if (!canCommitMemoModeTransition(guard)) {
            return false;
        }
        setLoading(false);
        setStatus(settled ? "Web mode enabled" : "Web mode enabled while the page continues loading");
        return true;
    }
    return applySimplifyMode(guard);
}
async function runMemoModeTransitions() {
    elements.toggleSimplifyButton?.setAttribute("aria-busy", "true");
    elements.toggleSimplifyButton?.classList.add("is-transitioning");
    try {
        await acquireReaderVisualHold("mode-transition");
        do {
            while (appliedMemoModeIntentRevision < memoModeIntentRevision) {
                const targetRevision = memoModeIntentRevision;
                const targetEnabled = requestedSimplifyEnabled;
                const transitionGuard = createMemoModeTransitionGuard(targetRevision);
                const applied = state.simplifyEnabled === targetEnabled
                    ? true
                    : await waitForBoundedReaderTask(commitMemoModeTarget(targetEnabled, transitionGuard), 4000, true, "Memo mode transition", () => transitionGuard.expire());
                expireMemoModeTransitionGuard(transitionGuard);
                appliedMemoModeIntentRevision = targetRevision;
                if (!applied && targetRevision === memoModeIntentRevision) {
                    requestedSimplifyEnabled = state.simplifyEnabled;
                }
            }
            await ensureReaderSurfaceVisibleAfterTransition();
            await waitForRendererPaint();
        } while (appliedMemoModeIntentRevision < memoModeIntentRevision);
    }
    catch (error) {
        console.error(error);
        expireMemoModeTransitionGuard(activeMemoModeTransitionGuard);
        requestedSimplifyEnabled = state.simplifyEnabled;
        appliedMemoModeIntentRevision = memoModeIntentRevision;
        setLoading(false);
        await ensureReaderSurfaceVisibleAfterTransition();
        setStatus("The last page is still available");
    }
    finally {
        expireMemoModeTransitionGuard(activeMemoModeTransitionGuard);
        releaseReaderVisualHold("mode-transition");
        elements.toggleSimplifyButton?.removeAttribute("aria-busy");
        elements.toggleSimplifyButton?.classList.remove("is-transitioning");
        updateSimplifyButton();
    }
}
function ensureMemoModeTransition() {
    if (memoModeTransitionPromise) {
        return memoModeTransitionPromise;
    }
    memoModeTransitionPromise = runMemoModeTransitions().finally(() => {
        memoModeTransitionPromise = null;
    });
    return memoModeTransitionPromise;
}
async function setMemoModeEnabled(isEnabled) {
    expireMemoModeTransitionGuard(activeMemoModeTransitionGuard);
    requestedSimplifyEnabled = isEnabled;
    memoModeIntentRevision += 1;
    await ensureMemoModeTransition();
}
async function toggleMemoMode() {
    await setMemoModeEnabled(!requestedSimplifyEnabled);
}
function getOverlayPanelSettingsPayload() {
    return {
        fontSize: state.settings.fontSize,
        lineHeight: state.settings.lineHeight,
        letterSpacing: state.settings.letterSpacing,
        fontFamilyPreset: state.settings.fontFamilyPreset
    };
}
async function toggleOverlayPanelNow(kind) {
    if (!window.stickyDesktop?.openOverlayPanel || !window.stickyDesktop?.closeOverlayPanel) {
        if (kind === "help") {
            setHelpPopupOpen(!elements.helpPopup?.classList.contains("is-open"));
            return;
        }
        setSettingsPopupOpen(!elements.settingsPopup?.classList.contains("is-open"));
        return;
    }
    if (activeOverlayPanelKind === kind) {
        const panelState = await window.stickyDesktop.closeOverlayPanel();
        activeOverlayPanelKind = panelState.kind;
        renderOverlayPanelState();
        return;
    }
    setHelpPopupOpen(false);
    setSettingsPopupOpen(false);
    const panelState = await window.stickyDesktop.openOverlayPanel({
        kind,
        settings: getOverlayPanelSettingsPayload(),
        stealth: getStealthSettingsPayload()
    });
    activeOverlayPanelKind = panelState.kind;
    renderOverlayPanelState();
}
function toggleOverlayPanel(kind) {
    overlayPanelToggleQueue = overlayPanelToggleQueue
        .then(() => toggleOverlayPanelNow(kind))
        .catch((error) => {
        console.error(error);
        activeOverlayPanelKind = "";
        renderOverlayPanelState();
    });
    return overlayPanelToggleQueue;
}
async function toggleHelpPopupWithOverlay() {
    await toggleOverlayPanel("help");
}
async function toggleSettingsPopupWithOverlay() {
    await toggleOverlayPanel("settings");
}
function bindEvents() {
    if (elements.bookmarkForm) {
        const bookmarkForm = elements.bookmarkForm;
        const bookmarkName = elements.bookmarkName;
        const bookmarkUrl = elements.bookmarkUrl;
        elements.bookmarkForm.addEventListener("submit", (event) => {
            event.preventDefault();
            addBookmark(bookmarkName?.value || "", bookmarkUrl?.value || "");
            bookmarkForm.reset();
        });
    }
    if (elements.addressForm && elements.addressInput) {
        const addressInput = elements.addressInput;
        elements.addressForm.addEventListener("submit", (event) => {
            event.preventDefault();
            navigateTo(addressInput.value);
        });
    }
    if (elements.toggleBookmarksButton) {
        elements.toggleBookmarksButton.addEventListener("click", () => toggleDrawer("bookmarks"));
    }
    if (elements.toggleHistoryButton) {
        elements.toggleHistoryButton.addEventListener("click", () => toggleDrawer("history"));
    }
    if (elements.toggleSettingsButton) {
        elements.toggleSettingsButton.addEventListener("click", (event) => {
            event.stopPropagation();
            void toggleSettingsPopupWithOverlay();
        });
    }
    if (elements.toggleHelpButton) {
        elements.toggleHelpButton.addEventListener("click", (event) => {
            event.stopPropagation();
            void toggleHelpPopupWithOverlay();
        });
    }
    if (elements.closeHelpButton) {
        elements.closeHelpButton.addEventListener("click", () => {
            setHelpPopupOpen(false);
        });
    }
    if (elements.closeSettingsButton) {
        elements.closeSettingsButton.addEventListener("click", () => {
            setSettingsPopupOpen(false);
        });
    }
    if (elements.titleHitArea) {
        elements.titleHitArea.addEventListener("pointerdown", startWindowDrag);
        elements.titleHitArea.addEventListener("dblclick", async () => {
            stopWindowDrag();
            closeTransientPanels();
            const nextState = await window.stickyDesktop?.toggleCollapsedWindow();
            applyWindowState(nextState);
        });
        elements.titleHitArea.addEventListener("contextmenu", async (event) => {
            stopWindowDrag();
            event.preventDefault();
            closeTransientPanels();
            const nextState = await window.stickyDesktop?.toggleAlwaysOnTopWindow();
            applyWindowState(nextState);
        });
    }
    if (elements.closeWindowButton) {
        elements.closeWindowButton.addEventListener("click", () => {
            if (window.stickyDesktop?.closeWindow) {
                window.stickyDesktop.closeWindow();
                return;
            }
            window.close();
        });
    }
    if (elements.backButton) {
        elements.backButton.addEventListener("click", () => {
            readerController.goBack();
        });
    }
    if (elements.forwardButton) {
        elements.forwardButton.addEventListener("click", () => {
            readerController.goForward();
        });
    }
    if (elements.reloadButton) {
        elements.reloadButton.addEventListener("click", () => {
            readerController.reload();
        });
    }
    if (elements.toggleSimplifyButton) {
        elements.toggleSimplifyButton.addEventListener("click", () => {
            void toggleMemoMode();
        });
    }
    if (elements.fontSize) {
        const fontSize = elements.fontSize;
        elements.fontSize.addEventListener("input", async () => {
            state.settings.fontSize = Number(fontSize.value);
            state.settings.initializedFromNovelpia = true;
            await persistSettingsAndRefresh();
        });
    }
    if (elements.lineHeight) {
        const lineHeight = elements.lineHeight;
        elements.lineHeight.addEventListener("input", async () => {
            state.settings.lineHeight = Number(lineHeight.value);
            state.settings.initializedFromNovelpia = true;
            await persistSettingsAndRefresh();
        });
    }
    if (elements.letterSpacing) {
        const letterSpacing = elements.letterSpacing;
        elements.letterSpacing.addEventListener("input", async () => {
            state.settings.letterSpacing = Number(letterSpacing.value);
            state.settings.initializedFromNovelpia = true;
            await persistSettingsAndRefresh();
        });
    }
    if (elements.fontFamilyPreset) {
        const fontFamilyPreset = elements.fontFamilyPreset;
        elements.fontFamilyPreset.addEventListener("change", async () => {
            state.settings.fontFamilyPreset = fontFamilyPreset.value || "site";
            state.settings.initializedFromNovelpia = true;
            await persistSettingsAndRefresh();
        });
    }
    if (elements.browserStage) {
        elements.browserStage.addEventListener("click", () => {
            closeTransientPanels();
        });
    }
    document.addEventListener("pointerdown", (event) => {
        const target = event.target;
        if (!(target instanceof Node)) {
            return;
        }
        const clickedHelpSurface = Boolean(elements.helpPopup
            && !elements.helpPopup.classList.contains("is-hidden")
            && (elements.helpPopup.contains(target) || elements.toggleHelpButton?.contains(target)));
        const clickedSettingsSurface = Boolean(elements.settingsPopup
            && !elements.settingsPopup.classList.contains("is-hidden")
            && (elements.settingsPopup.contains(target) || elements.toggleSettingsButton?.contains(target)));
        if (clickedHelpSurface || clickedSettingsSurface) {
            return;
        }
        setSettingsPopupOpen(false);
        setHelpPopupOpen(false);
    });
    document.addEventListener("keydown", (event) => {
        if (handleSiteShortcutKeydown(event)) {
            return;
        }
        if (event.ctrlKey && event.key.toLowerCase() === "b") {
            event.preventDefault();
            toggleDrawer("bookmarks");
            return;
        }
        if (event.ctrlKey && event.key.toLowerCase() === "h") {
            event.preventDefault();
            toggleDrawer("history");
            return;
        }
        if (event.ctrlKey && event.key === ",") {
            event.preventDefault();
            void toggleSettingsPopupWithOverlay();
            return;
        }
        if (event.ctrlKey && event.key.toLowerCase() === "m") {
            event.preventDefault();
            void toggleMemoMode();
            return;
        }
        if (event.ctrlKey && event.key.toLowerCase() === "r") {
            event.preventDefault();
            readerController.reload();
            return;
        }
        if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "p") {
            event.preventDefault();
            window.stickyDesktop?.toggleAlwaysOnTopWindow().then(applyWindowState);
            return;
        }
        if ((event.altKey && event.key === "ArrowLeft") || (event.ctrlKey && !event.shiftKey && event.code === "BracketLeft")) {
            event.preventDefault();
            goBackCurrentPage();
            return;
        }
        if (event.altKey && event.key === "ArrowRight") {
            event.preventDefault();
            if (readerController.canGoForward()) {
                readerController.goForward();
            }
            return;
        }
        if (event.key === "Escape") {
            if (activeOverlayPanelKind) {
                event.preventDefault();
                activeOverlayPanelKind = "";
                renderOverlayPanelState();
                void window.stickyDesktop?.closeOverlayPanel?.();
                return;
            }
            if (elements.settingsPopup && !elements.settingsPopup.classList.contains("is-hidden")) {
                setSettingsPopupOpen(false);
                return;
            }
            if (elements.helpPopup && !elements.helpPopup.classList.contains("is-hidden")) {
                setHelpPopupOpen(false);
                return;
            }
            closeDrawers();
        }
    });
    document.addEventListener("pointermove", handleWindowDragMove);
    document.addEventListener("pointerup", stopWindowDrag);
    document.addEventListener("pointercancel", stopWindowDrag);
    window.addEventListener("blur", () => stopWindowDrag());
}
function handleGlobalError(event) {
    const message = event?.error?.message || event?.message || "Renderer error";
    console.error(event?.error || message);
    setLoading(true);
    setStageNotice("Error", "Renderer problem", message);
    setStatus(`Error: ${message}`);
}
function handleUnhandledRejection(event) {
    const reason = event?.reason;
    const message = reason?.message || String(reason || "Unhandled rejection");
    console.error(reason);
    setLoading(true);
    setStageNotice("Error", "Async problem", message);
    setStatus(`Error: ${message}`);
}
function hydrateShortcutCommands() {
    if (window.stickyDesktop?.onShortcutCommand) {
        window.stickyDesktop.onShortcutCommand((command) => {
            handleShortcutCommand(command);
        });
    }
}
function hydrateOverlayPanelBridge() {
    if (!window.stickyDesktop) {
        return;
    }
    window.stickyDesktop.onOverlaySettingsUpdate(async (nextSettings) => {
        state.settings.fontSize = Number(nextSettings.fontSize);
        state.settings.lineHeight = Number(nextSettings.lineHeight);
        state.settings.letterSpacing = Number(nextSettings.letterSpacing);
        state.settings.fontFamilyPreset = nextSettings.fontFamilyPreset;
        state.settings.initializedFromNovelpia = true;
        await persistSettingsAndRefresh();
    });
    window.stickyDesktop.onOverlayPanelState((payload) => {
        activeOverlayPanelKind = payload.kind;
        renderOverlayPanelState();
    });
}
function renderState() {
    if (elements.addressInput) {
        elements.addressInput.value = state.currentUrl;
    }
    if (elements.pageTitle) {
        elements.pageTitle.textContent = simplifyHost(state.currentUrl);
    }
    renderHelpSiteList();
    updateSimplifyButton();
    renderWindowState();
    renderDrawers();
    renderOverlayPanelState();
}
function renderOverlayPanelState() {
    elements.toggleSettingsButton?.classList.toggle("is-active", activeOverlayPanelKind === "settings");
    elements.toggleHelpButton?.classList.toggle("is-active", activeOverlayPanelKind === "help");
}
function setLoading(isLoading) {
    if (isLoading) {
        setStageNotice(DEFAULT_STAGE_NOTICE.eyebrow, DEFAULT_STAGE_NOTICE.title, DEFAULT_STAGE_NOTICE.body);
    }
    document.body.classList.toggle("is-loading", isLoading);
    elements.stageCover?.classList.toggle("is-hidden", !isLoading && !isReaderModalOverlayActive());
    elements.stagePlaceholder?.classList.toggle("is-hidden", !isLoading || isReaderModalOverlayActive());
}
function setStageNotice(eyebrow, title, body) {
    if (elements.stagePlaceholderEyebrow) {
        elements.stagePlaceholderEyebrow.textContent = eyebrow;
        elements.stagePlaceholderEyebrow.classList.toggle("is-hidden", !eyebrow);
    }
    if (elements.stagePlaceholderTitle) {
        elements.stagePlaceholderTitle.textContent = title;
    }
    if (elements.stagePlaceholderBody) {
        elements.stagePlaceholderBody.textContent = body;
        elements.stagePlaceholderBody.classList.toggle("is-hidden", !body);
    }
}
function setStatus(message) {
    if (elements.statusText) {
        elements.statusText.textContent = message;
    }
}
