import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type {
  OverlayPanelRenderedPayload,
  OverlayPanelRenderPayload,
  OverlayPanelSettings,
  OverlayPanelSettingsUpdatePayload
} from "../types/sticky-desktop";

type StickyOverlayPanelApi = {
  close(revision: number): void;
  rendered(revision: number): void;
  updateSettings(revision: number, settings: OverlayPanelSettings): void;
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
  onOpen(listener: (payload: OverlayPanelRenderPayload) => void): () => void {
    const handler = (_event: IpcRendererEvent, payload: OverlayPanelRenderPayload) => listener(payload);
    ipcRenderer.on("overlay:open", handler);
    return () => ipcRenderer.removeListener("overlay:open", handler);
  }
};

contextBridge.exposeInMainWorld("stickyOverlayPanel", stickyOverlayPanelApi);

declare global {
  interface Window {
    stickyOverlayPanel?: StickyOverlayPanelApi;
  }
}

export {};
