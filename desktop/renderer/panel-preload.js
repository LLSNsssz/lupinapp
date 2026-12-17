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
    updateStealth(revision, stealth) {
        const payload = { revision, stealth };
        electron_1.ipcRenderer.send("overlay:update-stealth", payload);
    },
    onOpen(listener) {
        const handler = (_event, payload) => listener(payload);
        electron_1.ipcRenderer.on("overlay:open", handler);
        return () => electron_1.ipcRenderer.removeListener("overlay:open", handler);
    }
};
electron_1.contextBridge.exposeInMainWorld("stickyOverlayPanel", stickyOverlayPanelApi);
function isPanelPalette(value) {
    if (!value || typeof value !== "object") {
        return false;
    }
    const palette = value;
    return [palette.paper, palette.paperStrong, palette.ink, palette.inkSoft]
        .every((color) => /^#[0-9a-f]{6}$/i.test(String(color)))
        && /^\d{1,3}, \d{1,3}, \d{1,3}$/.test(String(palette.lineRgb))
        && /^\d{1,3}, \d{1,3}, \d{1,3}$/.test(String(palette.chipRgb));
}
let panelPalette = null;
try {
    const initialPalette = electron_1.ipcRenderer.sendSync("stealth:get-palette");
    panelPalette = isPanelPalette(initialPalette) ? initialPalette : null;
}
catch {
    panelPalette = null;
}
function applyPanelPalette() {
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
electron_1.ipcRenderer.on("stealth:palette", (_event, value) => {
    panelPalette = isPanelPalette(value) ? value : null;
    applyPanelPalette();
});
window.addEventListener("DOMContentLoaded", applyPanelPalette);
applyPanelPalette();
