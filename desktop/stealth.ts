import path from "node:path";
import {
  desktopCapturer,
  nativeImage,
  screen,
  WebContentsView,
  type BrowserWindow,
  type Rectangle,
  type WebContents
} from "electron";
import type {
  StealthAutoHide,
  StealthDisguiseSkin,
  StealthDisguiseWindowPayload,
  StealthMode,
  StealthPalette,
  StealthSettings,
  StealthStatePayload
} from "./types/sticky-desktop";

// Main-process half of the stealth features:
// - camouflage: samples the screen just outside the window and turns it into a reading palette
// - auto hide: watches the cursor and covers (or folds) the window when it leaves
// - disguise window: swaps the taskbar title and icon while the disguise screen is shown

type Rgb = { r: number; g: number; b: number };

export interface StealthHost {
  appRoot: string;
  defaultTitle: string;
  defaultIconPath: string;
  defaultPaper: string;
  enabled: boolean;
  debugHooks: boolean;
  getWindow(): BrowserWindow | null;
  getReaderContents(): WebContents | null;
  getPanelView(): WebContentsView | null;
  isCollapsed(): boolean;
  toggleCollapsed(): void;
  log(event: string, payload: unknown): void;
}

export interface StealthController {
  attach(window: BrowserWindow): void;
  configure(value: unknown): void;
  setMode(value: unknown): void;
  setDisguiseWindow(value: unknown): void;
  getState(): StealthStatePayload;
  getPalette(): StealthPalette | null;
  debugSetPresence(inside: boolean | null): void;
  debugSampleColor(rgb: Rgb | null): void;
}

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

export const DEFAULT_STEALTH_SETTINGS: StealthSettings = {
  camouflage: false,
  autoHide: "off",
  coverOpacity: 1,
  hideDelayMs: 250,
  disguiseSkin: "sheet",
  disguiseTitle: "",
  tickerCharsPerSecond: 14
};

const AUTO_HIDE_VALUES: StealthAutoHide[] = ["off", "cover", "fold"];
const SKIN_VALUES: StealthDisguiseSkin[] = ["sheet", "notepad", "code", "mail"];
const MODE_VALUES: StealthMode[] = ["reader", "disguise", "ticker"];

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return fallback;
  }

  return Math.min(max, Math.max(min, numeric));
}

export function normalizeStealthSettings(value: unknown): StealthSettings {
  const raw = (value && typeof value === "object" ? value : {}) as Partial<StealthSettings>;
  return {
    camouflage: Boolean(raw.camouflage),
    autoHide: AUTO_HIDE_VALUES.includes(raw.autoHide as StealthAutoHide)
      ? raw.autoHide as StealthAutoHide
      : DEFAULT_STEALTH_SETTINGS.autoHide,
    coverOpacity: clampNumber(raw.coverOpacity, 0.3, 1, DEFAULT_STEALTH_SETTINGS.coverOpacity),
    hideDelayMs: Math.round(clampNumber(raw.hideDelayMs, 0, 2000, DEFAULT_STEALTH_SETTINGS.hideDelayMs)),
    disguiseSkin: SKIN_VALUES.includes(raw.disguiseSkin as StealthDisguiseSkin)
      ? raw.disguiseSkin as StealthDisguiseSkin
      : DEFAULT_STEALTH_SETTINGS.disguiseSkin,
    disguiseTitle: typeof raw.disguiseTitle === "string" ? raw.disguiseTitle.slice(0, 80) : "",
    tickerCharsPerSecond: Math.round(clampNumber(raw.tickerCharsPerSecond, 4, 40, DEFAULT_STEALTH_SETTINGS.tickerCharsPerSecond))
  };
}

function toHex(rgb: Rgb): string {
  return "#" + [rgb.r, rgb.g, rgb.b]
    .map((channel) => Math.round(Math.min(255, Math.max(0, channel))).toString(16).padStart(2, "0"))
    .join("");
}

function mix(from: Rgb, to: Rgb, amount: number): Rgb {
  return {
    r: Math.round(from.r + ((to.r - from.r) * amount)),
    g: Math.round(from.g + ((to.g - from.g) * amount)),
    b: Math.round(from.b + ((to.b - from.b) * amount))
  };
}

