"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.STEALTH_READER_BACKDROP_CSS = exports.DEFAULT_STEALTH_SETTINGS = void 0;
exports.normalizeStealthSettings = normalizeStealthSettings;
exports.computeStealthPalette = computeStealthPalette;
exports.createStealthController = createStealthController;
const node_path_1 = __importDefault(require("node:path"));
const electron_1 = require("electron");
const stealth_backdrop_1 = require("./stealth-backdrop");
const PRESENCE_POLL_MS = 90;
const FOLD_REENTRY_DELAY_MS = 180;
const CAMOUFLAGE_SAMPLE_MS = 1600;
// Once the backdrop has held still for a few samples, capture less often until something changes.
const CAMOUFLAGE_IDLE_SAMPLE_MS = 5000;
const CAMOUFLAGE_STABLE_SAMPLES = 4;
const CAMOUFLAGE_MOVE_DEBOUNCE_MS = 260;
const CAMOUFLAGE_MIN_CHANGE = 7;
// Streaming sampler: its own in-memory session, a short wait after the window moves so frames show
// the new place, how long the first ring may take before falling back, and how long the fallback
// lasts before the feed is tried again.
const SAMPLER_PARTITION = "sticky-camo-sampler";
const SAMPLER_SETTLE_MS = 150;
const SAMPLER_FIRST_RING_TIMEOUT_MS = 4000;
const SAMPLER_RETRY_MS = 60000;
const SAMPLER_SYNTHETIC_SOURCE = "synthetic";
// Reader palettes are looked up on a grid of this many DIP per cell.
const BACKDROP_CELL_PX = 8;
// The shell's title bar takes its palette from this top band of the backdrop.
const CHROME_BAND_PX = 36;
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
// Reader-page CSS for camouflage with a rebuilt backdrop. main.ts inserts it as user-origin CSS
// on every page; it only applies once the reader preload sets data-sticky-backdrop on <html>.
// Every surface goes transparent so the shell's backdrop picture shows through the page, all text
// takes the ink of the colour behind it (--sticky-ink is set per block by the preload), and
// pictures fade out because they are the first thing that gives the window away.
// --sticky-surface is set only on overlays and sticky bars, which need an opaque fill so the
// text scrolling under them does not show through.
exports.STEALTH_READER_BACKDROP_CSS = `
html[data-sticky-backdrop],
html[data-sticky-backdrop] body {
  background: transparent !important;
}
html[data-sticky-backdrop] body *,
html[data-sticky-backdrop] body *::before,
html[data-sticky-backdrop] body *::after {
  background-color: var(--sticky-surface, transparent) !important;
  /* Fixed and sticky bars paint the rebuilt backdrop itself, lined up with the window. */
  background-image: var(--sticky-surface-image, none) !important;
  background-position: var(--sticky-backdrop-position, 0 0) !important;
  background-size: var(--sticky-backdrop-size, auto) !important;
  background-repeat: no-repeat !important;
  background-attachment: fixed !important;
  border-color: rgba(var(--sticky-line-rgb, 128, 128, 128), 0.18) !important;
  outline-color: rgba(var(--sticky-line-rgb, 128, 128, 128), 0.3) !important;
  box-shadow: none !important;
  text-shadow: none !important;
  color: var(--sticky-ink) !important;
  -webkit-text-fill-color: currentColor !important;
  caret-color: var(--sticky-ink) !important;
  accent-color: var(--sticky-ink-soft) !important;
}
html[data-sticky-backdrop] body :is(img, picture, video, canvas, iframe, embed, object) {
  opacity: 0.14 !important;
  filter: grayscale(1) !important;
}
html[data-sticky-backdrop] body svg {
  opacity: 0.45 !important;
}
html[data-sticky-backdrop] ::selection {
  background: rgba(var(--sticky-line-rgb, 128, 128, 128), 0.32) !important;
}
html[data-sticky-backdrop] ::-webkit-scrollbar {
  width: 0 !important;
  height: 0 !important;
}
`;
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
// Captures the display at full resolution and reads, for every DIP row and column of the window,
// a few pixels just outside it. Nothing inside the window is read: the capture would only show
// the window itself.
async function captureRing(bounds) {
    const display = electron_1.screen.getDisplayMatching(bounds);
    const displayBounds = display.bounds;
    const scale = display.scaleFactor || 1;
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
    const fullSize = source.thumbnail.getSize();
    const scaleX = fullSize.width / displayBounds.width;
    const scaleY = fullSize.height / displayBounds.height;
    const reach = stealth_backdrop_1.RING_REACH_PX;
    // Only the ring is needed, so crop before copying the bitmap out.
    const cropLeft = Math.max(0, Math.floor((bounds.x - reach - displayBounds.x) * scaleX));
    const cropTop = Math.max(0, Math.floor((bounds.y - reach - displayBounds.y) * scaleY));
    const cropRight = Math.min(fullSize.width, Math.ceil((bounds.x + bounds.width + reach - displayBounds.x) * scaleX));
    const cropBottom = Math.min(fullSize.height, Math.ceil((bounds.y + bounds.height + reach - displayBounds.y) * scaleY));
    if (cropRight - cropLeft < 2 || cropBottom - cropTop < 2) {
        return null;
    }
    const cropped = source.thumbnail.crop({
        x: cropLeft,
        y: cropTop,
        width: cropRight - cropLeft,
        height: cropBottom - cropTop
    });
    const size = cropped.getSize();
    // Electron 43+ converts to sRGB by default, which is the space the CSS colours we paint are in.
    const bitmap = cropped.toBitmap();
    if (size.width < 2 || size.height < 2 || bitmap.length < size.width * size.height * 4) {
        return null;
    }
    const stride = Math.floor(bitmap.length / size.height);
    // (x, y) in screen DIP; null when that pixel is off the display.
    const readPixel = (x, y) => {
        const px = Math.floor((x - displayBounds.x + 0.5) * scaleX) - cropLeft;
        const py = Math.floor((y - displayBounds.y + 0.5) * scaleY) - cropTop;
        if (x < displayBounds.x || y < displayBounds.y
            || x >= displayBounds.x + displayBounds.width || y >= displayBounds.y + displayBounds.height
            || px < 0 || py < 0 || px >= size.width || py >= size.height) {
            return null;
        }
        const offset = (py * stride) + (px * 4);
        // NativeImage bitmaps are BGRA on Windows.
        return { b: bitmap[offset], g: bitmap[offset + 1], r: bitmap[offset + 2] };
    };
    return (0, stealth_backdrop_1.readRing)(bounds, readPixel);
}
function buildCoverScript(state) {
    return `window.__stickyCover && window.__stickyCover(${JSON.stringify({ ...state, durationMs: COVER_FADE_MS })});`;
}
function createStealthController(host) {
    let settings = { ...exports.DEFAULT_STEALTH_SETTINGS };
    let mode = "reader";
    let palette = null;
    let sampledColor = null;
    let backdrop = null;
    let backdropSignature = "";
    let backdropRevision = 0;
    let readerGrid = null;
    let readerSentKey = "";
    let readerTransparent = false;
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
    let samplerView = null;
    let samplerReady = false;
    let samplerBrokenUntil = 0;
    let samplerGeneration = 0;
    let samplerSentKey = "";
    let samplerWatchdog = null;
    let samplerPermissionsSet = false;
    let samplerSynthetic = null;
    const samplerSources = new Map();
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
        return { palette, backdrop, covered, autoFolded };
    }
    function buildReaderBackdrop() {
        if (!readerGrid || !backdrop) {
            return null;
        }
        const bounds = host.getReaderBounds();
        return {
            ...readerGrid,
            image: backdrop.image,
            width: backdrop.width,
            height: backdrop.height,
            originX: Math.round(bounds?.x ?? 0),
            originY: Math.round(bounds?.y ?? 0)
        };
    }
    function sendReaderBackdrop(force) {
        const readerContents = host.getReaderContents();
        const model = buildReaderBackdrop();
        const key = model ? `${model.revision}@${model.originX},${model.originY}` : "none";
        if (!force && key === readerSentKey) {
            return;
        }
        readerSentKey = key;
        if (readerContents && !readerContents.isDestroyed()) {
            readerContents.send("stealth:backdrop", model);
        }
    }
    function syncReaderTransparency() {
        const transparent = Boolean(backdrop);
        if (transparent !== readerTransparent) {
            readerTransparent = transparent;
            host.setReaderTransparent(transparent);
        }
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
        sendReaderBackdrop(true);
        syncReaderTransparency();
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
                        image: "",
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
                // With a rebuilt backdrop the cover paints the whole picture, so the window reads as screen.
                image: backdrop?.image ?? "",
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
    function clearBackdrop() {
        if (!backdrop && !readerGrid) {
            return false;
        }
        backdrop = null;
        backdropSignature = "";
        readerGrid = null;
        return true;
    }
    // Busy backdrops (photos, dense text) have no flat colours to extend: fall back to one colour.
    function applySampledColor(rgb) {
        if (!rgb) {
            return false;
        }
        const hadBackdrop = clearBackdrop();
        if (!hadBackdrop && sampledColor && palette && colorDistance(sampledColor, rgb) < CAMOUFLAGE_MIN_CHANGE) {
            return false;
        }
        sampledColor = rgb;
        palette = computeStealthPalette(rgb);
        broadcastState();
        return true;
    }
    // The cell's most common colour, so a 1px rule crossing it does not decide the ink.
    function dominantInCell(estimate, left, top, cell) {
        const counts = new Map();
        let best = null;
        for (let dy = 1; dy < cell; dy += 2) {
            for (let dx = 1; dx < cell; dx += 2) {
                const color = estimate.colorAt(left + dx, top + dy);
                const key = (color.r << 16) | (color.g << 8) | color.b;
                const entry = counts.get(key) ?? { count: 0, color };
                entry.count += 1;
                counts.set(key, entry);
                if (!best || entry.count > best.count) {
                    best = entry;
                }
            }
        }
        return best ? best.color : estimate.colorAt(left + (cell / 2), top + (cell / 2));
    }
    function buildReaderGrid(estimate, revision) {
        const cell = BACKDROP_CELL_PX;
        const cols = Math.max(1, Math.ceil(estimate.width / cell));
        const rows = Math.max(1, Math.ceil(estimate.height / cell));
        const palettes = [];
        const indexByKey = new Map();
        const cells = new Array(cols * rows);
        for (let row = 0; row < rows; row += 1) {
            for (let col = 0; col < cols; col += 1) {
                const color = dominantInCell(estimate, col * cell, row * cell, cell);
                // Gradients would make a palette per cell; a 6-bit key keeps the list short.
                const key = ((color.r >> 2) << 12) | ((color.g >> 2) << 6) | (color.b >> 2);
                let index = indexByKey.get(key);
                if (index === undefined) {
                    index = palettes.length;
                    palettes.push(computeStealthPalette(color));
                    indexByKey.set(key, index);
                }
                cells[(row * cols) + col] = index;
            }
        }
        return { revision, cell, cols, rows, palettes, cells };
    }
    // The title bar sits on the top band, so the shell's palette follows the most common colour there.
    function pickChromeColor(estimate) {
        const counts = new Map();
        const bandHeight = Math.min(CHROME_BAND_PX, estimate.height);
        for (let y = 2; y < bandHeight; y += 6) {
            for (let x = 2; x < estimate.width; x += 6) {
                const color = estimate.colorAt(x, y);
                const key = (color.r << 16) | (color.g << 8) | color.b;
                const entry = counts.get(key) ?? { count: 0, color };
                entry.count += 1;
                counts.set(key, entry);
            }
        }
        let best = null;
        counts.forEach((entry) => {
            if (!best || entry.count > best.count) {
                best = entry;
            }
        });
        return best?.color ?? estimate.colorAt(0, 0);
    }
    function applyBackdropEstimate(estimate) {
        if (backdrop && palette && estimate.signature === backdropSignature) {
            return false;
        }
        const image = electron_1.nativeImage.createFromBitmap(estimate.toBgra(), {
            width: estimate.width,
            height: estimate.height
        });
        if (image.isEmpty()) {
            return false;
        }
        backdropRevision += 1;
        backdropSignature = estimate.signature;
        backdrop = {
            revision: backdropRevision,
            image: image.toDataURL(),
            width: estimate.width,
            height: estimate.height
        };
        readerGrid = buildReaderGrid(estimate, backdropRevision);
        sampledColor = pickChromeColor(estimate);
        palette = computeStealthPalette(sampledColor);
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
            const capture = await captureRing(window.getContentBounds());
            let changed = false;
            if (capture && settings.camouflage && !debugColorPinned) {
                const estimate = (0, stealth_backdrop_1.estimateBackdrop)(capture.ring);
                changed = estimate
                    ? applyBackdropEstimate(estimate)
                    : applySampledColor(pickDominantColor(capture.samples));
            }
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
            if (samplerUsable()) {
                syncCamouflage();
                return;
            }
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
    // ---------- streaming sampler ----------
    // Debug hooks pin a backdrop; the sampler pauses so the pinned one stays.
    function setDebugPinned(pinned) {
        debugColorPinned = pinned;
        pushSamplerConfig();
    }
    function samplerUsable() {
        return Date.now() >= samplerBrokenUntil;
    }
    function samplerWanted(window) {
        return settings.camouflage && host.enabled && !debugColorPinned && isWindowShowing(window);
    }
    function clearSamplerWatchdog() {
        if (samplerWatchdog) {
            clearTimeout(samplerWatchdog);
            samplerWatchdog = null;
        }
    }
    function ensureSampler(window) {
        if (samplerView && !samplerView.webContents.isDestroyed()) {
            return samplerView;
        }
        const samplerSession = electron_1.session.fromPartition(SAMPLER_PARTITION);
        if (!samplerPermissionsSet) {
            samplerPermissionsSet = true;
            // Only the local sampler page lives in this session: it gets the display feed and nothing else.
            // Electron asks for a desktop feed as "display-capture" and checks it as "media".
            samplerSession.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === "display-capture"));
            samplerSession.setPermissionCheckHandler((_contents, permission) => permission === "display-capture" || permission === "media");
        }
        const view = new electron_1.WebContentsView({
            webPreferences: {
                preload: node_path_1.default.join(host.appRoot, "renderer", "camo-sampler-preload.js"),
                contextIsolation: true,
                nodeIntegration: false,
                // The preload shares the ring reader with the main process (../stealth-backdrop).
                sandbox: false,
                spellcheck: false,
                backgroundThrottling: false,
                session: samplerSession
            }
        });
        samplerView = view;
        samplerReady = false;
        samplerSentKey = "";
        view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
        view.setVisible(false);
        window.contentView.addChildView(view);
        view.webContents.ipc.on("camo-sampler:ring", (_event, payload) => handleSamplerRing(view, payload));
        view.webContents.ipc.on("camo-sampler:status", (_event, payload) => handleSamplerStatus(view, payload));
        view.webContents.on("did-finish-load", () => {
            if (samplerView === view) {
                samplerReady = true;
                pushSamplerConfig();
            }
        });
        view.webContents.on("render-process-gone", (_event, details) => {
            if (samplerView === view) {
                failSampler("render-process-gone", details.reason);
            }
        });
        void view.webContents.loadFile(node_path_1.default.join(host.appRoot, "renderer", "camo-sampler.html")).catch((error) => {
            if (samplerView === view) {
                failSampler("load-failed", error instanceof Error ? error.message : String(error));
            }
        });
        return view;
    }
    function destroySampler() {
        clearSamplerWatchdog();
        const view = samplerView;
        samplerView = null;
        samplerReady = false;
        samplerSentKey = "";
        if (!view) {
            return;
        }
        const window = getLiveWindow();
        try {
            window?.contentView.removeChildView(view);
        }
        catch {
            // The window is already going away.
        }
        if (!view.webContents.isDestroyed()) {
            view.webContents.close();
        }
    }
    function failSampler(reason, detail) {
        host.log("stealth-sampler-fallback", { reason, detail: detail ?? null });
        samplerBrokenUntil = Date.now() + SAMPLER_RETRY_MS;
        destroySampler();
        syncCamouflage();
    }
    async function resolveSourceId(displayId) {
        if (samplerSynthetic) {
            return SAMPLER_SYNTHETIC_SOURCE;
        }
        const cached = samplerSources.get(displayId);
        if (cached) {
            return cached;
        }
        const sources = await electron_1.desktopCapturer.getSources({
            types: ["screen"],
            thumbnailSize: { width: 0, height: 0 },
            fetchWindowIcons: false
        });
        const source = sources.find((candidate) => candidate.display_id === String(displayId))
            ?? (sources.length === 1 ? sources[0] : null);
        if (source) {
            samplerSources.set(displayId, source.id);
        }
        return source?.id ?? null;
    }
    // Tells the sampler where the window is. A new place or display starts a new generation; rings
    // from an older generation are ignored.
    function pushSamplerConfig() {
        const window = getLiveWindow();
        const view = samplerView;
        if (!window || !view || !samplerReady || view.webContents.isDestroyed()) {
            return;
        }
        if (!samplerWanted(window)) {
            if (samplerSentKey !== "paused") {
                samplerSentKey = "paused";
                clearSamplerWatchdog();
                view.webContents.send("camo-sampler:config", null);
            }
            return;
        }
        const displayId = electron_1.screen.getDisplayMatching(window.getContentBounds()).id;
        void resolveSourceId(displayId).then((sourceId) => {
            const liveWindow = getLiveWindow();
            if (samplerView !== view || view.webContents.isDestroyed() || !liveWindow || !samplerWanted(liveWindow)) {
                return;
            }
            const bounds = liveWindow.getContentBounds();
            const display = electron_1.screen.getDisplayMatching(bounds);
            if (display.id !== displayId) {
                pushSamplerConfig();
                return;
            }
            if (!sourceId) {
                failSampler("no-capture-source");
                return;
            }
            // The synthetic picture travels on its own channel so changing it is like the screen changing:
            // no new generation, no settling wait.
            view.webContents.send("camo-sampler:synthetic", samplerSynthetic);
            const key = JSON.stringify([sourceId, bounds, display.bounds, display.scaleFactor]);
            if (key === samplerSentKey) {
                return;
            }
            samplerSentKey = key;
            samplerGeneration += 1;
            view.webContents.send("camo-sampler:config", {
                generation: samplerGeneration,
                sourceId,
                bounds,
                display: display.bounds,
                scaleFactor: display.scaleFactor,
                settleMs: SAMPLER_SETTLE_MS
            });
            clearSamplerWatchdog();
            const generation = samplerGeneration;
            samplerWatchdog = setTimeout(() => {
                samplerWatchdog = null;
                if (samplerView === view && samplerGeneration === generation) {
                    failSampler("no-ring", { timeoutMs: SAMPLER_FIRST_RING_TIMEOUT_MS });
                }
            }, SAMPLER_FIRST_RING_TIMEOUT_MS);
        }).catch((error) => {
            if (samplerView === view) {
                failSampler("source-lookup-failed", error instanceof Error ? error.message : String(error));
            }
        });
    }
    function readSamplerRing(value, width, height) {
        const ring = value;
        if (!ring || typeof ring !== "object" || ring.width !== width || ring.height !== height) {
            return null;
        }
        const isSample = (sample) => sample === null || (Boolean(sample) && typeof sample === "object"
            && ["r", "g", "b"].every((key) => {
                const part = sample[key];
                return Number.isInteger(part) && Number(part) >= 0 && Number(part) <= 255;
            }));
        const edgeOk = (edge, length) => Array.isArray(edge) && edge.length === length && edge.every(isSample);
        return edgeOk(ring.left, height) && edgeOk(ring.right, height) && edgeOk(ring.top, width) && edgeOk(ring.bottom, width)
            && edgeOk(ring.flatLeft, height) && edgeOk(ring.flatRight, height) && edgeOk(ring.flatTop, width) && edgeOk(ring.flatBottom, width)
            ? ring
            : null;
    }
    function handleSamplerRing(view, payload) {
        const window = getLiveWindow();
        const value = payload;
        if (samplerView !== view || !window || !value || value.generation !== samplerGeneration) {
            return;
        }
        clearSamplerWatchdog();
        if (!settings.camouflage || debugColorPinned) {
            return;
        }
        const bounds = window.getContentBounds();
        const ring = readSamplerRing(value.ring, Math.round(bounds.width), Math.round(bounds.height));
        if (!ring) {
            return;
        }
        try {
            const estimate = (0, stealth_backdrop_1.estimateBackdrop)(ring);
            if (estimate) {
                applyBackdropEstimate(estimate);
            }
            else {
                const samples = [...ring.left, ...ring.right, ...ring.top, ...ring.bottom].filter((sample) => Boolean(sample));
                applySampledColor(pickDominantColor(samples));
            }
        }
        catch (error) {
            host.log("stealth-sample-failed", { message: error instanceof Error ? error.message : String(error) });
        }
    }
    function handleSamplerStatus(view, payload) {
        if (samplerView !== view) {
            return;
        }
        const value = payload;
        if (value?.state === "streaming") {
            host.log("stealth-sampler-streaming", { source: value.source ?? null });
            return;
        }
        if (value?.state === "error") {
            failSampler("stream-error", typeof value.message === "string" ? value.message : null);
        }
    }
    // Window moved, resized, shown or hidden.
    function onWindowGeometry() {
        if (samplerView) {
            pushSamplerConfig();
            return;
        }
        scheduleMoveSample();
    }
    function stopPeriodicSampling() {
        if (sampleTimer) {
            clearTimeout(sampleTimer);
            sampleTimer = null;
        }
        if (moveSampleTimer) {
            clearTimeout(moveSampleTimer);
            moveSampleTimer = null;
        }
    }
    function syncCamouflage() {
        const window = getLiveWindow();
        if (settings.camouflage && host.enabled) {
            if (window && samplerUsable()) {
                stopPeriodicSampling();
                ensureSampler(window);
                pushSamplerConfig();
                return;
            }
            destroySampler();
            if (!sampleTimer) {
                stableSamples = 0;
                void sampleOnce();
                scheduleNextSample();
            }
            return;
        }
        destroySampler();
        stopPeriodicSampling();
        if (palette || sampledColor || backdrop) {
            palette = null;
            sampledColor = null;
            clearBackdrop();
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
                // A new size needs a new backdrop picture.
                onWindowGeometry();
            });
            window.on("move", onWindowGeometry);
            // Switching apps usually changes what sits behind the memo. The streaming sampler sees that
            // by itself; the periodic fallback takes a fresh sample.
            window.on("blur", () => {
                if (!samplerView) {
                    scheduleMoveSample();
                }
            });
            window.on("focus", () => {
                if (!samplerView) {
                    scheduleMoveSample();
                }
            });
            window.on("restore", () => {
                if (samplerView) {
                    pushSamplerConfig();
                }
                else {
                    void sampleOnce();
                }
            });
            window.on("show", () => {
                if (samplerView) {
                    pushSamplerConfig();
                }
                else {
                    void sampleOnce();
                }
            });
            window.on("hide", () => pushSamplerConfig());
            window.on("minimize", () => {
                clearHideTimers();
                pushSamplerConfig();
            });
            // Display layout changes can renumber capture sources.
            const forgetSources = () => {
                samplerSources.clear();
                samplerSentKey = "";
                pushSamplerConfig();
            };
            electron_1.screen.on("display-added", forgetSources);
            electron_1.screen.on("display-removed", forgetSources);
            electron_1.screen.on("display-metrics-changed", forgetSources);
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
                destroySampler();
                electron_1.screen.removeListener("display-added", forgetSources);
                electron_1.screen.removeListener("display-removed", forgetSources);
                electron_1.screen.removeListener("display-metrics-changed", forgetSources);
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
        getReaderBackdrop() {
            return buildReaderBackdrop();
        },
        syncReaderBackdrop() {
            sendReaderBackdrop(false);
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
            setDebugPinned(rgb !== null);
            if (!rgb) {
                sampledColor = null;
                palette = null;
                clearBackdrop();
                broadcastState();
                return;
            }
            sampledColor = null;
            applySampledColor(rgb);
        },
        debugBackdrop(spec) {
            // Pins a synthetic two-band backdrop (above/below splitY) so checks do not depend on the screen.
            const window = getLiveWindow();
            if (!host.debugHooks || !window) {
                return;
            }
            const value = spec;
            const isRgb = (candidate) => Boolean(candidate)
                && typeof candidate === "object"
                && ["r", "g", "b"].every((key) => Number.isFinite(candidate[key]));
            const content = window.getContentBounds();
            // A whole synthetic ring (a table, rule lines, faint bands): edges sized to the window.
            const ringSpec = value?.ring;
            if (ringSpec && typeof ringSpec === "object") {
                const edge = (key, length) => {
                    const list = Array.isArray(ringSpec[key]) ? ringSpec[key] : [];
                    return Array.from({ length }, (_unused, index) => (isRgb(list[index]) ? list[index] : null));
                };
                const estimate = (0, stealth_backdrop_1.estimateBackdrop)({
                    width: content.width,
                    height: content.height,
                    left: edge("left", content.height),
                    right: edge("right", content.height),
                    top: edge("top", content.width),
                    bottom: edge("bottom", content.width),
                    flatLeft: edge("flatLeft", content.height),
                    flatRight: edge("flatRight", content.height),
                    flatTop: edge("flatTop", content.width),
                    flatBottom: edge("flatBottom", content.width)
                });
                setDebugPinned(true);
                if (estimate) {
                    applyBackdropEstimate(estimate);
                }
                return;
            }
            if (!value || !isRgb(value.above) || !isRgb(value.below) || !Number.isFinite(value.splitY)) {
                setDebugPinned(false);
                sampledColor = null;
                palette = null;
                clearBackdrop();
                broadcastState();
                return;
            }
            const splitY = Number(value.splitY);
            const above = value.above;
            const below = value.below;
            const rows = Array.from({ length: content.height }, (_unused, row) => (row < splitY ? above : below));
            const ring = {
                width: content.width,
                height: content.height,
                left: rows,
                right: rows,
                top: Array.from({ length: content.width }, () => above),
                bottom: Array.from({ length: content.width }, () => below),
                flatLeft: rows,
                flatRight: rows,
                flatTop: Array.from({ length: content.width }, () => above),
                flatBottom: Array.from({ length: content.width }, () => below)
            };
            const estimate = (0, stealth_backdrop_1.estimateBackdrop)(ring);
            setDebugPinned(true);
            if (estimate) {
                applyBackdropEstimate(estimate);
            }
        },
        debugSampler(spec) {
            if (!host.debugHooks) {
                return;
            }
            const value = spec;
            const isRgb = (candidate) => Boolean(candidate)
                && typeof candidate === "object"
                && ["r", "g", "b"].every((key) => Number.isInteger(candidate[key]));
            samplerSynthetic = value && isRgb(value.above) && isRgb(value.below) && Number.isFinite(value.splitY)
                ? { splitY: Number(value.splitY), above: value.above, below: value.below }
                : null;
            // A debug run may follow a real-screen failure on this machine: give the feed a fresh try.
            samplerBrokenUntil = 0;
            syncCamouflage();
        }
    };
}
