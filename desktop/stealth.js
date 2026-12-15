"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEFAULT_STEALTH_SETTINGS = void 0;
exports.normalizeStealthSettings = normalizeStealthSettings;
exports.computeStealthPalette = computeStealthPalette;
exports.createStealthController = createStealthController;
const node_path_1 = __importDefault(require("node:path"));
const electron_1 = require("electron");
const PRESENCE_POLL_MS = 90;
const FOLD_REENTRY_DELAY_MS = 180;
const CAMOUFLAGE_SAMPLE_MS = 1600;
// Once the backdrop has held still for a few samples, capture less often until something changes.
const CAMOUFLAGE_IDLE_SAMPLE_MS = 5000;
const CAMOUFLAGE_STABLE_SAMPLES = 4;
const CAMOUFLAGE_MOVE_DEBOUNCE_MS = 260;
const CAMOUFLAGE_MIN_CHANGE = 7;
const SAMPLE_THUMB_MAX_WIDTH = 640;
const SAMPLE_GAP_PX = 3;
const SAMPLE_BAND_PX = 9;
const COVER_FADE_MS = 170;
exports.DEFAULT_STEALTH_SETTINGS = {
    camouflage: false,
    autoHide: "off",
    coverOpacity: 1,
    hideDelayMs: 250,
    disguiseSkin: "sheet",
    disguiseTitle: "",
    tickerCharsPerSecond: 14
};
const AUTO_HIDE_VALUES = ["off", "cover", "fold"];
const SKIN_VALUES = ["sheet", "notepad", "code", "mail"];
const MODE_VALUES = ["reader", "disguise", "ticker"];
function clampNumber(value, min, max, fallback) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
        return fallback;
    }
    return Math.min(max, Math.max(min, numeric));
}
function normalizeStealthSettings(value) {
    const raw = (value && typeof value === "object" ? value : {});
    return {
        camouflage: Boolean(raw.camouflage),
        autoHide: AUTO_HIDE_VALUES.includes(raw.autoHide)
            ? raw.autoHide
            : exports.DEFAULT_STEALTH_SETTINGS.autoHide,
        coverOpacity: clampNumber(raw.coverOpacity, 0.3, 1, exports.DEFAULT_STEALTH_SETTINGS.coverOpacity),
        hideDelayMs: Math.round(clampNumber(raw.hideDelayMs, 0, 2000, exports.DEFAULT_STEALTH_SETTINGS.hideDelayMs)),
        disguiseSkin: SKIN_VALUES.includes(raw.disguiseSkin)
            ? raw.disguiseSkin
            : exports.DEFAULT_STEALTH_SETTINGS.disguiseSkin,
        disguiseTitle: typeof raw.disguiseTitle === "string" ? raw.disguiseTitle.slice(0, 80) : "",
        tickerCharsPerSecond: Math.round(clampNumber(raw.tickerCharsPerSecond, 4, 40, exports.DEFAULT_STEALTH_SETTINGS.tickerCharsPerSecond))
    };
}
function toHex(rgb) {
    return "#" + [rgb.r, rgb.g, rgb.b]
        .map((channel) => Math.round(Math.min(255, Math.max(0, channel))).toString(16).padStart(2, "0"))
        .join("");
}
function mix(from, to, amount) {
    return {
        r: Math.round(from.r + ((to.r - from.r) * amount)),
        g: Math.round(from.g + ((to.g - from.g) * amount)),
        b: Math.round(from.b + ((to.b - from.b) * amount))
    };
}
function relativeLuminance(rgb) {
    const linear = [rgb.r, rgb.g, rgb.b].map((channel) => {
        const value = channel / 255;
        return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return (0.2126 * linear[0]) + (0.7152 * linear[1]) + (0.0722 * linear[2]);
}
function computeStealthPalette(rgb) {
    const black = { r: 0, g: 0, b: 0 };
    const white = { r: 255, g: 255, b: 255 };
    const dark = relativeLuminance(rgb) < 0.4;
    const ink = dark ? mix(rgb, white, 0.86) : mix(rgb, black, 0.84);
    const inkSoft = dark ? mix(rgb, white, 0.56) : mix(rgb, black, 0.55);
    const line = mix(rgb, ink, 0.5);
    const chip = dark ? mix(rgb, white, 0.1) : mix(rgb, white, 0.4);
    return {
        paper: toHex(rgb),
        paperStrong: toHex(mix(rgb, ink, 0.07)),
        ink: toHex(ink),
        inkSoft: toHex(inkSoft),
        lineRgb: `${line.r}, ${line.g}, ${line.b}`,
        chipRgb: `${chip.r}, ${chip.g}, ${chip.b}`,
        dark
    };
}
function colorDistance(left, right) {
    return Math.max(Math.abs(left.r - right.r), Math.abs(left.g - right.g), Math.abs(left.b - right.b));
}
function pickDominantColor(samples) {
    if (samples.length < 12) {
        return null;
    }
    const buckets = new Map();
    for (const sample of samples) {
        const key = ((sample.r >> 3) << 10) | ((sample.g >> 3) << 5) | (sample.b >> 3);
        const bucket = buckets.get(key) ?? { count: 0, r: 0, g: 0, b: 0 };
        bucket.count += 1;
        bucket.r += sample.r;
        bucket.g += sample.g;
        bucket.b += sample.b;
        buckets.set(key, bucket);
    }
    let best = null;
    for (const bucket of buckets.values()) {
        if (!best || bucket.count > best.count) {
            best = bucket;
        }
    }
    if (!best) {
        return null;
    }
    return {
        r: Math.round(best.r / best.count),
        g: Math.round(best.g / best.count),
        b: Math.round(best.b / best.count)
    };
}
async function sampleBackdropColor(bounds) {
    const display = electron_1.screen.getDisplayMatching(bounds);
    const displayBounds = display.bounds;
    const scale = Math.min(1, SAMPLE_THUMB_MAX_WIDTH / Math.max(1, displayBounds.width));
    const sources = await electron_1.desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: {
            width: Math.max(1, Math.round(displayBounds.width * scale)),
            height: Math.max(1, Math.round(displayBounds.height * scale))
        },
        fetchWindowIcons: false
    });
    const source = sources.find((candidate) => candidate.display_id === String(display.id))
        ?? (sources.length === 1 ? sources[0] : null);
    if (!source || source.thumbnail.isEmpty()) {
        return null;
    }
    const size = source.thumbnail.getSize();
    // Electron 43+ converts to sRGB by default, which is the space the CSS colours we paint are in.
    const bitmap = source.thumbnail.toBitmap();
    if (size.width < 2 || size.height < 2 || bitmap.length < size.width * size.height * 4) {
        return null;
    }
    const stride = Math.floor(bitmap.length / size.height);
    const scaleX = size.width / displayBounds.width;
    const scaleY = size.height / displayBounds.height;
    const left = Math.floor((bounds.x - displayBounds.x) * scaleX);
    const top = Math.floor((bounds.y - displayBounds.y) * scaleY);
    const right = Math.ceil((bounds.x + bounds.width - displayBounds.x) * scaleX);
    const bottom = Math.ceil((bounds.y + bounds.height - displayBounds.y) * scaleY);
    const samples = [];
    const readPixel = (x, y) => {
        if (x < 0 || y < 0 || x >= size.width || y >= size.height) {
            return;
        }
        const offset = (y * stride) + (x * 4);
        // NativeImage bitmaps are BGRA on Windows.
        samples.push({ b: bitmap[offset], g: bitmap[offset + 1], r: bitmap[offset + 2] });
    };
    for (let band = 0; band < SAMPLE_BAND_PX; band += 1) {
        const outward = SAMPLE_GAP_PX + band;
        for (let x = left; x < right; x += 2) {
            readPixel(x, top - outward);
            readPixel(x, bottom + outward);
        }
        for (let y = top; y < bottom; y += 2) {
            readPixel(left - outward, y);
            readPixel(right + outward, y);
        }
    }
    return pickDominantColor(samples);
}
function buildCoverScript(state) {
    return `window.__stickyCover && window.__stickyCover(${JSON.stringify({ ...state, durationMs: COVER_FADE_MS })});`;
}
function createStealthController(host) {
    let settings = { ...exports.DEFAULT_STEALTH_SETTINGS };
    let mode = "reader";
    let palette = null;
    let sampledColor = null;
    let covered = false;
    let autoFolded = false;
    let inside = true;
    let debugPresence = null;
    let presenceTimer = null;
    let hideTimer = null;
    let revealTimer = null;
    let sampleTimer = null;
    let moveSampleTimer = null;
    let sampling = false;
    let stableSamples = 0;
    let debugColorPinned = false;
    let coverView = null;
    let coverReady = false;
    let disguiseWindowActive = false;
    let attachedWindow = null;
    function getLiveWindow() {
        const window = host.getWindow();
        return window && !window.isDestroyed() ? window : null;
    }
    function isWindowShowing(window) {
        return window.isVisible() && !window.isMinimized();
    }
    function buildState() {
        return { palette, covered, autoFolded };
    }
    function broadcastState() {
        const window = getLiveWindow();
        if (!window) {
            return;
        }
        const paper = palette?.paper ?? host.defaultPaper;
        try {
            window.setBackgroundColor(paper);
        }
        catch {
            // Background colour changes are cosmetic.
        }
        window.webContents.send("stealth:state", buildState());
        const readerContents = host.getReaderContents();
        if (readerContents && !readerContents.isDestroyed()) {
            readerContents.send("stealth:palette", palette);
        }
        const panelView = host.getPanelView();
        if (panelView && !panelView.webContents.isDestroyed()) {
            try {
                panelView.setBackgroundColor(paper);
            }
            catch {
                // The panel may be recreating itself.
            }
            panelView.webContents.send("stealth:palette", palette);
        }
        if (covered) {
            paintCover(true);
        }
    }
    // ---------- cover view ----------
    function ensureCoverView(window) {
        if (coverView && !coverView.webContents.isDestroyed()) {
            return coverView;
        }
        const view = new electron_1.WebContentsView({
            webPreferences: {
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
                spellcheck: false,
                backgroundThrottling: false
            }
        });
        coverView = view;
        coverReady = false;
        view.setBackgroundColor("#00000000");
        view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
        view.setVisible(false);
        window.contentView.addChildView(view);
        view.webContents.on("did-finish-load", () => {
            if (coverView !== view) {
                return;
            }
            coverReady = true;
            if (covered) {
                paintCover(true);
            }
        });
        view.webContents.on("render-process-gone", () => {
            if (coverView === view) {
                coverView = null;
                coverReady = false;
            }
        });
        void view.webContents.loadFile(node_path_1.default.join(host.appRoot, "renderer", "cover.html")).catch((error) => {
            host.log("stealth-cover-load-rejected", { message: error instanceof Error ? error.message : String(error) });
        });
        return view;
    }
    function layoutCover() {
        const window = getLiveWindow();
        if (!window || !coverView || coverView.webContents.isDestroyed()) {
            return;
        }
        const content = window.getContentBounds();
        coverView.setBounds({ x: 0, y: 0, width: content.width, height: content.height });
    }
    function paintCover(visible) {
        const window = getLiveWindow();
        if (!window) {
            return;
        }
        if (!visible) {
            if (coverView && !coverView.webContents.isDestroyed()) {
                coverView.setVisible(false);
                if (coverReady) {
                    void coverView.webContents.executeJavaScript(buildCoverScript({
                        visible: false,
                        color: palette?.paper ?? host.defaultPaper,
                        opacity: 0
                    })).catch(() => undefined);
                }
            }
            return;
        }
        const view = ensureCoverView(window);
        try {
            // Re-adding a child view moves it above the reader and the overlay panel.
            window.contentView.removeChildView(view);
            window.contentView.addChildView(view);
        }
        catch {
            return;
        }
        layoutCover();
        view.setVisible(true);
        if (coverReady) {
            void view.webContents.executeJavaScript(buildCoverScript({
                visible: true,
                color: palette?.paper ?? host.defaultPaper,
                opacity: settings.coverOpacity
            })).catch(() => undefined);
        }
    }
    // ---------- auto hide ----------
    function clearHideTimers() {
        if (hideTimer) {
            clearTimeout(hideTimer);
            hideTimer = null;
        }
        if (revealTimer) {
            clearTimeout(revealTimer);
            revealTimer = null;
        }
    }
    function revealNow() {
        clearHideTimers();
        let changed = false;
        if (covered) {
            covered = false;
            paintCover(false);
            changed = true;
        }
        if (autoFolded) {
            autoFolded = false;
            if (host.isCollapsed()) {
                host.toggleCollapsed();
            }
            changed = true;
        }
        if (changed) {
            broadcastState();
        }
    }
    function hideNow() {
        const window = getLiveWindow();
        if (!window || !isWindowShowing(window) || mode !== "reader") {
            return;
        }
        if (settings.autoHide === "cover" && !covered) {
            covered = true;
            paintCover(true);
            broadcastState();
            return;
        }
        if (settings.autoHide === "fold" && !autoFolded && !host.isCollapsed()) {
            autoFolded = true;
            host.toggleCollapsed();
            broadcastState();
        }
    }
    function readCursorInside(window) {
        if (debugPresence !== null) {
            return debugPresence;
        }
        const point = electron_1.screen.getCursorScreenPoint();
        const bounds = window.getBounds();
        return point.x >= bounds.x - 1
            && point.x <= bounds.x + bounds.width
            && point.y >= bounds.y - 1
            && point.y <= bounds.y + bounds.height;
    }
    function handlePresence(nextInside) {
        if (nextInside === inside) {
            return;
        }
        inside = nextInside;
        if (inside) {
            if (hideTimer) {
                clearTimeout(hideTimer);
                hideTimer = null;
            }
            if (autoFolded && !covered) {
                // A folded strip is easy to brush past, so it waits a moment before unfolding.
                if (!revealTimer) {
                    revealTimer = setTimeout(() => {
                        revealTimer = null;
                        if (inside) {
                            revealNow();
                        }
                    }, FOLD_REENTRY_DELAY_MS);
                }
                return;
            }
            revealNow();
            return;
        }
        if (revealTimer) {
            clearTimeout(revealTimer);
            revealTimer = null;
        }
        if (!hideTimer) {
            hideTimer = setTimeout(() => {
                hideTimer = null;
                if (!inside) {
                    hideNow();
                }
            }, settings.hideDelayMs);
        }
    }
    function pollPresence() {
        const window = getLiveWindow();
        if (!window) {
            return;
        }
        if (!isWindowShowing(window)) {
            return;
        }
        handlePresence(readCursorInside(window));
    }
    function shouldWatchPresence() {
        return host.enabled && settings.autoHide !== "off" && mode === "reader";
    }
    function syncPresenceWatcher() {
        if (shouldWatchPresence()) {
            if (!presenceTimer) {
                const window = getLiveWindow();
                inside = window ? readCursorInside(window) : true;
                presenceTimer = setInterval(pollPresence, PRESENCE_POLL_MS);
                if (!inside) {
                    inside = true;
                    handlePresence(false);
                }
            }
            return;
        }
        if (presenceTimer) {
            clearInterval(presenceTimer);
            presenceTimer = null;
        }
        inside = true;
        revealNow();
    }
    // ---------- camouflage ----------
    function applySampledColor(rgb) {
        if (!rgb) {
            return false;
        }
        if (sampledColor && palette && colorDistance(sampledColor, rgb) < CAMOUFLAGE_MIN_CHANGE) {
            return false;
        }
        sampledColor = rgb;
        palette = computeStealthPalette(rgb);
        broadcastState();
        return true;
    }
    async function sampleOnce() {
        const window = getLiveWindow();
        if (!window || sampling || debugColorPinned || !settings.camouflage || !isWindowShowing(window)) {
            return;
        }
        sampling = true;
        try {
            const changed = applySampledColor(await sampleBackdropColor(window.getBounds()));
            stableSamples = changed ? 0 : stableSamples + 1;
        }
        catch (error) {
            host.log("stealth-sample-failed", { message: error instanceof Error ? error.message : String(error) });
        }
        finally {
            sampling = false;
        }
    }
    function scheduleNextSample() {
        if (sampleTimer) {
            clearTimeout(sampleTimer);
            sampleTimer = null;
        }
        if (!settings.camouflage || !host.enabled) {
            return;
        }
        const delay = stableSamples >= CAMOUFLAGE_STABLE_SAMPLES ? CAMOUFLAGE_IDLE_SAMPLE_MS : CAMOUFLAGE_SAMPLE_MS;
        sampleTimer = setTimeout(() => {
            sampleTimer = null;
            void sampleOnce().finally(scheduleNextSample);
        }, delay);
    }
    function scheduleMoveSample() {
        if (!settings.camouflage || !host.enabled) {
            return;
        }
        stableSamples = 0;
        if (moveSampleTimer) {
            clearTimeout(moveSampleTimer);
        }
        moveSampleTimer = setTimeout(() => {
            moveSampleTimer = null;
            void sampleOnce();
        }, CAMOUFLAGE_MOVE_DEBOUNCE_MS);
    }
    function syncCamouflage() {
        if (settings.camouflage && host.enabled) {
            if (!sampleTimer) {
                stableSamples = 0;
                void sampleOnce();
                scheduleNextSample();
            }
            return;
        }
        if (sampleTimer) {
            clearTimeout(sampleTimer);
            sampleTimer = null;
        }
        if (moveSampleTimer) {
            clearTimeout(moveSampleTimer);
            moveSampleTimer = null;
        }
        if (palette || sampledColor) {
            palette = null;
            sampledColor = null;
            broadcastState();
        }
    }
    // ---------- disguise window ----------
    function applyDisguiseWindow(payload) {
        const window = getLiveWindow();
        if (!window) {
            return;
        }
        if (payload.active) {
            disguiseWindowActive = true;
            window.setTitle(payload.title || host.defaultTitle);
            if (payload.iconDataUrl.startsWith("data:image/png;base64,")) {
                const icon = electron_1.nativeImage.createFromDataURL(payload.iconDataUrl);
                if (!icon.isEmpty()) {
                    window.setIcon(icon);
                }
            }
            return;
        }
        if (!disguiseWindowActive) {
            return;
        }
        disguiseWindowActive = false;
        window.setTitle(host.defaultTitle);
        window.setIcon(host.defaultIconPath);
    }
    function isDisguiseWindowPayload(value) {
        if (!value || typeof value !== "object") {
            return false;
        }
        const payload = value;
        return typeof payload.active === "boolean"
            && typeof payload.title === "string"
            && typeof payload.iconDataUrl === "string"
            && payload.title.length <= 120
            && payload.iconDataUrl.length <= 200000;
    }
    return {
        attach(window) {
            if (attachedWindow === window) {
                return;
            }
            attachedWindow = window;
            coverView = null;
            coverReady = false;
            window.on("resize", () => {
                layoutCover();
            });
            window.on("move", scheduleMoveSample);
            // Switching apps usually changes what sits behind the memo.
            window.on("blur", scheduleMoveSample);
            window.on("focus", scheduleMoveSample);
            window.on("restore", () => void sampleOnce());
            window.on("show", () => void sampleOnce());
            window.on("minimize", () => {
                clearHideTimers();
            });
            window.on("closed", () => {
                if (presenceTimer) {
                    clearInterval(presenceTimer);
                    presenceTimer = null;
                }
                if (sampleTimer) {
                    clearTimeout(sampleTimer);
                    sampleTimer = null;
                }
                if (moveSampleTimer) {
                    clearTimeout(moveSampleTimer);
                    moveSampleTimer = null;
                }
                clearHideTimers();
                coverView = null;
                coverReady = false;
                attachedWindow = null;
            });
        },
        configure(value) {
            const previous = settings;
            settings = normalizeStealthSettings(value);
            if (previous.autoHide !== settings.autoHide) {
                revealNow();
                if (presenceTimer) {
                    clearInterval(presenceTimer);
                    presenceTimer = null;
                }
            }
            syncPresenceWatcher();
            syncCamouflage();
            if (covered && previous.coverOpacity !== settings.coverOpacity) {
                paintCover(true);
            }
        },
        setMode(value) {
            if (!MODE_VALUES.includes(value)) {
                return;
            }
            mode = value;
            if (mode !== "reader") {
                revealNow();
            }
            syncPresenceWatcher();
        },
        setDisguiseWindow(value) {
            if (isDisguiseWindowPayload(value)) {
                applyDisguiseWindow(value);
            }
        },
        getState() {
            return buildState();
        },
        getPalette() {
            return palette;
        },
        debugSetPresence(nextInside) {
            if (!host.debugHooks) {
                return;
            }
            debugPresence = nextInside;
            if (nextInside !== null) {
                handlePresence(nextInside);
            }
        },
        debugSampleColor(rgb) {
            if (!host.debugHooks) {
                return;
            }
            debugColorPinned = rgb !== null;
            if (!rgb) {
                sampledColor = null;
                palette = null;
                broadcastState();
                return;
            }
            sampledColor = null;
            applySampledColor(rgb);
        }
    };
}
