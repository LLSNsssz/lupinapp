import type { Rectangle } from "electron";

export type ShortcutCommand =
  | { type: "switch-site"; index: number }
  | { type: "open-site-login"; index: number }
  | { type: "open-current-login" }
  | { type: "go-back" }
  | { type: "cycle-site"; step: number }
  | { type: "open-previous-episode" }
  | { type: "open-next-episode" }
  | { type: "open-episode-list" }
  | { type: "open-episode-comments" }
  | { type: "open-site-recent" }
  | { type: "toggle-reader-devtools" }
  | { type: "toggle-disguise" }
  | { type: "toggle-ticker" }
  | { type: "toggle-camouflage" }
  | { type: "cycle-auto-hide" }
  | { type: "toggle-reading-handoff" }
  | { type: "toggle-always-on-top" };

export type StealthAutoHide = "off" | "cover" | "fold";
export type StealthDisguiseSkin = "sheet" | "notepad" | "code" | "mail";
export type StealthMode = "reader" | "disguise" | "ticker";

export interface StealthSettings {
  camouflage: boolean;
  autoHide: StealthAutoHide;
  coverOpacity: number;
  hideDelayMs: number;
  disguiseSkin: StealthDisguiseSkin;
  disguiseTitle: string;
  tickerCharsPerSecond: number;
}

export interface StealthPalette {
  paper: string;
  paperStrong: string;
  ink: string;
  inkSoft: string;
  lineRgb: string;
  chipRgb: string;
  dark: boolean;
}

// Camouflage's rebuilt backdrop: what is probably behind the window, as a picture the size of
// the window's content area (DIP).
export interface StealthBackdrop {
  revision: number;
  image: string;
  width: number;
  height: number;
}

// The same backdrop for the reader page, as a coarse grid of palettes so each block of text can
// take the ink that reads on the colour behind it. Origin is the reader view's offset in the window.
export interface StealthReaderBackdrop {
  revision: number;
  // The rebuilt backdrop (PNG data URL, window-sized in DIP); fixed bars paint it so rule lines
  // and bands continue behind them.
  image: string;
  width: number;
  height: number;
  originX: number;
  originY: number;
  cell: number;
  cols: number;
  rows: number;
  palettes: StealthPalette[];
  cells: number[];
}

export interface StealthStatePayload {
  palette: StealthPalette | null;
  backdrop: StealthBackdrop | null;
  covered: boolean;
  autoFolded: boolean;
}

// Where the reader was in one episode, keyed by the episode URL.
export interface ReadingPositionRecord {
  url: string;
  title: string;
  episode: string;
  percent: number;
  quote: string;
  updatedAt: number;
  restored?: boolean;
}

export interface StealthDisguiseWindowPayload {
  active: boolean;
  title: string;
  iconDataUrl: string;
}

export type OverlayPanelKind = "settings" | "help";
export type OverlayPanelSettings = {
  fontSize: number;
  lineHeight: number;
  letterSpacing: number;
  fontFamilyPreset: "site" | "noto-sans-kr" | "malgun-gothic" | "nanum-myeongjo";
};

export interface OverlayPanelOpenPayload {
  kind: OverlayPanelKind;
  settings: OverlayPanelSettings;
  stealth: StealthSettings;
}

export interface OverlayPanelStealthUpdatePayload {
  revision: number;
  stealth: StealthSettings;
}

export interface OverlayPanelRenderPayload extends OverlayPanelOpenPayload {
  revision: number;
}

export interface OverlayPanelRenderedPayload {
  revision: number;
}

export interface OverlayPanelSettingsUpdatePayload {
  revision: number;
  settings: OverlayPanelSettings;
}

export interface OverlayPanelStatePayload {
  kind: OverlayPanelKind | "";
}

export interface WindowStateSnapshot {
  collapsed: boolean;
  alwaysOnTop: boolean;
}

export interface ReaderBoundsPayload {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ReaderEventPayload {
  type:
    | "dom-ready"
    | "did-start-loading"
    | "did-stop-loading"
    | "did-navigate"
    | "did-navigate-in-page"
    | "page-title-updated"
    | "did-fail-load";
  url: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  errorCode?: number;
  errorDescription?: string;
}

export interface RendererReadyPayload {
  shellElementCount: number;
  stageWidth: number;
  stageHeight: number;
}

export interface StartupStatus {
  dataLocation: "development" | "local-app-data" | "release-verify" | "override";
  legacyDataMigrated: boolean;
  profileRecovered: boolean;
  recoveryReason: "" | "windows-credentials-changed";
  signInAgainRequired: boolean;
  softwareRendering: boolean;
}

export interface StickyDesktopApi {
  platform: NodeJS.Platform;
  appVersion: string;
  reportRendererReady(payload: RendererReadyPayload): void;
  getStartupStatus(): Promise<StartupStatus>;
  minimizeWindow(): void;
  toggleMaximizeWindow(): void;
  closeWindow(): void;
  toggleCollapsedWindow(): Promise<WindowStateSnapshot>;
  toggleAlwaysOnTopWindow(): Promise<WindowStateSnapshot>;
  getWindowState(): Promise<WindowStateSnapshot>;
  getWindowBounds(): Promise<Rectangle>;
  setWindowPosition(x: number, y: number): void;
  snapWindowPosition(x: number, y: number): Promise<Rectangle | null>;
  setReaderBounds(bounds: ReaderBoundsPayload): void;
  setReaderVisible(visible: boolean): void;
  navigateReader(url: string): void;
  reloadReader(): void;
  goBackReader(): void;
  goForwardReader(): void;
  captureReaderPreview(): Promise<string | null>;
  openOverlayPanel(payload: OverlayPanelOpenPayload): Promise<OverlayPanelStatePayload>;
  closeOverlayPanel(): Promise<OverlayPanelStatePayload>;
  toggleReaderDevTools(): Promise<boolean>;
  insertReaderCSS(css: string): Promise<string | null>;
  removeReaderCSS(key: string): Promise<void>;
  executeReaderJavaScript<T = unknown>(code: string, userGesture?: boolean): Promise<T | null>;
  onWindowState(listener: (value: WindowStateSnapshot) => void): () => void;
  onShortcutCommand(listener: (value: ShortcutCommand) => void): () => void;
  onReaderEvent(listener: (value: ReaderEventPayload) => void): () => void;
  onOverlaySettingsUpdate(listener: (value: OverlayPanelSettings) => void): () => void;
  onOverlayPanelState(listener: (value: OverlayPanelStatePayload) => void): () => void;
  configureStealth(settings: StealthSettings): void;
  setStealthMode(mode: StealthMode): void;
  setDisguiseWindow(payload: StealthDisguiseWindowPayload): void;
  getStealthState(): Promise<StealthStatePayload>;
  onStealthState(listener: (value: StealthStatePayload) => void): () => void;
  onOverlayStealthUpdate(listener: (value: StealthSettings) => void): () => void;
  debugStealth(payload: unknown): void;
  getReadingPosition(includeLatest?: boolean): Promise<ReadingPositionRecord | null>;
  onReadingPosition(listener: (value: ReadingPositionRecord) => void): () => void;
  copyText(text: string): void;
}

declare global {
  interface Window {
    stickyDesktop?: StickyDesktopApi;
  }
}

export {};
