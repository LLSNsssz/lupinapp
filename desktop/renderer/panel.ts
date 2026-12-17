type PanelSettings = {
  fontSize: number;
  lineHeight: number;
  letterSpacing: number;
  fontFamilyPreset: "site" | "noto-sans-kr" | "malgun-gothic" | "nanum-myeongjo";
};

type PanelStealthSettings = {
  camouflage: boolean;
  autoHide: "off" | "cover" | "fold";
  coverOpacity: number;
  hideDelayMs: number;
  disguiseSkin: "sheet" | "notepad" | "code" | "mail";
  disguiseTitle: string;
  tickerCharsPerSecond: number;
};

type PanelPayload = {
  kind: "settings" | "help";
  settings: PanelSettings;
  stealth?: PanelStealthSettings;
  revision: number;
};

const DEFAULT_PANEL_STEALTH: PanelStealthSettings = {
  camouflage: false,
  autoHide: "off",
  coverOpacity: 1,
  hideDelayMs: 250,
  disguiseSkin: "sheet",
  disguiseTitle: "",
  tickerCharsPerSecond: 14
};

const DISGUISE_TITLE_PLACEHOLDERS: Record<PanelStealthSettings["disguiseSkin"], string> = {
  sheet: "주간업무보고.xlsx",
  notepad: "회의록.txt - 메모장",
  code: "report_utils.py",
  mail: "새 메시지"
};

const panelTitle = document.querySelector<HTMLElement>("#panel-title");
const panelEyebrow = document.querySelector<HTMLElement>("#panel-eyebrow");
const panelContent = document.querySelector<HTMLElement>("#panel-content");
const closePanelButton = document.querySelector<HTMLButtonElement>("#close-panel");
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
  ["Episode list", "Ctrl+Alt+L"],
  ["Disguise screen", "Ctrl+Shift+E"],
  ["One-line ticker", "Ctrl+Shift+T"],
  ["Camouflage colour", "Ctrl+Shift+C"],
  ["Auto hide (off/cover/fold)", "Ctrl+Shift+H"]
] as const;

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

