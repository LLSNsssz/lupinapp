import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type {
  OverlayPanelRenderedPayload,
  OverlayPanelRenderPayload,
  OverlayPanelSettings,
  OverlayPanelSettingsUpdatePayload,
  OverlayPanelStealthUpdatePayload,
  StealthPalette,
  StealthSettings
} from "../types/sticky-desktop";

type StickyOverlayPanelApi = {
  close(revision: number): void;
  rendered(revision: number): void;
  updateSettings(revision: number, settings: OverlayPanelSettings): void;
  updateStealth(revision: number, stealth: StealthSettings): void;
  onOpen(listener: (payload: OverlayPanelRenderPayload) => void): () => void;
};

const stickyOverlayPanelApi: StickyOverlayPanelApi = {
  close(revision: number): void {
    const payload: OverlayPanelRenderedPayload = { revision };
    ipcRenderer.send("overlay:request-close", payload);
  },
  rendered(revision: number): void {
    const payload: OverlayPanelRenderedPayload = { revision };
    ipcRenderer.send("overlay:rendered", payload);
  },
  updateSettings(revision: number, settings: OverlayPanelSettings): void {
    const payload: OverlayPanelSettingsUpdatePayload = { revision, settings };
    ipcRenderer.send("overlay:update-settings", payload);
  },
  updateStealth(revision: number, stealth: StealthSettings): void {
    const payload: OverlayPanelStealthUpdatePayload = { revision, stealth };
    ipcRenderer.send("overlay:update-stealth", payload);
  },
  onOpen(listener: (payload: OverlayPanelRenderPayload) => void): () => void {
    const handler = (_event: IpcRendererEvent, payload: OverlayPanelRenderPayload) => listener(payload);
    ipcRenderer.on("overlay:open", handler);
    return () => ipcRenderer.removeListener("overlay:open", handler);
  }
};

contextBridge.exposeInMainWorld("stickyOverlayPanel", stickyOverlayPanelApi);

function isPanelPalette(value: unknown): value is StealthPalette {
  if (!value || typeof value !== "object") {
    return false;
  }

  const palette = value as Partial<StealthPalette>;
  return [palette.paper, palette.paperStrong, palette.ink, palette.inkSoft]
    .every((color) => /^#[0-9a-f]{6}$/i.test(String(color)))
    && /^\d{1,3}, \d{1,3}, \d{1,3}$/.test(String(palette.lineRgb))
    && /^\d{1,3}, \d{1,3}, \d{1,3}$/.test(String(palette.chipRgb));
}

let panelPalette: StealthPalette | null = null;
try {
  const initialPalette: unknown = ipcRenderer.sendSync("stealth:get-palette");
  panelPalette = isPanelPalette(initialPalette) ? initialPalette : null;
} catch {
  panelPalette = null;
}

function applyPanelPalette(): void {
  const root = document.documentElement;
  if (!root) {
    return;
  }

  const names = ["--surface", "--surface-strong", "--surface-hover", "--stroke", "--stroke-strong", "--ink", "--ink-soft", "--accent"];
  if (!panelPalette) {
    names.forEach((name) => root.style.removeProperty(name));
    root.removeAttribute("data-sticky-camouflage");
    return;
  }

  root.setAttribute("data-sticky-camouflage", panelPalette.dark ? "dark" : "light");
  root.style.setProperty("--surface", panelPalette.paper);
  root.style.setProperty("--surface-strong", panelPalette.paperStrong);
  root.style.setProperty("--surface-hover", `rgb(${panelPalette.chipRgb})`);
  root.style.setProperty("--stroke", `rgba(${panelPalette.lineRgb}, 0.3)`);
  root.style.setProperty("--stroke-strong", `rgba(${panelPalette.lineRgb}, 0.5)`);
  root.style.setProperty("--ink", panelPalette.ink);
  root.style.setProperty("--ink-soft", panelPalette.inkSoft);
  root.style.setProperty("--accent", panelPalette.inkSoft);
}

ipcRenderer.on("stealth:palette", (_event, value: unknown) => {
  panelPalette = isPanelPalette(value) ? value : null;
  applyPanelPalette();
});

window.addEventListener("DOMContentLoaded", applyPanelPalette);
applyPanelPalette();

declare global {
  interface Window {
    stickyOverlayPanel?: StickyOverlayPanelApi;
  }
}

export {};
