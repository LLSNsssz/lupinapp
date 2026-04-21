"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const electron_1 = require("electron");
const stickyOverlayPanelApi = {
    close() {
        electron_1.ipcRenderer.send("overlay:request-close");
    },
    updateSettings(settings) {
        electron_1.ipcRenderer.send("overlay:update-settings", settings);
    },
    onOpen(listener) {
        const handler = (_event, payload) => listener(payload);
        electron_1.ipcRenderer.on("overlay:open", handler);
        return () => electron_1.ipcRenderer.removeListener("overlay:open", handler);
    }
};
electron_1.contextBridge.exposeInMainWorld("stickyOverlayPanel", stickyOverlayPanelApi);
