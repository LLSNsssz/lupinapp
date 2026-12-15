"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const electron_1 = require("electron");
const stickyOverlayPanelApi = {
    close(revision) {
        const payload = { revision };
        electron_1.ipcRenderer.send("overlay:request-close", payload);
    },
    rendered(revision) {
        const payload = { revision };
        electron_1.ipcRenderer.send("overlay:rendered", payload);
    },
    updateSettings(revision, settings) {
        const payload = { revision, settings };
        electron_1.ipcRenderer.send("overlay:update-settings", payload);
    },
    onOpen(listener) {
        const handler = (_event, payload) => listener(payload);
        electron_1.ipcRenderer.on("overlay:open", handler);
        return () => electron_1.ipcRenderer.removeListener("overlay:open", handler);
    }
};
electron_1.contextBridge.exposeInMainWorld("stickyOverlayPanel", stickyOverlayPanelApi);