function createSettingRow(label: string, control: HTMLElement, output?: HTMLElement): HTMLElement {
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

function renderHelp(): void {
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

function renderSettings(settings: PanelSettings, stealth: PanelStealthSettings, revision: number): void {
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

  function emitSettings(): void {
    const nextSettings: PanelSettings = {
      fontFamilyPreset: fontFamilySelect.value as PanelSettings["fontFamilyPreset"],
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

  list.append(
    createSettingRow("Font Family", fontFamilySelect),
    createSettingRow("Font Size", fontSizeInput, fontSizeOutput),
    createSettingRow("Line Height", lineHeightInput, lineHeightOutput),
    createSettingRow("Letter Spacing", letterSpacingInput, letterSpacingOutput)
  );

  panelContent.append(list, renderStealthSettings(stealth, revision));
}

function createSelect<T extends string>(options: Array<[T, string]>, value: T): HTMLSelectElement {
  const select = document.createElement("select");
  options.forEach(([optionValue, label]) => {
    const option = document.createElement("option");
    option.value = optionValue;
    option.textContent = label;
    select.append(option);
  });
  select.value = value;
  return select;
}

function createRange(min: number, max: number, step: number, value: number): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "range";
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  return input;
}

function renderStealthSettings(stealth: PanelStealthSettings, revision: number): HTMLElement {
  const list = document.createElement("div");
  list.className = "settings-list";
  list.dataset.section = "stealth";

  const title = document.createElement("p");
  title.className = "panel-section-title";
  title.textContent = "Stealth";

  const camouflageInput = document.createElement("input");
  camouflageInput.type = "checkbox";
  camouflageInput.checked = stealth.camouflage;
  const camouflageRow = createSettingRow("Match the colour behind the window", camouflageInput);
  camouflageRow.classList.add("is-toggle");

  const autoHideSelect = createSelect<PanelStealthSettings["autoHide"]>([
    ["off", "Off"],
    ["cover", "Cover when the mouse leaves"],
    ["fold", "Fold when the mouse leaves"]
  ], stealth.autoHide);

  const coverOpacityInput = createRange(30, 100, 5, Math.round(stealth.coverOpacity * 100));
  const coverOpacityOutput = document.createElement("output");

  const hideDelayInput = createRange(0, 1500, 50, stealth.hideDelayMs);
  const hideDelayOutput = document.createElement("output");

  const skinSelect = createSelect<PanelStealthSettings["disguiseSkin"]>([
    ["sheet", "Spreadsheet"],
    ["notepad", "Notepad"],
    ["code", "Code editor"],
    ["mail", "Mail draft"]
  ], stealth.disguiseSkin);

  const disguiseTitleInput = document.createElement("input");
  disguiseTitleInput.type = "text";
  disguiseTitleInput.maxLength = 80;
  disguiseTitleInput.value = stealth.disguiseTitle;
  disguiseTitleInput.placeholder = DISGUISE_TITLE_PLACEHOLDERS[stealth.disguiseSkin];

  const tickerSpeedInput = createRange(4, 40, 1, stealth.tickerCharsPerSecond);
  const tickerSpeedOutput = document.createElement("output");

  const hint = document.createElement("p");
  hint.className = "setting-hint";
  hint.textContent = "Disguise: Ctrl+Shift+E. Ticker: Ctrl+Shift+T. In the ticker, click to pause, scroll to step, double-click to leave.";

  function readStealth(): PanelStealthSettings {
    return {
      camouflage: camouflageInput.checked,
      autoHide: autoHideSelect.value as PanelStealthSettings["autoHide"],
      coverOpacity: Number(coverOpacityInput.value) / 100,
      hideDelayMs: Number(hideDelayInput.value),
      disguiseSkin: skinSelect.value as PanelStealthSettings["disguiseSkin"],
      disguiseTitle: disguiseTitleInput.value.trim(),
      tickerCharsPerSecond: Number(tickerSpeedInput.value)
    };
  }

  function renderOutputs(next: PanelStealthSettings): void {
    coverOpacityOutput.value = `${Math.round(next.coverOpacity * 100)}%`;
    hideDelayOutput.value = `${(next.hideDelayMs / 1000).toFixed(2)}s`;
    tickerSpeedOutput.value = `${next.tickerCharsPerSecond} chars/s`;
    disguiseTitleInput.placeholder = DISGUISE_TITLE_PLACEHOLDERS[next.disguiseSkin];
    coverOpacityInput.disabled = next.autoHide !== "cover";
    hideDelayInput.disabled = next.autoHide === "off";
  }

  function emitStealth(): void {
    const next = readStealth();
    renderOutputs(next);
    if (revision === activePanelRevision) {
      window.stickyOverlayPanel?.updateStealth(revision, next);
    }
  }

  renderOutputs(stealth);
  camouflageInput.addEventListener("change", emitStealth);
  autoHideSelect.addEventListener("change", emitStealth);
  coverOpacityInput.addEventListener("input", emitStealth);
  hideDelayInput.addEventListener("input", emitStealth);
  skinSelect.addEventListener("change", emitStealth);
  disguiseTitleInput.addEventListener("change", emitStealth);
  tickerSpeedInput.addEventListener("input", emitStealth);

  list.append(
    title,
    camouflageRow,
    createSettingRow("Auto Hide", autoHideSelect),
    createSettingRow("Cover Opacity", coverOpacityInput, coverOpacityOutput),
    createSettingRow("Hide Delay", hideDelayInput, hideDelayOutput),
    createSettingRow("Disguise Screen", skinSelect),
    createSettingRow("Disguise Window Title", disguiseTitleInput),
    createSettingRow("Ticker Speed", tickerSpeedInput, tickerSpeedOutput),
    hint
  );
  return list;
}

window.stickyOverlayPanel?.onOpen((payload: PanelPayload) => {
  if (!Number.isFinite(payload.revision) || payload.revision < activePanelRevision) {
    return;
  }

  activePanelRevision = payload.revision;
  if (payload.kind === "help") {
    renderHelp();
  } else {
    renderSettings(payload.settings, { ...DEFAULT_PANEL_STEALTH, ...(payload.stealth ?? {}) }, payload.revision);
  }

  const acknowledgeRenderedPanel = (): void => {
    if (
      activePanelRevision !== payload.revision
      || acknowledgedPanelRevision >= payload.revision
    ) {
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
