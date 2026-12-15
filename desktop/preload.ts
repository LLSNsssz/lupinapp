import { contextBridge, ipcRenderer, type IpcRendererEvent, type Rectangle } from "electron";
import packageJson from "./package.json";
import type {
  OverlayPanelOpenPayload,
  OverlayPanelSettings,
  OverlayPanelStatePayload,
  ReaderBoundsPayload,
  ReaderEventPayload,
  ReadingPositionRecord,
  RendererReadyPayload,
  ShortcutCommand,
  StartupStatus,
  StealthDisguiseWindowPayload,
  StealthMode,
  StealthSettings,
  StealthStatePayload,
  StickyDesktopApi,
  WindowStateSnapshot
} from "./types/sticky-desktop";

const stickyDesktopApi: StickyDesktopApi = {
  platform: process.platform,
  appVersion: packageJson.version,
  reportRendererReady(payload: RendererReadyPayload): void {
    ipcRenderer.send("app:renderer-ready", payload);
  },
  async getStartupStatus(): Promise<StartupStatus> {
    return ipcRenderer.invoke("app:get-startup-status");
  },
  minimizeWindow() {
    ipcRenderer.send("window:minimize");
  },
  toggleMaximizeWindow() {
    ipcRenderer.send("window:toggle-maximize");
  },
  closeWindow() {
    ipcRenderer.send("window:close");
  },
  async toggleCollapsedWindow(): Promise<WindowStateSnapshot> {
    return ipcRenderer.invoke("window:toggle-collapsed");
  },
  async toggleAlwaysOnTopWindow(): Promise<WindowStateSnapshot> {
    return ipcRenderer.invoke("window:toggle-always-on-top");
  },
  async getWindowState(): Promise<WindowStateSnapshot> {
    return ipcRenderer.invoke("window:get-state");
  },
  async getWindowBounds(): Promise<Rectangle> {
    return ipcRenderer.invoke("window:get-bounds");
  },
  setWindowPosition(x: number, y: number): void {
    ipcRenderer.send("window:set-position", { x, y });
  },
  async snapWindowPosition(x: number, y: number): Promise<Rectangle | null> {
    return ipcRenderer.invoke("window:snap-position", { x, y });
  },
  setReaderBounds(bounds: ReaderBoundsPayload): void {
    ipcRenderer.send("reader:set-bounds", bounds);
  },
  setReaderVisible(visible: boolean): void {
    ipcRenderer.send("reader:set-visible", Boolean(visible));
  },
  navigateReader(url: string): void {
    ipcRenderer.send("reader:navigate", url);
  },
  reloadReader(): void {
    ipcRenderer.send("reader:reload");
  },
  goBackReader(): void {
    ipcRenderer.send("reader:go-back");
  },
  goForwardReader(): void {
    ipcRenderer.send("reader:go-forward");
  },
  async captureReaderPreview(): Promise<string | null> {
    return ipcRenderer.invoke("reader:capture-preview");
  },
  async openOverlayPanel(payload: OverlayPanelOpenPayload): Promise<OverlayPanelStatePayload> {
    return ipcRenderer.invoke("overlay:open", payload);
  },
  async closeOverlayPanel(): Promise<OverlayPanelStatePayload> {
    return ipcRenderer.invoke("overlay:close");
  },
  async toggleReaderDevTools(): Promise<boolean> {
    return ipcRenderer.invoke("reader:toggle-devtools");
  },
  async insertReaderCSS(css: string): Promise<string | null> {
    return ipcRenderer.invoke("reader:insert-css", css);
  },
  async removeReaderCSS(key: string): Promise<void> {
    await ipcRenderer.invoke("reader:remove-inserted-css", key);
  },
  async executeReaderJavaScript<T = unknown>(code: string, userGesture?: boolean): Promise<T | null> {
    return ipcRenderer.invoke("reader:execute-javascript", code, Boolean(userGesture));
  },
  onWindowState(listener: (value: WindowStateSnapshot) => void): () => void {
    const handler = (_event: IpcRendererEvent, value: WindowStateSnapshot) => listener(value);
    ipcRenderer.on("window:state", handler);
    return () => ipcRenderer.removeListener("window:state", handler);
  },
  onShortcutCommand(listener: (value: ShortcutCommand) => void): () => void {
    const handler = (_event: IpcRendererEvent, value: ShortcutCommand) => listener(value);
    ipcRenderer.on("shortcut:command", handler);
    return () => ipcRenderer.removeListener("shortcut:command", handler);
  },
  onReaderEvent(listener: (value: ReaderEventPayload) => void): () => void {
    const handler = (_event: IpcRendererEvent, value: ReaderEventPayload) => listener(value);
    ipcRenderer.on("reader:event", handler);
    return () => ipcRenderer.removeListener("reader:event", handler);
  },
  onOverlaySettingsUpdate(listener: (value: OverlayPanelSettings) => void): () => void {
    const handler = (_event: IpcRendererEvent, value: OverlayPanelSettings) => listener(value);
    ipcRenderer.on("overlay:settings-update", handler);
    return () => ipcRenderer.removeListener("overlay:settings-update", handler);
  },
  onOverlayPanelState(listener: (value: OverlayPanelStatePayload) => void): () => void {
    const handler = (_event: IpcRendererEvent, value: OverlayPanelStatePayload) => listener(value);
    ipcRenderer.on("overlay:state", handler);
    return () => ipcRenderer.removeListener("overlay:state", handler);
  },
  configureStealth(settings: StealthSettings): void {
    ipcRenderer.send("stealth:configure", settings);
  },
  setStealthMode(mode: StealthMode): void {
    ipcRenderer.send("stealth:set-mode", mode);
  },
  setDisguiseWindow(payload: StealthDisguiseWindowPayload): void {
    ipcRenderer.send("stealth:set-disguise-window", payload);
  },
  async getStealthState(): Promise<StealthStatePayload> {
    return ipcRenderer.invoke("stealth:get-state");
  },
  onStealthState(listener: (value: StealthStatePayload) => void): () => void {
    const handler = (_event: IpcRendererEvent, value: StealthStatePayload) => listener(value);
    ipcRenderer.on("stealth:state", handler);
    return () => ipcRenderer.removeListener("stealth:state", handler);
  },
  onOverlayStealthUpdate(listener: (value: StealthSettings) => void): () => void {
    const handler = (_event: IpcRendererEvent, value: StealthSettings) => listener(value);
    ipcRenderer.on("overlay:stealth-update", handler);
    return () => ipcRenderer.removeListener("overlay:stealth-update", handler);
  },
  async getReadingPosition(includeLatest = false): Promise<ReadingPositionRecord | null> {
    return ipcRenderer.invoke("reading:get-current", includeLatest);
  },
  onReadingPosition(listener: (value: ReadingPositionRecord) => void): () => void {
    const handler = (_event: IpcRendererEvent, value: ReadingPositionRecord) => listener(value);
    ipcRenderer.on("reading:position", handler);
    return () => ipcRenderer.removeListener("reading:position", handler);
  },
  copyText(text: string): void {
    ipcRenderer.send("clipboard:write-text", text);
  },
  debugStealth(payload: unknown): void {
    ipcRenderer.send("stealth:debug", payload);
  }
};

contextBridge.exposeInMainWorld("stickyDesktop", stickyDesktopApi);
