"use strict";
const panelTitle = document.querySelector("#panel-title");
const panelEyebrow = document.querySelector("#panel-eyebrow");
const panelContent = document.querySelector("#panel-content");
const closePanelButton = document.querySelector("#close-panel");
let activePanelRevision = 0;
let acknowledgedPanelRevision = 0;
const HELP_ROWS = [
    ["Settings", "Ctrl+,"],
    ["Memo mode", "Ctrl+M"],
    ["Bookmarks", "Ctrl+B"],
    ["Recent", "Ctrl+H"],
    ["Go back", "Alt+Left"],
    ["Prev episode", "Ctrl+Alt+Left"],
    ["Next episode", "Ctrl+Alt+Right"],
    ["Episode list", "Ctrl+Alt+L"]
];
closePanelButton?.addEventListener("click", () => {
    if (activePanelRevision > 0) {
        window.stickyOverlayPanel?.close(activePanelRevision);
    }
});
window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
        event.preventDefault();
        if (activePanelRevision > 0) {
            window.stickyOverlayPanel?.close(activePanelRevision);
        }
    }
});
function createSettingRow(label, control, output) {
    const row = document.createElement("div");
    row.className = "setting-row";
    const labelNode = document.createElement("label");
    labelNode.textContent = label;
    row.append(labelNode, control);
    if (output) {
        row.append(output);
    }
    return row;
}
function renderHelp() {
    if (!panelTitle || !panelEyebrow || !panelContent) {
        return;
    }
    panelEyebrow.textContent = "Shortcuts";
    panelTitle.textContent = "Quick Guide";
    panelContent.replaceChildren();
    const list = document.createElement("div");
    list.className = "help-list";
    HELP_ROWS.forEach(([label, shortcut]) => {
        const row = document.createElement("div");
        row.className = "help-row";
        const labelNode = document.createElement("span");
        labelNode.textContent = label;
        const keyNode = document.createElement("kbd");
        keyNode.textContent = shortcut;
        row.append(labelNode, keyNode);
        list.append(row);
    });
    panelContent.append(list);
}
function renderSettings(settings, revision) {
    if (!panelTitle || !panelEyebrow || !panelContent) {
        return;
    }
    panelEyebrow.textContent = "Settings";
    panelTitle.textContent = "Display";
    panelContent.replaceChildren();
    const list = document.createElement("div");
    list.className = "settings-list";
    const fontFamilySelect = document.createElement("select");
    [
        ["site", "Novelpia Match"],
        ["noto-sans-kr", "Noto Sans KR"],
        ["malgun-gothic", "Malgun Gothic"],
        ["nanum-myeongjo", "Nanum Myeongjo"]
    ].forEach(([value, label]) => {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = label;
        fontFamilySelect.append(option);
    });
    fontFamilySelect.value = settings.fontFamilyPreset;
    const fontSizeInput = document.createElement("input");
    fontSizeInput.type = "range";
    fontSizeInput.min = "14";
    fontSizeInput.max = "28";
    fontSizeInput.step = "1";
    fontSizeInput.value = String(settings.fontSize);
    const fontSizeOutput = document.createElement("output");
    fontSizeOutput.value = `${settings.fontSize}px`;
    const lineHeightInput = document.createElement("input");
    lineHeightInput.type = "range";
    lineHeightInput.min = "1.4";
    lineHeightInput.max = "2.4";
    lineHeightInput.step = "0.1";
    lineHeightInput.value = String(settings.lineHeight);
    const lineHeightOutput = document.createElement("output");
    lineHeightOutput.value = Number(settings.lineHeight).toFixed(1);
    const letterSpacingInput = document.createElement("input");
    letterSpacingInput.type = "range";
    letterSpacingInput.min = "-0.04";
    letterSpacingInput.max = "0.08";
    letterSpacingInput.step = "0.005";
    letterSpacingInput.value = String(settings.letterSpacing);
    const letterSpacingOutput = document.createElement("output");
    letterSpacingOutput.value = `${Number(settings.letterSpacing).toFixed(3)}em`;
    function emitSettings() {
        const nextSettings = {
            fontFamilyPreset: fontFamilySelect.value,
            fontSize: Number(fontSizeInput.value),
            lineHeight: Number(lineHeightInput.value),
            letterSpacing: Number(letterSpacingInput.value)
        };
        fontSizeOutput.value = `${nextSettings.fontSize}px`;
        lineHeightOutput.value = nextSettings.lineHeight.toFixed(1);
        letterSpacingOutput.value = `${nextSettings.letterSpacing.toFixed(3)}em`;
        if (revision === activePanelRevision) {
            window.stickyOverlayPanel?.updateSettings(revision, nextSettings);
        }
    }
    fontFamilySelect.addEventListener("change", emitSettings);
    fontSizeInput.addEventListener("input", emitSettings);
    lineHeightInput.addEventListener("input", emitSettings);
    letterSpacingInput.addEventListener("input", emitSettings);
    list.append(createSettingRow("Font Family", fontFamilySelect), createSettingRow("Font Size", fontSizeInput, fontSizeOutput), createSettingRow("Line Height", lineHeightInput, lineHeightOutput), createSettingRow("Letter Spacing", letterSpacingInput, letterSpacingOutput));
    panelContent.append(list);
}
window.stickyOverlayPanel?.onOpen((payload) => {
    if (!Number.isFinite(payload.revision) || payload.revision < activePanelRevision) {
        return;
    }
    activePanelRevision = payload.revision;
    if (payload.kind === "help") {
        renderHelp();
    }
    else {
        renderSettings(payload.settings, payload.revision);
    }
    const acknowledgeRenderedPanel = () => {
        if (activePanelRevision !== payload.revision
            || acknowledgedPanelRevision >= payload.revision) {
            return;
        }
        acknowledgedPanelRevision = payload.revision;
        window.stickyOverlayPanel?.rendered(payload.revision);
    };
    window.requestAnimationFrame(() => {
        window.requestAnimationFrame(acknowledgeRenderedPanel);
    });
    window.setTimeout(acknowledgeRenderedPanel, 240);
});