function relativeLuminance(rgb: Rgb): number {
  const linear = [rgb.r, rgb.g, rgb.b].map((channel) => {
    const value = channel / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return (0.2126 * linear[0]) + (0.7152 * linear[1]) + (0.0722 * linear[2]);
}

export function computeStealthPalette(rgb: Rgb): StealthPalette {
  const black: Rgb = { r: 0, g: 0, b: 0 };
  const white: Rgb = { r: 255, g: 255, b: 255 };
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

function colorDistance(left: Rgb, right: Rgb): number {
  return Math.max(Math.abs(left.r - right.r), Math.abs(left.g - right.g), Math.abs(left.b - right.b));
}

function pickDominantColor(samples: Rgb[]): Rgb | null {
  if (samples.length < 12) {
    return null;
  }

  const buckets = new Map<number, { count: number; r: number; g: number; b: number }>();
  for (const sample of samples) {
    const key = ((sample.r >> 3) << 10) | ((sample.g >> 3) << 5) | (sample.b >> 3);
    const bucket = buckets.get(key) ?? { count: 0, r: 0, g: 0, b: 0 };
    bucket.count += 1;
    bucket.r += sample.r;
    bucket.g += sample.g;
    bucket.b += sample.b;
    buckets.set(key, bucket);
  }

  let best: { count: number; r: number; g: number; b: number } | null = null;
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

async function sampleBackdropColor(bounds: Rectangle): Promise<Rgb | null> {
  const display = screen.getDisplayMatching(bounds);
  const displayBounds = display.bounds;
  const scale = Math.min(1, SAMPLE_THUMB_MAX_WIDTH / Math.max(1, displayBounds.width));
  const sources = await desktopCapturer.getSources({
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
  const samples: Rgb[] = [];

  const readPixel = (x: number, y: number): void => {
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

function buildCoverScript(state: { visible: boolean; color: string; opacity: number }): string {
  return `window.__stickyCover && window.__stickyCover(${JSON.stringify({ ...state, durationMs: COVER_FADE_MS })});`;
}

export function createStealthController(host: StealthHost): StealthController {
  let settings: StealthSettings = { ...DEFAULT_STEALTH_SETTINGS };
  let mode: StealthMode = "reader";
  let palette: StealthPalette | null = null;
  let sampledColor: Rgb | null = null;
  let covered = false;
  let autoFolded = false;
  let inside = true;
  let debugPresence: boolean | null = null;
  let presenceTimer: NodeJS.Timeout | null = null;
  let hideTimer: NodeJS.Timeout | null = null;
  let revealTimer: NodeJS.Timeout | null = null;
  let sampleTimer: NodeJS.Timeout | null = null;
  let moveSampleTimer: NodeJS.Timeout | null = null;
  let sampling = false;
  let stableSamples = 0;
  let debugColorPinned = false;
  let coverView: WebContentsView | null = null;
  let coverReady = false;
  let disguiseWindowActive = false;
  let attachedWindow: BrowserWindow | null = null;

  function getLiveWindow(): BrowserWindow | null {
    const window = host.getWindow();
    return window && !window.isDestroyed() ? window : null;
  }

  function isWindowShowing(window: BrowserWindow): boolean {
    return window.isVisible() && !window.isMinimized();
  }

  function buildState(): StealthStatePayload {
    return { palette, covered, autoFolded };
  }

  function broadcastState(): void {
    const window = getLiveWindow();
    if (!window) {
      return;
    }

    const paper = palette?.paper ?? host.defaultPaper;
    try {
      window.setBackgroundColor(paper);
    } catch {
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
      } catch {
        // The panel may be recreating itself.
      }
      panelView.webContents.send("stealth:palette", palette);
    }

    if (covered) {
      paintCover(true);
    }
  }

  // ---------- cover view ----------

  function ensureCoverView(window: BrowserWindow): WebContentsView {
    if (coverView && !coverView.webContents.isDestroyed()) {
      return coverView;
    }

    const view = new WebContentsView({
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
    void view.webContents.loadFile(path.join(host.appRoot, "renderer", "cover.html")).catch((error) => {
      host.log("stealth-cover-load-rejected", { message: error instanceof Error ? error.message : String(error) });
    });
    return view;
  }

  function layoutCover(): void {
    const window = getLiveWindow();
    if (!window || !coverView || coverView.webContents.isDestroyed()) {
      return;
    }

    const content = window.getContentBounds();
    coverView.setBounds({ x: 0, y: 0, width: content.width, height: content.height });
  }

  function paintCover(visible: boolean): void {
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
    } catch {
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

  function clearHideTimers(): void {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (revealTimer) {
      clearTimeout(revealTimer);
      revealTimer = null;
    }
  }

  function revealNow(): void {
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

  function hideNow(): void {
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

  function readCursorInside(window: BrowserWindow): boolean {
    if (debugPresence !== null) {
      return debugPresence;
    }

    const point = screen.getCursorScreenPoint();
    const bounds = window.getBounds();
    return point.x >= bounds.x - 1
      && point.x <= bounds.x + bounds.width
      && point.y >= bounds.y - 1
      && point.y <= bounds.y + bounds.height;
  }

  function handlePresence(nextInside: boolean): void {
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

  function pollPresence(): void {
    const window = getLiveWindow();
    if (!window) {
      return;
    }

    if (!isWindowShowing(window)) {
      return;
    }

    handlePresence(readCursorInside(window));
  }

  function shouldWatchPresence(): boolean {
    return host.enabled && settings.autoHide !== "off" && mode === "reader";
  }

  function syncPresenceWatcher(): void {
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

  function applySampledColor(rgb: Rgb | null): boolean {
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

  async function sampleOnce(): Promise<void> {
    const window = getLiveWindow();
    if (!window || sampling || debugColorPinned || !settings.camouflage || !isWindowShowing(window)) {
      return;
    }

    sampling = true;
    try {
      const changed = applySampledColor(await sampleBackdropColor(window.getBounds()));
      stableSamples = changed ? 0 : stableSamples + 1;
    } catch (error) {
      host.log("stealth-sample-failed", { message: error instanceof Error ? error.message : String(error) });
    } finally {
      sampling = false;
    }
  }

  function scheduleNextSample(): void {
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

  function scheduleMoveSample(): void {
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

  function syncCamouflage(): void {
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

  function applyDisguiseWindow(payload: StealthDisguiseWindowPayload): void {
    const window = getLiveWindow();
    if (!window) {
      return;
    }

    if (payload.active) {
      disguiseWindowActive = true;
      window.setTitle(payload.title || host.defaultTitle);
      if (payload.iconDataUrl.startsWith("data:image/png;base64,")) {
        const icon = nativeImage.createFromDataURL(payload.iconDataUrl);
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

  function isDisguiseWindowPayload(value: unknown): value is StealthDisguiseWindowPayload {
    if (!value || typeof value !== "object") {
      return false;
    }

    const payload = value as Partial<StealthDisguiseWindowPayload>;
    return typeof payload.active === "boolean"
      && typeof payload.title === "string"
      && typeof payload.iconDataUrl === "string"
      && payload.title.length <= 120
      && payload.iconDataUrl.length <= 200000;
  }

  return {
    attach(window: BrowserWindow): void {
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
    configure(value: unknown): void {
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
    setMode(value: unknown): void {
      if (!MODE_VALUES.includes(value as StealthMode)) {
        return;
      }

      mode = value as StealthMode;
      if (mode !== "reader") {
        revealNow();
      }
      syncPresenceWatcher();
    },
    setDisguiseWindow(value: unknown): void {
      if (isDisguiseWindowPayload(value)) {
        applyDisguiseWindow(value);
      }
    },
    getState(): StealthStatePayload {
      return buildState();
    },
    getPalette(): StealthPalette | null {
      return palette;
    },
    debugSetPresence(nextInside: boolean | null): void {
      if (!host.debugHooks) {
        return;
      }

      debugPresence = nextInside;
      if (nextInside !== null) {
        handlePresence(nextInside);
      }
    },
    debugSampleColor(rgb: Rgb | null): void {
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
