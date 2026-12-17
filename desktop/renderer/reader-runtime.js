"use strict";
function canCommitMemoModeTransition(guard) {
    return guard?.isCurrent() ?? true;
}
let activeReaderLoadToken = 0;
let preparedReaderLoadToken = -1;
let finalizedReaderLoadToken = -1;
let revealedReaderLoadToken = -1;
let ambientThemeSignature = "";
let readerScrollbarCssKey = "";
const pendingReaderRefreshTimers = new Set();
const POST_LOAD_REFRESH_DELAYS = [80, 700];
const EARLY_REVEAL_DELAY = 32;
const READER_FAIL_OPEN_DELAY = 1800;
const READER_READY_REVISION_ATTR = "data-sticky-reader-ready-revision";
let readerReadyRevision = 0;
let readerFailOpenTimer = 0;
let ambientThemeJob = Promise.resolve();
let siteAdapterJob = Promise.resolve();
const readerReloadWaiters = new Set();
function shouldAdoptNovelpiaTypographyDefaults() {
    const settings = normalizeRendererSettings(state.settings);
    return (!settings.initializedFromNovelpia
        && settings.fontSize === DEFAULT_RENDERER_SETTINGS.fontSize
        && settings.lineHeight === DEFAULT_RENDERER_SETTINGS.lineHeight
        && settings.letterSpacing === DEFAULT_RENDERER_SETTINGS.letterSpacing
        && settings.fontFamilyPreset === DEFAULT_RENDERER_SETTINGS.fontFamilyPreset);
}
function getGlobalReaderTypography() {
    return buildTypographyPresetFromSettings(state.settings, state.novelpiaTypography);
}
function getTypographySignature(typography) {
    return [
        typography.fontSize.toFixed(2),
        typography.lineHeight.toFixed(3),
        typography.letterSpacing,
        typography.fontFamily
    ].join("|");
}
function shouldBlockOnSiteAdapter(url) {
    return isMunpiaUrl(url) && isReadingUrl(url);
}
function shouldApplySiteAdapter(url) {
    const value = String(url || "").toLowerCase();
    const shouldApplyMemoCatalogAdapter = state.simplifyEnabled
        && isSupportedNovelSite(url)
        && !isAuthPage(url)
        && !isReadingUrl(url);
    return (shouldBlockOnSiteAdapter(url)
        || (value.includes("novelpia.com") && !isAuthPage(url))
        || shouldApplyMemoCatalogAdapter);
}
function shouldScheduleAdapterRefreshes(url) {
    return shouldApplySiteAdapter(url);
}
function clearPendingReaderRefreshTimers() {
    pendingReaderRefreshTimers.forEach((timerId) => {
        window.clearTimeout(timerId);
    });
    pendingReaderRefreshTimers.clear();
}
function clearReaderFailOpenTimer() {
    window.clearTimeout(readerFailOpenTimer);
    readerFailOpenTimer = 0;
}
function settleReaderReloadWaiters(loadToken, settled) {
    readerReloadWaiters.forEach((waiter) => {
        if (loadToken < waiter.minimumLoadToken) {
            return;
        }
        window.clearTimeout(waiter.timerId);
        readerReloadWaiters.delete(waiter);
        waiter.resolve(settled);
    });
}
function waitForReaderReloadCompletion(timeoutMs = 10000) {
    const minimumLoadToken = activeReaderLoadToken + 1;
    return new Promise((resolve) => {
        const waiter = {
            minimumLoadToken,
            timerId: 0,
            resolve
        };
        waiter.timerId = window.setTimeout(() => {
            readerReloadWaiters.delete(waiter);
            resolve(false);
        }, Math.max(250, timeoutMs));
        readerReloadWaiters.add(waiter);
    });
}
function scheduleReaderFailOpen(loadToken) {
    clearReaderFailOpenTimer();
    readerFailOpenTimer = window.setTimeout(() => {
        readerFailOpenTimer = 0;
        if (loadToken !== activeReaderLoadToken || revealedReaderLoadToken === loadToken) {
            return;
        }
        void setReaderReadyState(true);
        readerController.setVisible(true);
        setLoading(false);
        setStatus("Page is still loading");
        settleReaderReloadWaiters(loadToken, false);
    }, READER_FAIL_OPEN_DELAY);
}
function beginBlockingReaderLoading(loadToken) {
    if (loadToken !== activeReaderLoadToken) {
        return;
    }
    readerController.setVisible(false);
    setLoading(true);
    setStatus("Loading page inside desktop viewer");
    window.clearTimeout(loadingFallbackTimer);
    loadingFallbackTimer = window.setTimeout(() => {
        setStageNotice("Loading", "Still preparing the reading board", "The site is taking a little longer than usual.");
    }, 3500);
}
function shouldUseBlockingLoadingForNavigation(targetUrl) {
    if (isReadingUrl(targetUrl)) {
        return true;
    }
    if (!state.simplifyEnabled) {
        return false;
    }
    return shouldApplySiteAdapter(targetUrl);
}
function scheduleReaderLoadingIndicator(loadToken, targetUrl) {
    window.clearTimeout(loadingFallbackTimer);
    if (!shouldUseBlockingLoadingForNavigation(targetUrl)) {
        return;
    }
    beginBlockingReaderLoading(loadToken);
    scheduleReaderFailOpen(loadToken);
}
async function captureNovelpiaTypographyPreset() {
    const currentUrl = readerController.getURL() || state.currentUrl;
    if (!readerController.isAttached() || !currentUrl.includes("novelpia.com") || !isReadingUrl(currentUrl)) {
        return;
    }
    try {
        const preset = await readerController.executeJavaScript(`
      (() => {
        const selectors = [
          "#novel_content p",
          "#novelContent p",
          ".novel_view_area p",
          ".novel_view p",
          ".viewer_contents p",
          ".viewer_body p",
          ".episode-content p",
          ".read_area p",
          "article p",
          "main p"
        ];

        const target = document.querySelector(selectors.join(",")) || document.querySelector("p");
        if (!(target instanceof HTMLElement)) {
          return null;
        }

        const computed = window.getComputedStyle(target);
        const fontSize = Number.parseFloat(computed.fontSize || "");
        const lineHeightPx = Number.parseFloat(computed.lineHeight || "");
        const normalizedLineHeight = Number.isFinite(lineHeightPx) && Number.isFinite(fontSize) && fontSize > 0
          ? Number((lineHeightPx / fontSize).toFixed(3))
          : 1.9;

        return {
          fontSize: Number.isFinite(fontSize) ? Number(fontSize.toFixed(2)) : 18,
          lineHeight: normalizedLineHeight,
          letterSpacing: computed.letterSpacing && computed.letterSpacing !== "normal" ? computed.letterSpacing : "0.01em",
          fontFamily: computed.fontFamily || ""
        };
      })();
    `, false);
        if (!preset) {
            return;
        }
        state.novelpiaTypography = preset;
        persistJson(STORAGE_KEYS.novelpiaTypography, preset);
        if (shouldAdoptNovelpiaTypographyDefaults()) {
            state.settings.fontSize = Number(preset.fontSize.toFixed(0));
            state.settings.lineHeight = Number(preset.lineHeight.toFixed(2));
            state.settings.letterSpacing = parseLetterSpacingValue(preset.letterSpacing, preset.fontSize);
            state.settings.fontFamilyPreset = "site";
            state.settings.initializedFromNovelpia = true;
            state.settings = normalizeRendererSettings(state.settings);
            persistJson(STORAGE_KEYS.settings, state.settings);
            applySettings();
            await applyAmbientPageTheme();
            await applySiteDomAdapter();
        }
    }
    catch (error) {
        console.error(error);
    }
}
function scheduleReaderSurfaceRefreshes(loadToken, syncState) {
    clearPendingReaderRefreshTimers();
    const currentUrl = readerController.getURL() || state.currentUrl;
    if (!shouldScheduleAdapterRefreshes(currentUrl)) {
        return;
    }
    POST_LOAD_REFRESH_DELAYS.forEach((delay) => {
        const timerId = window.setTimeout(async () => {
            pendingReaderRefreshTimers.delete(timerId);
            if (loadToken !== activeReaderLoadToken || !readerController.isAttached()) {
                return;
            }
            // Site adapters install their own MutationObservers on the first pass.
            // Re-running a full DOM walk for every title/navigation event delays the
            // first visible paint without adding any new behavior.
            const revealed = await revealReaderSurface(loadToken, syncState);
            if (revealed && syncState) {
                setStatus("Ready");
            }
        }, delay);
        pendingReaderRefreshTimers.add(timerId);
    });
}
async function setReaderReadyState(isReady) {
    if (!readerController.isAttached()) {
        return;
    }
    const revision = ++readerReadyRevision;
    try {
        await readerController.executeJavaScript(`
      (() => {
        if (!document.documentElement) {
          return false;
        }

        const nextRevision = ${revision};
        const currentRevision = Number(document.documentElement.getAttribute("${READER_READY_REVISION_ATTR}") || "0");
        if (Number.isFinite(currentRevision) && currentRevision > nextRevision) {
          return false;
        }

        document.documentElement.setAttribute("${READER_READY_REVISION_ATTR}", String(nextRevision));
        document.documentElement.setAttribute("data-sticky-reader-ready", ${isReady ? '"1"' : '"0"'});
        return true;
      })();
    `, false);
    }
    catch {
        // Ignore readiness toggles during navigation churn.
    }
}
async function revealReaderSurface(loadToken, syncState, options = {}) {
    const prepared = await prepareReaderSurface(loadToken, options);
    if (!prepared) {
        return false;
    }
    if (syncState) {
        syncNavigationState();
        finalizedReaderLoadToken = loadToken;
    }
    if (loadToken !== activeReaderLoadToken) {
        return false;
    }
    await setReaderReadyState(true);
    if (loadToken !== activeReaderLoadToken) {
        return false;
    }
    readerController.setVisible(true);
    revealedReaderLoadToken = loadToken;
    setLoading(false);
    return true;
}
async function prepareReaderSurface(loadToken, options = {}) {
    const shouldPrepare = preparedReaderLoadToken !== loadToken || options.forceAmbient || options.forceAdapter || options.forceScrollbars;
    if (!shouldPrepare) {
        return loadToken === activeReaderLoadToken;
    }
    const currentUrl = readerController.getURL() || state.currentUrl;
    const applySiteAdapter = shouldApplySiteAdapter(currentUrl);
    const blockOnSiteAdapter = shouldBlockOnSiteAdapter(currentUrl) || Boolean(options.forceAdapter);
    const preparationTasks = [];
    if (preparedReaderLoadToken !== loadToken || options.forceAmbient) {
        preparationTasks.push(applyAmbientPageTheme());
    }
    if (blockOnSiteAdapter
        && (preparedReaderLoadToken !== loadToken || options.forceAdapter)
        && (applySiteAdapter || options.forceAdapter)) {
        preparationTasks.push(applySiteDomAdapter());
    }
    if (preparedReaderLoadToken !== loadToken || options.forceScrollbars) {
        preparationTasks.push(hideReaderScrollbars());
    }
    if (preparationTasks.length > 0) {
        await Promise.all(preparationTasks);
    }
    if (loadToken !== activeReaderLoadToken) {
        return false;
    }
    preparedReaderLoadToken = loadToken;
    return true;
}
async function applySiteDomAdapterNow() {
    if (!readerController.isAttached()) {
        return;
    }
    const currentUrl = readerController.getURL() || state.currentUrl;
    const script = buildSiteDomAdapterScript(currentUrl, getGlobalReaderTypography(), state.simplifyEnabled);
    if (!script) {
        return;
    }
    try {
        await readerController.executeJavaScript(script, true);
    }
    catch (error) {
        console.error(error);
    }
}
function applySiteDomAdapter() {
    const nextJob = siteAdapterJob
        .catch(() => undefined)
        .then(() => applySiteDomAdapterNow());
    siteAdapterJob = nextJob;
    return nextJob;
}
function attachReaderEvents() {
    if (!readerController.isAttached()) {
        return;
    }
    readerController.addEventListener("dom-ready", async () => {
        const loadToken = activeReaderLoadToken;
        const currentUrl = readerController.getURL() || state.currentUrl;
        const blockOnSiteAdapter = shouldBlockOnSiteAdapter(currentUrl);
        const prepared = await prepareReaderSurface(loadToken, {
            forceAdapter: blockOnSiteAdapter
        });
        if (!prepared) {
            return;
        }
        setStatus("Preparing reading surface");
        window.setTimeout(async () => {
            if (loadToken !== activeReaderLoadToken) {
                return;
            }
            if (revealedReaderLoadToken !== loadToken) {
                const revealed = await revealReaderSurface(loadToken, false);
                if (!revealed) {
                    return;
                }
                setStatus("Preparing reading surface");
            }
            settleReaderReloadWaiters(loadToken, true);
            if (shouldApplySiteAdapter(currentUrl) && !blockOnSiteAdapter) {
                window.setTimeout(() => {
                    if (loadToken === activeReaderLoadToken) {
                        void applySiteDomAdapter();
                    }
                }, 80);
            }
        }, EARLY_REVEAL_DELAY);
    });
    readerController.addEventListener("did-start-loading", (event) => {
        activeReaderLoadToken += 1;
        preparedReaderLoadToken = -1;
        finalizedReaderLoadToken = -1;
        revealedReaderLoadToken = -1;
        ambientThemeSignature = "";
        readerScrollbarCssKey = "";
        clearPendingReaderRefreshTimers();
        clearReaderFailOpenTimer();
        const targetUrl = event?.url || readerController.getURL() || state.currentUrl;
        if (shouldUseBlockingLoadingForNavigation(targetUrl)) {
            void setReaderReadyState(false);
            scheduleReaderLoadingIndicator(activeReaderLoadToken, targetUrl);
            return;
        }
        scheduleReaderFailOpen(activeReaderLoadToken);
        window.clearTimeout(loadingFallbackTimer);
        setLoading(false);
        readerController.setVisible(true);
    });
    readerController.addEventListener("did-stop-loading", async () => {
        const loadToken = activeReaderLoadToken;
        window.clearTimeout(loadingFallbackTimer);
        const revealed = await revealReaderSurface(loadToken, true);
        if (revealed) {
            clearReaderFailOpenTimer();
            settleReaderReloadWaiters(loadToken, true);
            setStatus("Ready");
            scheduleReaderSurfaceRefreshes(loadToken, true);
            window.setTimeout(() => {
                if (loadToken !== activeReaderLoadToken) {
                    return;
                }
                void captureNovelpiaTypographyPreset();
            }, 0);
        }
    });
    readerController.addEventListener("did-navigate", () => {
        syncNavigationState();
        scheduleReaderSurfaceRefreshes(activeReaderLoadToken, false);
    });
    readerController.addEventListener("did-navigate-in-page", () => {
        syncNavigationState();
        scheduleReaderSurfaceRefreshes(activeReaderLoadToken, false);
    });
    readerController.addEventListener("page-title-updated", (event) => {
        if (elements.pageTitle) {
            elements.pageTitle.textContent = event.title || simplifyHost(state.currentUrl);
        }
        syncNavigationState();
        scheduleReaderSurfaceRefreshes(activeReaderLoadToken, false);
    });
    readerController.addEventListener("did-fail-load", () => {
        const loadToken = activeReaderLoadToken;
        clearPendingReaderRefreshTimers();
        window.clearTimeout(loadingFallbackTimer);
        clearReaderFailOpenTimer();
        void setReaderReadyState(true);
        readerController.setVisible(true);
        setLoading(false);
        settleReaderReloadWaiters(loadToken, false);
        setStatus("Could not load the requested page");
    });
}
function queueInitialNavigation() {
    if (!readerController.isAttached()) {
        return;
    }
    setLoading(true);
    readerController.setVisible(false);
    window.requestAnimationFrame(() => {
        if (state.currentUrl) {
            readerController.setSource(state.currentUrl);
        }
    });
}
async function applySimplifyMode(guard) {
    if (!canCommitMemoModeTransition(guard)) {
        return false;
    }
    if (!readerController.isAttached()) {
        return true;
    }
    state.simplifyEnabled = true;
    persistScalar(STORAGE_KEYS.simplifyEnabled, "true");
    updateSimplifyButton();
    try {
        await applyAmbientPageTheme();
        if (!canCommitMemoModeTransition(guard)) {
            return false;
        }
        await applySiteDomAdapter();
        if (!canCommitMemoModeTransition(guard)) {
            return false;
        }
        await hideReaderScrollbars();
        if (!canCommitMemoModeTransition(guard)) {
            return false;
        }
        setStatus("Memo mode enabled");
        return true;
    }
    catch (error) {
        console.error(error);
        const canReflectFailure = canCommitMemoModeTransition(guard);
        guard?.expire();
        if (!canReflectFailure) {
            return false;
        }
        state.simplifyEnabled = false;
        persistScalar(STORAGE_KEYS.simplifyEnabled, "false");
        updateSimplifyButton();
        setStatus("Could not enable memo mode");
        return false;
    }
}
function applyAmbientPageTheme() {
    const nextJob = ambientThemeJob
        .catch(() => undefined)
        .then(() => applyAmbientPageThemeNow());
    ambientThemeJob = nextJob;
    return nextJob;
}
async function applyAmbientPageThemeNow() {
    if (!readerController.isAttached()) {
        return;
    }
    try {
        const currentUrl = readerController.getURL() || state.currentUrl;
        const globalTypography = getGlobalReaderTypography();
        const typographySignature = getTypographySignature(globalTypography);
        const readingPage = isReadingUrl(currentUrl);
        const themeModeKey = readingPage ? "reader" : (state.simplifyEnabled ? "memo" : "web");
        if (isMunpiaUrl(currentUrl)) {
            const nextSignature = `munpia-surface|${currentUrl}|${themeModeKey}|${typographySignature}`;
            if (state.ambientThemeKey && ambientThemeSignature === nextSignature) {
                return;
            }
            if (state.ambientThemeKey) {
                try {
                    await readerController.removeInsertedCSS(state.ambientThemeKey);
                }
                catch (error) {
                    console.error(error);
                }
                state.ambientThemeKey = "";
            }
            state.ambientThemeKey = (await readerController.insertCSS(`
        ${buildMemoPaperBackgroundCss()}
        ${buildMunpiaSurfaceCss(globalTypography, isReadingUrl(currentUrl), state.simplifyEnabled)}
        ${buildPopupCloseVisibilityCss()}
        ${buildModalSafetyCss(currentUrl)}
      `)) ?? "";
            ambientThemeSignature = nextSignature;
            return;
        }
        const authPage = isAuthPage(currentUrl);
        const minimalThemePage = shouldUseMinimalAmbientTheme(currentUrl);
        const catalogThemePage = shouldUseCatalogAmbientTheme(currentUrl);
        const catalogShellCss = buildCatalogShellCss(currentUrl);
        const readerChromeSuppressionCss = buildReaderChromeSuppressionCss(currentUrl);
        const readerComfortCss = buildReaderComfortCss(currentUrl, globalTypography);
        const modalSafetyCss = buildModalSafetyCss(currentUrl);
        const nextSignature = [
            currentUrl,
            themeModeKey,
            authPage ? "auth" : "reader",
            minimalThemePage ? "minimal" : "full",
            catalogThemePage ? "catalog" : "direct",
            readingPage ? "reading" : "browsing",
            typographySignature
        ].join("|");
        if (state.ambientThemeKey && ambientThemeSignature === nextSignature) {
            return;
        }
        if (state.ambientThemeKey) {
            try {
                await readerController.removeInsertedCSS(state.ambientThemeKey);
            }
            catch (error) {
                console.error(error);
            }
            state.ambientThemeKey = "";
        }
        ambientThemeSignature = "";
        if (readingPage && !authPage) {
            state.ambientThemeKey = (await readerController.insertCSS(`
        ${buildMemoPaperBackgroundCss()}
        ${readerChromeSuppressionCss}
        ${readerComfortCss}
        ${buildPopupCloseVisibilityCss()}
        ${modalSafetyCss}
      `)) ?? "";
            ambientThemeSignature = nextSignature;
            return;
        }
        if (!state.simplifyEnabled) {
            state.ambientThemeKey = (await readerController.insertCSS(`
        ${buildMemoPaperBackgroundCss()}
        ${readingPage ? readerChromeSuppressionCss : ""}
        ${readerComfortCss}
        ${buildPopupCloseVisibilityCss()}
        ${modalSafetyCss}
      `)) ?? "";
            ambientThemeSignature = nextSignature;
            return;
        }
        if (catalogThemePage && !authPage) {
            state.ambientThemeKey = (await readerController.insertCSS(`
        html, body {
          background: var(--sticky-paper, #f6efb6) !important;
          color: var(--sticky-ink, #231f15) !important;
          scrollbar-width: none !important;
        }

        * {
          scrollbar-width: none !important;
        }

        *::-webkit-scrollbar {
          width: 0 !important;
          height: 0 !important;
          display: none !important;
        }

        ${catalogShellCss}
        ${buildPopupCloseVisibilityCss()}
        ${modalSafetyCss}
      `)) ?? "";
            ambientThemeSignature = nextSignature;
            return;
        }
        if (minimalThemePage && !authPage) {
            state.ambientThemeKey = (await readerController.insertCSS(`
        html, body {
          background: var(--sticky-paper, #f6efb6) !important;
          color: var(--sticky-ink, #231f15) !important;
          scrollbar-width: none !important;
        }

        body,
        [style*='background-image'] {
          background-image: none !important;
        }

        main,
        section,
        article,
        div,
        ul,
        ol,
        li,
        dl,
        dt,
        dd,
        header,
        footer,
        nav,
        aside,
        #wrap,
        #container,
        #content,
        .wrap,
        .container,
        .content,
        [class*='wrap'],
        [id*='wrap'],
        [class*='container'],
        [id*='container'],
        [class*='content'],
        [id*='content'] {
          background-color: var(--sticky-paper, #f6efb6) !important;
          color: var(--sticky-ink, #231f15) !important;
        }

        img,
        picture,
        video,
        figure,
        source {
          display: none !important;
          visibility: hidden !important;
        }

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
          background-image: none !important;
          background-color: transparent !important;
        }

        * {
          scrollbar-width: none !important;
        }

        *::-webkit-scrollbar {
          width: 0 !important;
          height: 0 !important;
          display: none !important;
        }

        ${readerChromeSuppressionCss}
        ${readerComfortCss}
        ${buildPopupCloseVisibilityCss()}
        ${modalSafetyCss}
      `)) ?? "";
            ambientThemeSignature = nextSignature;
            return;
        }
        state.ambientThemeKey = (await readerController.insertCSS(authPage ? `
      html, body {
        background: var(--sticky-paper, #f6efb6) !important;
        color: var(--sticky-ink, #231f15) !important;
        scrollbar-width: none !important;
      }

      body {
        background-image: none !important;
      }

      * {
        scrollbar-width: none !important;
      }

      *::-webkit-scrollbar {
        width: 0 !important;
        height: 0 !important;
        display: none !important;
      }

      ${buildPopupCloseVisibilityCss()}
      ${modalSafetyCss}
    ` : `
      html, body {
        background: var(--sticky-paper, #f6efb6) !important;
        color: var(--sticky-ink, #231f15) !important;
        scrollbar-width: none !important;
      }

      body {
        background-image: none !important;
      }

      img,
      picture,
      video,
      svg,
      canvas,
      figure,
      source {
        display: none !important;
        visibility: hidden !important;
      }

      img[src*='kakao' i],
      svg[class*='kakao' i],
      svg[id*='kakao' i],
      [class*='kakao' i] img,
      [class*='kakao' i] svg,
      [class*='kakao'] img,
      [class*='kakao'] svg,
      [id*='kakao'] img,
      [id*='kakao'] svg,
      button[aria-label*='kakao' i] img,
      button[aria-label*='kakao' i] svg,
      a[aria-label*='kakao' i] img,
      a[aria-label*='kakao' i] svg,
      img[alt*='kakao' i],
      img[src*='kakaotalk' i] {
        display: inline-block !important;
        visibility: visible !important;
        opacity: 1 !important;
      }

      * {
        scrollbar-width: none !important;
        box-shadow: none !important;
      }

      *::-webkit-scrollbar {
        width: 0 !important;
        height: 0 !important;
        display: none !important;
      }

      header,
      footer,
      nav,
      aside,
      [class*='banner'],
      [id*='banner'],
      [class*='advert'],
      [id*='advert'] {
        background: transparent !important;
      }

      body,
      main,
      article,
      section,
      div,
      p,
      span,
      li,
      td,
      th,
      h1,
      h2,
      h3,
      h4,
      h5,
      h6,
      a,
      strong,
      em {
        color: var(--sticky-ink, #231f15) !important;
        border-color: rgba(var(--sticky-line-rgb, 120, 109, 36), 0.24) !important;
      }

      body,
      main,
      article,
      section,
      div,
      ul,
      ol,
      table,
      tr,
      td,
      th {
        background-color: var(--sticky-paper, #f6efb6) !important;
        background-image: none !important;
      }

      ${buildPopupCloseVisibilityCss()}
      ${modalSafetyCss}
    `)) ?? "";
        ambientThemeSignature = nextSignature;
    }
    catch (error) {
        console.error(error);
    }
}
async function hideReaderScrollbars() {
    if (!readerController.isAttached()) {
        return;
    }
    if (readerScrollbarCssKey) {
        return;
    }
    try {
        readerScrollbarCssKey = (await readerController.insertCSS(`
      html, body {
        scrollbar-width: none !important;
      }

      ::-webkit-scrollbar {
        width: 0 !important;
        height: 0 !important;
        display: none !important;
      }
    `)) ?? readerScrollbarCssKey;
    }
    catch (error) {
        console.error(error);
    }
}
function buildSimplifyScript(typography) {
    const serializedTypography = JSON.stringify(typography);
    return `
    (() => {
      const typography = ${serializedTypography};
      const blockedSelectors = [
        "script", "style", "noscript", "iframe", "canvas", "svg",
        "img", "picture", "video", "audio", "figure", "figcaption",
        "form", "button", "input", "textarea", "select", "nav",
        "header", "footer", "aside", "[aria-hidden='true']",
        "[class*='advert']", "[id*='advert']", "[class*='ads']",
        "[id*='ads']", "[class*='banner']", "[id*='banner']",
        "[class*='comment']", "[id*='comment']", "[class*='reply']",
        "[id*='reply']", "[class*='toolbar']", "[id*='toolbar']"
      ];

      function normalizeText(text) {
        return String(text)
          .replace(/\\r/g, "")
          .replace(/\\u00a0/g, " ")
          .replace(/\\n[ \\t]+/g, "\\n")
          .replace(/[ \\t]+\\n/g, "\\n")
          .replace(/\\n{3,}/g, "\\n\\n")
          .replace(/[ \\t]{2,}/g, " ")
          .trim();
      }

      function splitParagraphs(text) {
        return normalizeText(text)
          .split(/\\n{2,}/)
          .map((paragraph) => paragraph.trim())
          .filter(Boolean);
      }

      function scoreElement(element) {
        const clone = element.cloneNode(true);
        if (!(clone instanceof HTMLElement)) {
          return { score: 0, text: "" };
        }

        blockedSelectors.forEach((selector) => {
          clone.querySelectorAll(selector).forEach((node) => node.remove());
        });

        clone.querySelectorAll("br").forEach((node) => node.replaceWith("\\n"));
        clone.querySelectorAll("p, div, li, section, article, h1, h2, h3, blockquote").forEach((node) => {
          if (node.textContent && node.textContent.trim().length > 0) {
            node.append(document.createTextNode("\\n"));
          }
        });

        const text = normalizeText(clone.innerText || clone.textContent || "");
        const paragraphs = splitParagraphs(text);
        const paragraphCount = paragraphs.filter((line) => line.length > 30).length;
        const links = normalizeText([...element.querySelectorAll("a")].map((node) => node.textContent || "").join(" ")).length;
        const mediaCount = element.querySelectorAll("img, picture, video, audio, canvas, iframe, svg").length;
        const interactiveCount = element.querySelectorAll("button, input, textarea, select").length;
        const score = text.length + paragraphCount * 220 - Math.min(links * 1.4, 900) - mediaCount * 120 - interactiveCount * 90;
        return { score, text };
      }

      const selectors = [
        "#novel_content", "#revContents", ".novel_view_area", ".novel_view",
        ".viewer_contents", ".episode-content", ".ep-content", ".viewer_body",
        ".read_area", ".view_content", ".episode_viewer", "article", "main",
        "[role='main']", "[id*='content']", "[class*='content']",
        "[id*='chapter']", "[class*='chapter']", "[id*='viewer']", "[class*='viewer']"
      ];

      const candidates = [];
      const seen = new Set();
      selectors.forEach((selector) => {
        document.querySelectorAll(selector).forEach((element) => {
          if (element instanceof HTMLElement && !seen.has(element)) {
            seen.add(element);
            candidates.push(element);
          }
        });
      });

      if (candidates.length === 0 && document.body) {
        candidates.push(document.body);
      }

      const best = candidates
        .map((element) => ({ element, ...scoreElement(element) }))
        .filter((item) => item.text.length > 120)
        .sort((left, right) => right.score - left.score)[0];

      if (!best) {
        return false;
      }

      const titleNode = best.element.querySelector("h1, h2, .title, [class*='title']");
      const title = normalizeText((titleNode && titleNode.textContent) || document.title || "Untitled");
      const paragraphs = splitParagraphs(best.text);
      const bodyMarkup = paragraphs
        .map((paragraph) => {
          const safeParagraph = paragraph
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;");
          return "<p>" + safeParagraph + "</p>";
        })
        .join("");

      document.documentElement.innerHTML = \`
        <head>
          <meta charset="utf-8" />
          <title>\${title}</title>
          <style>
            :root {
              color-scheme: light;
              --paper: var(--sticky-paper, #f6efb6);
              --ink: var(--sticky-ink, #302816);
              --ink-soft: var(--sticky-ink-soft, #62543f);
            }
            * { box-sizing: border-box; }
            body {
              margin: 0;
              min-height: 100vh;
              background: var(--paper);
              color: var(--ink);
              font-family: ${JSON.stringify(typography.fontFamily || 'Georgia, "Times New Roman", serif')};
            }
            main {
              width: min(860px, calc(100vw - 48px));
              margin: 28px auto;
              padding: 28px 32px 40px;
              border-radius: 0;
              background: var(--paper);
              box-shadow: none;
            }
            h1 {
              margin: 0;
              font-size: 2rem;
              line-height: 1.15;
              letter-spacing: -0.02em;
            }
            .meta {
              margin-top: 10px;
              color: var(--ink-soft);
              font: 12px/1.5 "Segoe UI Variable", "Malgun Gothic", sans-serif;
              text-transform: uppercase;
              letter-spacing: 0.16em;
            }
            p {
              margin: 0 0 22px;
              font-size: \${typography.fontSize}px;
              line-height: \${typography.lineHeight};
              letter-spacing: \${typography.letterSpacing};
              white-space: pre-wrap;
              word-break: keep-all;
              overflow-wrap: anywhere;
            }
          </style>
        </head>
        <body>
          <main>
            <h1>\${title}</h1>
            <div class="meta">Reader Mode</div>
            \${bodyMarkup}
          </main>
        </body>
      \`;

      return true;
    })();
  `;
}
