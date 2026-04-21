import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type {
  OverlayPanelOpenPayload,
  OverlayPanelSettings
} from "../types/sticky-desktop";

type StickyOverlayPanelApi = {
  close(): void;
  updateSettings(settings: OverlayPanelSettings): void;
  onOpen(listener: (payload: OverlayPanelOpenPayload) => void): () => void;
};

const stickyOverlayPanelApi: StickyOverlayPanelApi = {
  close(): void {
    ipcRenderer.send("overlay:request-close");
  },
  updateSettings(settings: OverlayPanelSettings): void {
    ipcRenderer.send("overlay:update-settings", settings);
  },
  onOpen(listener: (payload: OverlayPanelOpenPayload) => void): () => void {
    const handler = (_event: IpcRendererEvent, payload: OverlayPanelOpenPayload) => listener(payload);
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
