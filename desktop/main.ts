import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  app,
  BrowserWindow,
  clipboard,
  globalShortcut,
  ipcMain,
  screen,
  session,
  shell,
  WebContentsView,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type Rectangle,
  type WebContents
} from "electron";
import type {
  OverlayPanelKind,
  OverlayPanelOpenPayload,
  OverlayPanelRenderedPayload,
  OverlayPanelRenderPayload,
  OverlayPanelSettings,
  OverlayPanelSettingsUpdatePayload,
  OverlayPanelStatePayload,
  OverlayPanelStealthUpdatePayload,
  ReaderBoundsPayload,
  ReaderEventPayload,
  ReadingPositionRecord,
  RendererReadyPayload,
  ShortcutCommand,
  StartupStatus,
  StealthStatePayload,
  WindowStateSnapshot
} from "./types/sticky-desktop";
import { createStealthController, normalizeStealthSettings, STEALTH_READER_BACKDROP_CSS } from "./stealth";
import { createReadingPositionStore } from "./reading-position";

const DEFAULT_WINDOW_WIDTH = 700;
const DEFAULT_WINDOW_HEIGHT = 480;
const MIN_WINDOW_WIDTH = 360;
const MIN_WINDOW_HEIGHT = 240;
const COLLAPSED_HEIGHT = 24;
const WINDOW_SNAP_THRESHOLD = 18;
const WINDOW_SNAP_CACHE_MS = 350;
const READER_PARTITION = "persist:sticky-lupin-reader";
const APP_ROOT = __dirname;
const APP_ICON_PATH = path.join(APP_ROOT, "assets", "sticky-lupin.ico");
const RELEASE_READER_FIXTURE_PATH = path.join(APP_ROOT, "renderer", "release-reader-fixture.html");
const RELEASE_SESSION_FIXTURE_URL = "https://session-fixture.sticky-lupin.invalid/";
const RELEASE_SESSION_FIXTURE_NAME = "sticky_session_persistence";
const PORTABLE_RUNTIME_DIRNAME = "StickyLupinReader-data";
const IS_RELEASE_VERIFY = process.argv.includes("--release-verify") || process.env.STICKY_RELEASE_VERIFY === "1";
const IS_PROFILE_RECOVERY_VERIFY = process.env.STICKY_PROFILE_RECOVERY_VERIFY === "1";
const IS_PROFILE_PERSISTENCE_VERIFY = process.env.STICKY_PROFILE_PERSISTENCE_VERIFY === "1";
const STARTUP_TIMEOUT_MS = 12000;
const OVERLAY_PANEL_ACK_TIMEOUT_MS = 1200;
const OVERLAY_PANEL_MAX_RECOVERY_ATTEMPTS = 2;
const READER_MAX_RECOVERY_ATTEMPTS = 2;
const READER_RECOVERY_BASE_DELAY_MS = 180;

type StickyShortcutBinding = {
  accelerator: string;
  command: ShortcutCommand;
};

type WindowPositionPayload = {
  x: number;
  y: number;
};

type VisibleWindowSnapshot = Rectangle & {
  processId: number;
  processName: string;
  title: string;
  className: string;
};

type StickyWindowState = {
  collapsed: boolean;
  alwaysOnTop: boolean;
  normalBounds: Rectangle | null;
};

type StickyBrowserWindow = BrowserWindow & {
  stickyState?: StickyWindowState;
  readerView?: WebContentsView | null;
  overlayPanelView?: WebContentsView | null;
  readerLoading?: boolean;
  readerBounds?: Rectangle | null;
  readerVisible?: boolean;
  readerDesiredUrl?: string;
  readerGeneration?: number;
  readerFailedGeneration?: number | null;
  readerRecovering?: boolean;
  readerRecoveryAttempts?: number;
  readerRecoveryInProgress?: boolean;
  readerRecoveryStopped?: boolean;
  readerRecoveryTimer?: NodeJS.Timeout | null;
  rendererReady?: boolean;
  startupTimer?: NodeJS.Timeout | null;
};

type ReaderEventType = ReaderEventPayload["type"];

const WINDOW_SHORTCUTS: StickyShortcutBinding[] = [
  { accelerator: "CommandOrControl+1", command: { type: "switch-site", index: 0 } },
  { accelerator: "CommandOrControl+2", command: { type: "switch-site", index: 1 } },
  { accelerator: "CommandOrControl+3", command: { type: "switch-site", index: 2 } },
  { accelerator: "CommandOrControl+4", command: { type: "switch-site", index: 3 } },
  { accelerator: "CommandOrControl+Shift+1", command: { type: "open-site-login", index: 0 } },
  { accelerator: "CommandOrControl+Shift+2", command: { type: "open-site-login", index: 1 } },
  { accelerator: "CommandOrControl+Shift+3", command: { type: "open-site-login", index: 2 } },
  { accelerator: "CommandOrControl+Shift+4", command: { type: "open-site-login", index: 3 } },
  { accelerator: "CommandOrControl+L", command: { type: "open-current-login" } },
  { accelerator: "Alt+Left", command: { type: "go-back" } },
  { accelerator: "CommandOrControl+[", command: { type: "go-back" } },
  { accelerator: "CommandOrControl+Tab", command: { type: "cycle-site", step: 1 } },
  { accelerator: "CommandOrControl+Shift+Tab", command: { type: "cycle-site", step: -1 } },
  { accelerator: "CommandOrControl+Alt+Left", command: { type: "open-previous-episode" } },
  { accelerator: "CommandOrControl+Alt+Right", command: { type: "open-next-episode" } },
  { accelerator: "CommandOrControl+Alt+L", command: { type: "open-episode-list" } },
  { accelerator: "CommandOrControl+Alt+C", command: { type: "open-episode-comments" } },
  { accelerator: "CommandOrControl+Alt+R", command: { type: "open-site-recent" } },
  { accelerator: "CommandOrControl+Alt+D", command: { type: "toggle-reader-devtools" } },
  { accelerator: "CommandOrControl+Shift+E", command: { type: "toggle-disguise" } },
  { accelerator: "CommandOrControl+Shift+T", command: { type: "toggle-ticker" } },
  { accelerator: "CommandOrControl+Shift+C", command: { type: "toggle-camouflage" } },
  { accelerator: "CommandOrControl+Shift+H", command: { type: "cycle-auto-hide" } },
  { accelerator: "CommandOrControl+Shift+S", command: { type: "toggle-reading-handoff" } },
  // Registered with the window so it works while the novel page has focus, too.
  { accelerator: "CommandOrControl+Shift+P", command: { type: "toggle-always-on-top" } }
];

const RUNTIME_ROOT = resolveRuntimeRoot();
const LEGACY_PORTABLE_RUNTIME_ROOT = resolveLegacyPortableRuntimeRoot();
const DEV_INSTANCE_FILE = path.join(RUNTIME_ROOT, "dev-instance.json");
// Window choices that outlive a restart (for now only "always on top").
const WINDOW_PREFS_FILE = path.join(RUNTIME_ROOT, "window-prefs.json");
const RELEASE_VERIFY_FILE = process.env.STICKY_RELEASE_VERIFY_FILE
  ? path.resolve(process.env.STICKY_RELEASE_VERIFY_FILE)
  : path.join(RUNTIME_ROOT, "release-verify.json");
const RUNTIME_PATHS = {
  userData: path.join(RUNTIME_ROOT, "user-data"),
  sessionData: path.join(RUNTIME_ROOT, "session-data"),
  cache: path.join(RUNTIME_ROOT, "cache"),
  mediaCache: path.join(RUNTIME_ROOT, "media-cache"),
  logs: path.join(RUNTIME_ROOT, "logs")
} as const;
const SNAP_LOG_FILE = path.join(RUNTIME_PATHS.logs, "window-snap.log");
const READER_LOG_FILE = path.join(RUNTIME_PATHS.logs, "reader-events.log");
const STARTUP_LOG_FILE = path.join(RUNTIME_PATHS.logs, "startup.log");
const WINDOWS_PROFILE_CHECK_FILE = path.join(RUNTIME_ROOT, "windows-profile-check.json");
const WINDOWS_PROFILE_RECOVERY_ROOT = path.join(RUNTIME_ROOT, "profile-recovery");
const WINDOWS_PROFILE_RECOVERY_STATE_FILE = path.join(RUNTIME_ROOT, "windows-profile-recovery-state.json");

const startupStatus: StartupStatus = {
  dataLocation: getRuntimeDataLocation(),
  legacyDataMigrated: false,
  profileRecovered: false,
  recoveryReason: "",
  signInAgainRequired: false,
  softwareRendering: process.platform === "win32" && process.env.STICKY_ENABLE_GPU !== "1"
};

let mainWindow: StickyBrowserWindow | null = null;
let overlayPanelView: WebContentsView | null = null;
let overlayPanelKind: OverlayPanelKind | "" = "";
let overlayPanelReady = false;
let overlayPanelRevision = 0;
let overlayPanelRenderedRevision = 0;
let overlayPanelPendingPayload: OverlayPanelRenderPayload | null = null;
let overlayPanelRecoveryTimer: NodeJS.Timeout | null = null;
let overlayPanelAckTimer: NodeJS.Timeout | null = null;
let overlayPanelRecoveryAttempts = 0;
let visibleWindowCache: {
  at: number;
  windows: VisibleWindowSnapshot[];
} | null = null;
const DEFAULT_PAPER_COLOR = "#f6efb6";
const DEFAULT_WINDOW_TITLE = "Sticky Lupin Desktop";
const IS_STEALTH_VERIFY = process.env.STICKY_STEALTH_VERIFY === "1";
// While camouflage paints a rebuilt backdrop, the reader view is transparent so it shows through.
let readerBackdropTransparent = false;
const stealth = createStealthController({
  appRoot: APP_ROOT,
  defaultTitle: DEFAULT_WINDOW_TITLE,
  defaultIconPath: APP_ICON_PATH,
  defaultPaper: DEFAULT_PAPER_COLOR,
  enabled: !IS_RELEASE_VERIFY || IS_STEALTH_VERIFY,
  debugHooks: IS_STEALTH_VERIFY,
  getWindow: () => mainWindow,
  getReaderContents: () => {
    const readerView = mainWindow?.readerView;
    return readerView && !readerView.webContents.isDestroyed() ? readerView.webContents : null;
  },
  getReaderBounds: () => mainWindow?.readerBounds ?? null,
  setReaderTransparent: (transparent) => {
    readerBackdropTransparent = transparent;
    applyReaderBackground(mainWindow?.readerView ?? null);
  },
  getPanelView: () => overlayPanelView,
  isCollapsed: () => Boolean(mainWindow?.stickyState?.collapsed),
  toggleCollapsed: () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      toggleCollapsed(mainWindow);
    }
  },
  log: (event, payload) => appendStartupLog(event, payload)
});
const readingPositions = createReadingPositionStore(
  path.join(RUNTIME_ROOT, "reading-positions.json"),
  (event, payload) => appendStartupLog(event, payload)
);
// Verification runs use their own runtime root, so they may run beside an open app.
const hasSingleInstanceLock = IS_RELEASE_VERIFY || IS_STEALTH_VERIFY ? true : app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
}

prepareRuntimePaths();
migrateLegacyPortableRuntime();
recoverWindowsCredentialProfile();

app.setPath("userData", RUNTIME_PATHS.userData);
app.setPath("sessionData", RUNTIME_PATHS.sessionData);
app.setPath("logs", RUNTIME_PATHS.logs);
app.commandLine.appendSwitch("disk-cache-dir", RUNTIME_PATHS.cache);
app.commandLine.appendSwitch("media-cache-dir", RUNTIME_PATHS.mediaCache);
// Camouflage keeps a live feed of the display behind the memo. Chromium may use Windows Graphics
// Capture for that, which makes Windows draw a yellow frame around the whole screen while it runs;
// the desktop-duplication capturer it used before shows nothing. Earlier --disable-features
// values (a test run's, say) are kept.
app.commandLine.appendSwitch(
  "disable-features",
  [app.commandLine.getSwitchValue("disable-features"), "AllowWgcScreenCapturer"].filter(Boolean).join(",")
);

if (startupStatus.softwareRendering) {
  app.disableHardwareAcceleration();
}

function resolveRuntimeRoot(): string {
  const runtimeOverride = process.env.STICKY_RUNTIME_ROOT;
  if (runtimeOverride) {
    return path.resolve(runtimeOverride);
  }

  if (IS_RELEASE_VERIFY && !app.isPackaged) {
    return path.join(APP_ROOT, ".runtime-release-verify");
  }

  if (app.isPackaged) {
    const localAppData = process.env.LOCALAPPDATA || app.getPath("appData");
    return path.join(localAppData, "StickyLupinReader");
  }

  return path.join(APP_ROOT, ".runtime");
}

function resolveLegacyPortableRuntimeRoot(): string | null {
  const portableDir = process.env.PORTABLE_EXECUTABLE_DIR;
  if (!app.isPackaged || !portableDir) {
    return null;
  }

  const legacyRoot = path.join(portableDir, PORTABLE_RUNTIME_DIRNAME);
  return path.resolve(legacyRoot) === path.resolve(RUNTIME_ROOT) ? null : legacyRoot;
}

function getRuntimeDataLocation(): StartupStatus["dataLocation"] {
  if (process.env.STICKY_RUNTIME_ROOT) {
    return "override";
  }

  if (IS_RELEASE_VERIFY) {
    return "release-verify";
  }

  return app.isPackaged ? "local-app-data" : "development";
}

function prepareRuntimePaths(): void {
  fs.mkdirSync(RUNTIME_ROOT, { recursive: true });
  Object.values(RUNTIME_PATHS).forEach((targetPath) => {
    fs.mkdirSync(targetPath, { recursive: true });
  });
}

function appendStartupLog(event: string, payload: unknown): void {
  try {
    const maxBytes = 256 * 1024;
    if (fs.existsSync(STARTUP_LOG_FILE) && fs.statSync(STARTUP_LOG_FILE).size > maxBytes) {
      fs.writeFileSync(STARTUP_LOG_FILE, "");
    }

    fs.appendFileSync(
      STARTUP_LOG_FILE,
      `${JSON.stringify({ at: new Date().toISOString(), event, payload })}\n`,
      "utf8"
    );
  } catch {
    // Startup diagnostics must never prevent the app from opening.
  }
}

function shouldCopyLegacyRuntimePath(sourceRoot: string, candidatePath: string): boolean {
  const relativePath = path.relative(sourceRoot, candidatePath);
  if (!relativePath || relativePath === ".") {
    return true;
  }

  const segments = relativePath.split(path.sep);
  const excludedNames = new Set([
    "Cache",
    "Code Cache",
    "GPUCache",
    "DawnGraphiteCache",
    "DawnWebGPUCache",
    "Shared Dictionary",
    "blob_storage",
    "cache",
    "media-cache",
    "logs"
  ]);

  return !segments.some((segment) => excludedNames.has(segment));
}

function migrateLegacyPortableRuntime(): void {
  if (!LEGACY_PORTABLE_RUNTIME_ROOT || !fs.existsSync(LEGACY_PORTABLE_RUNTIME_ROOT)) {
    return;
  }

  const migrationReceipt = path.join(RUNTIME_ROOT, "portable-migration.json");
  if (fs.existsSync(migrationReceipt)) {
    return;
  }

  try {
    const legacySessionData = path.join(LEGACY_PORTABLE_RUNTIME_ROOT, "session-data");
    if (fs.existsSync(legacySessionData)) {
      fs.cpSync(legacySessionData, RUNTIME_PATHS.sessionData, {
        recursive: true,
        force: false,
        errorOnExist: false,
        filter: (candidatePath) => shouldCopyLegacyRuntimePath(legacySessionData, candidatePath)
      });
    }

    fs.writeFileSync(
      migrationReceipt,
      JSON.stringify({
        migratedAt: new Date().toISOString(),
        source: LEGACY_PORTABLE_RUNTIME_ROOT
      }, null, 2),
      "utf8"
    );
    startupStatus.legacyDataMigrated = true;
    appendStartupLog("portable-profile-migrated", { source: LEGACY_PORTABLE_RUNTIME_ROOT });
  } catch (error) {
    appendStartupLog("portable-profile-migration-failed", {
      source: LEGACY_PORTABLE_RUNTIME_ROOT,
      message: error instanceof Error ? error.message : String(error)
    });
  }
}

function getWindowsDpapiKeyStatus(localStatePath: string): "valid" | "invalid" | "unknown" {
  if (process.platform !== "win32" || !fs.existsSync(localStatePath)) {
    return "unknown";
  }

  let encryptedKeyFingerprint = "";
  try {
    const localState = JSON.parse(fs.readFileSync(localStatePath, "utf8")) as {
      os_crypt?: { encrypted_key?: unknown };
    };
    const encryptedKey = String(localState.os_crypt?.encrypted_key || "");
    if (!encryptedKey) {
      return "unknown";
    }
    encryptedKeyFingerprint = createHash("sha256").update(encryptedKey).digest("hex");

    if (fs.existsSync(WINDOWS_PROFILE_CHECK_FILE)) {
      const previousCheck = JSON.parse(fs.readFileSync(WINDOWS_PROFILE_CHECK_FILE, "utf8")) as {
        osRelease?: unknown;
        encryptedKeyFingerprint?: unknown;
      };
      if (
        previousCheck.osRelease === os.release()
        && previousCheck.encryptedKeyFingerprint === encryptedKeyFingerprint
      ) {
        return "valid";
      }
    }
  } catch {
    return "unknown";
  }

  const command = [
    "$payload = Get-Content -Raw -LiteralPath $env:STICKY_LOCAL_STATE_PATH | ConvertFrom-Json",
    "$encoded = [string]$payload.os_crypt.encrypted_key",
    "if ([string]::IsNullOrWhiteSpace($encoded)) { exit 3 }",
    "$bytes = [Convert]::FromBase64String($encoded)",
    "if ($bytes.Length -le 5) { exit 3 }",
    "$cipher = $bytes[5..($bytes.Length - 1)]",
    "try { [void][Security.Cryptography.ProtectedData]::Unprotect($cipher, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser); exit 0 } catch { exit 2 }"
  ].join("; ");

  try {
    execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
      {
        env: {
          ...process.env,
          STICKY_LOCAL_STATE_PATH: localStatePath
        },
        stdio: "ignore",
        timeout: 15000,
        windowsHide: true
      }
    );
    fs.writeFileSync(
      WINDOWS_PROFILE_CHECK_FILE,
      JSON.stringify({
        checkedAt: new Date().toISOString(),
        osRelease: os.release(),
        encryptedKeyFingerprint
      }, null, 2),
      "utf8"
    );
    return "valid";
  } catch (error) {
    const status = typeof error === "object" && error && "status" in error
      ? Number((error as { status?: number }).status)
      : null;
    return status === 2 ? "invalid" : "unknown";
  }
}

function moveProfileEntryToBackup(relativePath: string, backupRoot: string): boolean {
  const sourcePath = path.join(RUNTIME_ROOT, relativePath);
  if (!fs.existsSync(sourcePath)) {
    return false;
  }

  const backupPath = path.join(backupRoot, relativePath);
  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  fs.renameSync(sourcePath, backupPath);
  return true;
}

type WindowsProfileRecoveryState = {
  attemptedAt: string;
  osRelease: string;
  outcome: "attempting" | "completed" | "failed" | "migrated";
};

function writeWindowsProfileRecoveryState(outcome: WindowsProfileRecoveryState["outcome"]): void {
  fs.writeFileSync(
    WINDOWS_PROFILE_RECOVERY_STATE_FILE,
    JSON.stringify({
      attemptedAt: new Date().toISOString(),
      osRelease: os.release(),
      outcome
    } satisfies WindowsProfileRecoveryState, null, 2),
    "utf8"
  );
}

function hasLegacyWindowsProfileRecovery(): boolean {
  if (!fs.existsSync(WINDOWS_PROFILE_RECOVERY_ROOT)) {
    return false;
  }

  return fs.readdirSync(WINDOWS_PROFILE_RECOVERY_ROOT, { withFileTypes: true }).some((entry) => {
    if (!entry.isDirectory()) {
      return false;
    }

    const recoveryFile = path.join(WINDOWS_PROFILE_RECOVERY_ROOT, entry.name, "recovery.json");
    if (!fs.existsSync(recoveryFile)) {
      return false;
    }

    try {
      const recovery = JSON.parse(fs.readFileSync(recoveryFile, "utf8")) as { reason?: unknown };
      return recovery.reason === "windows-credentials-changed";
    } catch {
      return false;
    }
  });
}

function hasWindowsProfileRecoveryAttemptForCurrentOs(): boolean {
  if (fs.existsSync(WINDOWS_PROFILE_RECOVERY_STATE_FILE)) {
    try {
      const state = JSON.parse(fs.readFileSync(WINDOWS_PROFILE_RECOVERY_STATE_FILE, "utf8")) as Partial<WindowsProfileRecoveryState>;
      return state.osRelease === os.release();
    } catch (error) {
      appendStartupLog("windows-credential-profile-recovery-state-invalid", {
        message: error instanceof Error ? error.message : String(error)
      });
      return true;
    }
  }

  if (!hasLegacyWindowsProfileRecovery()) {
    return false;
  }

  writeWindowsProfileRecoveryState("migrated");
  appendStartupLog("windows-credential-profile-recovery-state-migrated", {
    osRelease: os.release()
  });
  return true;
}

function recoverWindowsCredentialProfile(): void {
  if (process.platform !== "win32") {
    return;
  }

  if (hasWindowsProfileRecoveryAttemptForCurrentOs()) {
    return;
  }

  const localStatePath = path.join(RUNTIME_PATHS.sessionData, "Local State");
  if (getWindowsDpapiKeyStatus(localStatePath) !== "invalid") {
    return;
  }

  const backupRoot = path.join(
    WINDOWS_PROFILE_RECOVERY_ROOT,
    new Date().toISOString().replace(/[:.]/g, "-")
  );
  const recoverableEntries = [
    path.join("session-data", "Local State"),
    path.join("session-data", "Cookies"),
    path.join("session-data", "Cookies-journal"),
    path.join("session-data", "Network", "Cookies"),
    path.join("session-data", "Network", "Cookies-journal"),
    path.join("session-data", "Partitions", "sticky-lupin-reader", "Network", "Cookies"),
    path.join("session-data", "Partitions", "sticky-lupin-reader", "Network", "Cookies-journal")
  ];

  try {
    writeWindowsProfileRecoveryState("attempting");
    const movedEntries = recoverableEntries.filter((relativePath) => {
      return moveProfileEntryToBackup(relativePath, backupRoot);
    });
    fs.writeFileSync(
      path.join(backupRoot, "recovery.json"),
      JSON.stringify({
        recoveredAt: new Date().toISOString(),
        reason: "windows-credentials-changed",
        movedEntries
      }, null, 2),
      "utf8"
    );
    writeWindowsProfileRecoveryState("completed");

    startupStatus.profileRecovered = true;
    startupStatus.recoveryReason = "windows-credentials-changed";
    startupStatus.signInAgainRequired = true;
    appendStartupLog("windows-credential-profile-recovered", {
      backupRoot,
      movedEntries
    });
  } catch (error) {
    try {
      writeWindowsProfileRecoveryState("failed");
    } catch {
      // The startup log below captures the original recovery failure.
    }
    appendStartupLog("windows-credential-profile-recovery-failed", {
      backupRoot,
      message: error instanceof Error ? error.message : String(error)
    });
  }
}

function appendSnapLog(event: string, payload: unknown): void {
  try {
    const maxBytes = 256 * 1024;
    if (fs.existsSync(SNAP_LOG_FILE) && fs.statSync(SNAP_LOG_FILE).size > maxBytes) {
      fs.writeFileSync(SNAP_LOG_FILE, "");
    }

    fs.appendFileSync(
      SNAP_LOG_FILE,
      `${JSON.stringify({ at: new Date().toISOString(), event, payload })}\n`,
      "utf8"
    );
  } catch {
    // Ignore diagnostic logging failures.
  }
}

function appendReaderLog(event: string, payload: unknown): void {
  try {
    const maxBytes = 256 * 1024;
    if (fs.existsSync(READER_LOG_FILE) && fs.statSync(READER_LOG_FILE).size > maxBytes) {
      fs.writeFileSync(READER_LOG_FILE, "");
    }

    fs.appendFileSync(
      READER_LOG_FILE,
      `${JSON.stringify({ at: new Date().toISOString(), event, payload })}\n`,
      "utf8"
    );
  } catch {
    // Ignore diagnostic logging failures.
  }
}

function shouldLogReaderUrl(url: string): boolean {
  return /(novelpia\.com|munpia\.com)/i.test(String(url || ""));
}

function getWindowRight(bounds: Rectangle): number {
  return bounds.x + bounds.width;
}

function getWindowBottom(bounds: Rectangle): number {
  return bounds.y + bounds.height;
}

function clampWindowAxis(position: number, size: number, start: number, end: number): number {
  const maxPosition = Math.max(start, end - size);
  return Math.min(Math.max(position, start), maxPosition);
}

function clampBoundsToWorkArea(bounds: Rectangle, workArea: Rectangle): Rectangle {
  return {
    x: clampWindowAxis(bounds.x, bounds.width, workArea.x, getWindowRight(workArea)),
    y: clampWindowAxis(bounds.y, bounds.height, workArea.y, getWindowBottom(workArea)),
    width: bounds.width,
    height: bounds.height
  };
}

function pickClosestSnapCoordinate(current: number, candidates: number[]): number {
  let best = current;
  let bestDistance = WINDOW_SNAP_THRESHOLD + 1;

  candidates.forEach((candidate) => {
    const distance = Math.abs(candidate - current);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  });

  return bestDistance <= WINDOW_SNAP_THRESHOLD ? best : current;
}

function rangesOverlap(startA: number, endA: number, startB: number, endB: number): boolean {
  return Math.min(endA, endB) > Math.max(startA, startB);
}

function isLikelyStickyNotesWindow(candidate: VisibleWindowSnapshot): boolean {
  const searchable = `${candidate.processName} ${candidate.title} ${candidate.className}`.toLowerCase();
  return /sticky|note|notes|메모|스티키|microsoft\.notes/.test(searchable);
}

function isLikelySnapCandidateWindow(candidate: VisibleWindowSnapshot): boolean {
  const title = candidate.title.trim();
  const className = candidate.className.trim().toLowerCase();

  if (candidate.processId === process.pid || candidate.width < 120 || candidate.height < 80) {
    return false;
  }

  if (["shell_traywnd", "workerw", "progman"].includes(className)) {
    return false;
  }

  return Boolean(title) || isLikelyStickyNotesWindow(candidate);
}

function buildWindowEnumerationScript(): string {
  return `
$signature = @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class StickySnap {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowTextLengthW(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
}
public static class StickyDwm {
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);
}
"@
Add-Type -TypeDefinition $signature
$windows = New-Object 'System.Collections.Generic.List[object]'
[StickySnap]::EnumWindows({
  param([IntPtr]$hWnd, [IntPtr]$lParam)
  if (-not [StickySnap]::IsWindowVisible($hWnd)) { return $true }
  if ([StickySnap]::IsIconic($hWnd)) { return $true }

  $rect = New-Object StickySnap+RECT
  if (-not [StickySnap]::GetWindowRect($hWnd, [ref]$rect)) { return $true }

  $width = $rect.Right - $rect.Left
  $height = $rect.Bottom - $rect.Top
  if ($width -lt 120 -or $height -lt 80) { return $true }

  $titleLength = [StickySnap]::GetWindowTextLengthW($hWnd)
  $titleBuilder = New-Object System.Text.StringBuilder ([Math]::Max($titleLength + 1, 512))
  [void][StickySnap]::GetWindowTextW($hWnd, $titleBuilder, $titleBuilder.Capacity)
  $title = $titleBuilder.ToString().Trim()

  $classBuilder = New-Object System.Text.StringBuilder 256
  [void][StickySnap]::GetClassNameW($hWnd, $classBuilder, $classBuilder.Capacity)
  $className = $classBuilder.ToString().Trim()

  $cloaked = 0
  try {
    [void][StickyDwm]::DwmGetWindowAttribute($hWnd, 14, [ref]$cloaked, 4)
  } catch {}
  if ($cloaked -ne 0) { return $true }

  [uint32]$pid = 0
  [void][StickySnap]::GetWindowThreadProcessId($hWnd, [ref]$pid)
  $processName = ""
  try {
    $processName = [System.Diagnostics.Process]::GetProcessById([int]$pid).ProcessName
  } catch {}

  if ([string]::IsNullOrWhiteSpace($title) -and [string]::IsNullOrWhiteSpace($processName)) { return $true }

  $windows.Add([pscustomobject]@{
    processId = [int]$pid
    processName = $processName
    title = $title
    className = $className
    x = $rect.Left
    y = $rect.Top
    width = $width
    height = $height
  }) | Out-Null

  return $true
}, [IntPtr]::Zero) | Out-Null

$windows | ConvertTo-Json -Compress
`;
}

async function getVisibleWindows(): Promise<VisibleWindowSnapshot[]> {
  if (process.platform !== "win32") {
    return [];
  }

  const now = Date.now();
  if (visibleWindowCache && now - visibleWindowCache.at < WINDOW_SNAP_CACHE_MS) {
    return visibleWindowCache.windows;
  }

  const command = Buffer.from(buildWindowEnumerationScript(), "utf16le").toString("base64");
  const windows = await new Promise<VisibleWindowSnapshot[]>((resolve) => {
    execFile(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        command
      ],
      { timeout: 2500, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error || !stdout?.trim()) {
          appendSnapLog("snap-window-enumeration-empty", {
            hasError: Boolean(error),
            message: error?.message ?? "",
            stdout: stdout?.slice(0, 200) ?? ""
          });
          resolve([]);
          return;
        }

        try {
          const parsed = JSON.parse(stdout.trim()) as VisibleWindowSnapshot | VisibleWindowSnapshot[];
          const list = Array.isArray(parsed) ? parsed : [parsed];
          const filtered = list.filter((item) => item && isLikelySnapCandidateWindow(item));
          appendSnapLog("snap-window-enumeration", {
            total: list.length,
            filtered: filtered.length,
            windows: filtered.slice(0, 8).map((item) => ({
              processName: item.processName,
              title: item.title,
              className: item.className,
              x: item.x,
              y: item.y,
              width: item.width,
              height: item.height
            }))
          });
          resolve(filtered);
        } catch {
          appendSnapLog("snap-window-enumeration-parse-error", {
            stdout: stdout.trim().slice(0, 500)
          });
          resolve([]);
        }
      }
    );
  });

  visibleWindowCache = {
    at: now,
    windows
  };
  return windows;
}

async function getSnappedBounds(window: BrowserWindow, nextPosition: WindowPositionPayload): Promise<Rectangle> {
  const currentBounds = window.getBounds();
  const nextBounds: Rectangle = {
    x: Math.round(nextPosition.x),
    y: Math.round(nextPosition.y),
    width: currentBounds.width,
    height: currentBounds.height
  };

  const display = screen.getDisplayMatching(nextBounds);
  const workArea = display.workArea;
  const xCandidates = [workArea.x, getWindowRight(workArea) - nextBounds.width];
  const yCandidates = [workArea.y, getWindowBottom(workArea) - nextBounds.height];

  const visibleWindows = await getVisibleWindows();
  visibleWindows.forEach((candidate) => {
    const candidateRight = getWindowRight(candidate);
    const candidateBottom = getWindowBottom(candidate);
    const verticalOverlap = rangesOverlap(
      nextBounds.y,
      getWindowBottom(nextBounds),
      candidate.y,
      candidateBottom
    );
    const horizontalOverlap = rangesOverlap(
      nextBounds.x,
      getWindowRight(nextBounds),
      candidate.x,
      candidateRight
    );

    xCandidates.push(candidate.x, candidateRight - nextBounds.width);
    yCandidates.push(candidate.y, candidateBottom - nextBounds.height);

    if (verticalOverlap) {
      xCandidates.push(candidateRight, candidate.x - nextBounds.width);
    }

    if (horizontalOverlap) {
      yCandidates.push(candidateBottom, candidate.y - nextBounds.height);
    }
  });

  return clampBoundsToWorkArea(
    {
    x: pickClosestSnapCoordinate(nextBounds.x, xCandidates),
    y: pickClosestSnapCoordinate(nextBounds.y, yCandidates),
    width: nextBounds.width,
    height: nextBounds.height
    },
    workArea
  );
}

type WindowPrefs = {
  alwaysOnTop: boolean;
};

function readWindowPrefs(): WindowPrefs {
  try {
    const raw = JSON.parse(fs.readFileSync(WINDOW_PREFS_FILE, "utf8")) as Partial<WindowPrefs> | null;
    return { alwaysOnTop: raw?.alwaysOnTop === true };
  } catch {
    return { alwaysOnTop: false };
  }
}

function writeWindowPrefs(prefs: WindowPrefs): void {
  try {
    fs.mkdirSync(path.dirname(WINDOW_PREFS_FILE), { recursive: true });
    const tempFile = `${WINDOW_PREFS_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(prefs));
    fs.renameSync(tempFile, WINDOW_PREFS_FILE);
  } catch (error) {
    appendStartupLog("window-prefs-write-failed", { message: error instanceof Error ? error.message : String(error) });
  }
}

function writeDevInstanceFile(): void {
  if (app.isPackaged || IS_RELEASE_VERIFY) {
    return;
  }

  fs.writeFileSync(
    DEV_INSTANCE_FILE,
    JSON.stringify({
      pid: process.pid,
      startedAt: Date.now()
    })
  );
}

function removeDevInstanceFile(): void {
  if (app.isPackaged || IS_RELEASE_VERIFY || !fs.existsSync(DEV_INSTANCE_FILE)) {
    return;
  }

  try {
    fs.unlinkSync(DEV_INSTANCE_FILE);
  } catch (error) {
    console.error(error);
  }
}

async function verifyReleaseSessionFixture(): Promise<{
  mode: "seed" | "restore";
  cookiePresent: boolean;
} | null> {
  const mode = IS_PROFILE_RECOVERY_VERIFY
    ? "seed"
    : IS_PROFILE_PERSISTENCE_VERIFY
      ? "restore"
      : null;
  if (!mode) {
    return null;
  }

  const readerSession = session.fromPartition(READER_PARTITION);
  if (mode === "seed") {
    await readerSession.cookies.set({
      url: RELEASE_SESSION_FIXTURE_URL,
      name: RELEASE_SESSION_FIXTURE_NAME,
      value: "retained",
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      expirationDate: Math.floor(Date.now() / 1000) + (24 * 60 * 60)
    });
    await readerSession.cookies.flushStore();
    await readerSession.flushStorageData();
  }

  const cookies = await readerSession.cookies.get({
    url: RELEASE_SESSION_FIXTURE_URL,
    name: RELEASE_SESSION_FIXTURE_NAME
  });
  return {
    mode,
    cookiePresent: cookies.some((cookie) => cookie.value === "retained")
  };
}

async function writeReleaseVerifyFile(
  window: StickyBrowserWindow,
  rendererPayload: RendererReadyPayload
): Promise<void> {
  if (!IS_RELEASE_VERIFY) {
    return;
  }

  const shellSnapshot = await window.webContents.executeJavaScript(`
    (() => ({
      readyState: document.readyState,
      hasShell: Boolean(document.querySelector(".compact-shell")),
      hasToolbar: Boolean(document.querySelector(".browser-toolbar")),
      hasStage: Boolean(document.querySelector(".browser-stage")),
      bodyWidth: Math.round(document.body?.getBoundingClientRect().width || 0),
      bodyHeight: Math.round(document.body?.getBoundingClientRect().height || 0)
    }))()
  `, false) as {
    readyState: string;
    hasShell: boolean;
    hasToolbar: boolean;
    hasStage: boolean;
    bodyWidth: number;
    bodyHeight: number;
  };
  const readerFixture = IS_PROFILE_RECOVERY_VERIFY || IS_PROFILE_PERSISTENCE_VERIFY
    ? null
    : await verifyReleaseReaderFixture();
  const sessionFixture = await verifyReleaseSessionFixture();

  const targetDirectory = path.dirname(RELEASE_VERIFY_FILE);
  fs.mkdirSync(targetDirectory, { recursive: true });
  fs.writeFileSync(
    RELEASE_VERIFY_FILE,
    JSON.stringify({
      pid: process.pid,
      verifiedAt: Date.now(),
      bounds: window.getBounds(),
      rendererReady: true,
      rendererPayload,
      readerBounds: window.readerBounds,
      readerFixture,
      sessionFixture,
      shellSnapshot,
      startupStatus
    }, null, 2)
  );
}

async function verifyReleaseReaderFixture(): Promise<{
  scriptExecuted: boolean;
  scriptDisplay: string;
  scriptVisibility: string;
  scriptClientRectCount: number;
}> {
  const fixtureWindow = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: path.join(APP_ROOT, "renderer", "reader-preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false
    }
  });

  try {
    await Promise.race([
      fixtureWindow.loadFile(RELEASE_READER_FIXTURE_PATH),
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error("Release reader fixture load timed out.")), 8000);
      })
    ]);

    const result = await fixtureWindow.webContents.executeJavaScript(`
      (() => {
        const target = document.querySelector("#tracking-list");
        if (!(target instanceof HTMLScriptElement)) {
          return null;
        }
        const style = window.getComputedStyle(target);
        return {
          scriptExecuted: window.__stickyReleaseFixtureExecuted === true,
          scriptDisplay: style.display,
          scriptVisibility: style.visibility,
          scriptClientRectCount: target.getClientRects().length
        };
      })()
    `, false) as {
      scriptExecuted: boolean;
      scriptDisplay: string;
      scriptVisibility: string;
      scriptClientRectCount: number;
    } | null;

    if (!result) {
      throw new Error("Release reader fixture did not expose its tracking script for inspection.");
    }

    return result;
  } finally {
    if (!fixtureWindow.isDestroyed()) {
      fixtureWindow.destroy();
    }
  }
}

function asStickyWindow(window: BrowserWindow): StickyBrowserWindow {
  return window as StickyBrowserWindow;
}

function createDefaultStickyState(window: BrowserWindow): StickyWindowState {
  return {
    collapsed: false,
    alwaysOnTop: window.isAlwaysOnTop(),
    normalBounds: null
  };
}

function createDefaultReaderBounds(): Rectangle {
  return {
    x: 0,
    y: 0,
    width: 0,
    height: 0
  };
}

function getOverlayPanelSize(kind: OverlayPanelKind): { width: number; height: number } {
  if (kind === "settings") {
    return { width: 320, height: 560 };
  }

  return { width: 276, height: 280 };
}

function sendOverlayPanelState(window: StickyBrowserWindow, kind: OverlayPanelKind | ""): OverlayPanelStatePayload {
  const payload: OverlayPanelStatePayload = { kind };
  window.webContents.send("overlay:state", payload);
  return payload;
}

function getOverlayPanelBounds(parent: StickyBrowserWindow, kind: OverlayPanelKind): Rectangle {
  const contentBounds = parent.getContentBounds();
  const preferredSize = getOverlayPanelSize(kind);
  const inset = 8;
  const top = 42;
  const width = Math.min(preferredSize.width, Math.max(0, contentBounds.width - (inset * 2)));
  const height = Math.min(preferredSize.height, Math.max(0, contentBounds.height - top - inset));

  return {
    x: Math.max(inset, contentBounds.width - width - inset),
    y: top,
    width,
    height
  };
}

function stageOverlayPanelViewForPaint(parent: StickyBrowserWindow, kind: OverlayPanelKind): void {
  if (!overlayPanelView || overlayPanelView.webContents.isDestroyed()) {
    return;
  }

  const bounds = getOverlayPanelBounds(parent, kind);
  const contentBounds = parent.getContentBounds();
  overlayPanelView.setBounds({
    ...bounds,
    x: contentBounds.width + 8
  });
  overlayPanelView.setVisible(bounds.width > 0 && bounds.height > 0);
}

function positionOverlayPanelView(parent: StickyBrowserWindow, kind: OverlayPanelKind): void {
  if (!overlayPanelView || overlayPanelView.webContents.isDestroyed()) {
    return;
  }

  if (overlayPanelRenderedRevision !== overlayPanelRevision) {
    stageOverlayPanelViewForPaint(parent, kind);
    return;
  }

  const bounds = getOverlayPanelBounds(parent, kind);
  overlayPanelView.setBounds(bounds);
  overlayPanelView.setVisible(
    overlayPanelKind === kind
    && bounds.width > 0
    && bounds.height > 0
  );
}

function clearOverlayPanelAckTimer(): void {
  if (!overlayPanelAckTimer) {
    return;
  }

  clearTimeout(overlayPanelAckTimer);
  overlayPanelAckTimer = null;
}

function scheduleOverlayPanelAckWatchdog(parent: StickyBrowserWindow, revision: number): void {
  clearOverlayPanelAckTimer();
  overlayPanelAckTimer = setTimeout(() => {
    overlayPanelAckTimer = null;
    if (
      parent.isDestroyed()
      || !overlayPanelKind
      || revision !== overlayPanelRevision
      || overlayPanelRenderedRevision === revision
    ) {
      return;
    }

    appendStartupLog("overlay-panel-render-timeout", {
      revision,
      kind: overlayPanelKind,
      attempts: overlayPanelRecoveryAttempts
    });
    if (overlayPanelView) {
      scheduleOverlayPanelRecovery(parent, overlayPanelView, "render-timeout");
    }
  }, OVERLAY_PANEL_ACK_TIMEOUT_MS);
}

function hideOverlayPanelView(): void {
  if (overlayPanelView && !overlayPanelView.webContents.isDestroyed()) {
    overlayPanelView.setVisible(false);
  }
}

function closeOverlayPanel(window: StickyBrowserWindow): OverlayPanelStatePayload {
  clearOverlayPanelAckTimer();
  if (overlayPanelRecoveryTimer) {
    clearTimeout(overlayPanelRecoveryTimer);
    overlayPanelRecoveryTimer = null;
  }
  overlayPanelRecoveryAttempts = 0;
  overlayPanelRevision += 1;
  overlayPanelRenderedRevision = 0;
  overlayPanelKind = "";
  overlayPanelPendingPayload = null;
  hideOverlayPanelView();

  if (!window.isDestroyed()) {
    window.webContents.focus();
  }

  return sendOverlayPanelState(window, "");
}

function discardOverlayPanelView(parent: StickyBrowserWindow, view: WebContentsView): void {
  try {
    parent.contentView.removeChildView(view);
  } catch {
    // The parent may already be closing.
  }

  if (!view.webContents.isDestroyed()) {
    view.webContents.close();
  }

  if (overlayPanelView === view) {
    overlayPanelView = null;
    overlayPanelReady = false;
    overlayPanelRenderedRevision = 0;
  }
  if (parent.overlayPanelView === view) {
    parent.overlayPanelView = null;
  }
}

function scheduleOverlayPanelRecovery(
  parent: StickyBrowserWindow,
  view: WebContentsView,
  reason: string
): void {
  if (overlayPanelView !== view || parent.isDestroyed()) {
    return;
  }

  clearOverlayPanelAckTimer();
  appendStartupLog("overlay-panel-recovery-scheduled", {
    reason,
    revision: overlayPanelRevision,
    kind: overlayPanelKind,
    attempts: overlayPanelRecoveryAttempts
  });
  overlayPanelReady = false;
  overlayPanelRenderedRevision = 0;
  view.setVisible(false);

  if (overlayPanelRecoveryTimer) {
    return;
  }

  if (overlayPanelKind && overlayPanelRecoveryAttempts >= OVERLAY_PANEL_MAX_RECOVERY_ATTEMPTS) {
    appendStartupLog("overlay-panel-recovery-exhausted", {
      reason,
      revision: overlayPanelRevision,
      kind: overlayPanelKind
    });
    discardOverlayPanelView(parent, view);
    closeOverlayPanel(parent);
    return;
  }

  if (overlayPanelKind) {
    overlayPanelRecoveryAttempts += 1;
  }

  const retryDelay = 120 * Math.max(1, overlayPanelRecoveryAttempts);
  overlayPanelRecoveryTimer = setTimeout(() => {
    overlayPanelRecoveryTimer = null;
    if (parent.isDestroyed() || overlayPanelView !== view) {
      return;
    }

    const shouldRecreate = Boolean(overlayPanelKind && overlayPanelPendingPayload);
    discardOverlayPanelView(parent, view);
    if (!shouldRecreate) {
      return;
    }

    createOverlayPanelView(parent);
    if (overlayPanelKind) {
      stageOverlayPanelViewForPaint(parent, overlayPanelKind);
      scheduleOverlayPanelAckWatchdog(parent, overlayPanelRevision);
    }
  }, retryDelay);
}

function sendOverlayPanelPayloadIfReady(parent: StickyBrowserWindow, view: WebContentsView): void {
  if (
    overlayPanelView !== view
    || !overlayPanelReady
    || !overlayPanelPendingPayload
    || view.webContents.isDestroyed()
  ) {
    return;
  }

  view.webContents.send("overlay:open", overlayPanelPendingPayload);
  scheduleOverlayPanelAckWatchdog(parent, overlayPanelPendingPayload.revision);
}

function createOverlayPanelView(parent: StickyBrowserWindow): WebContentsView {
  const panelView = new WebContentsView({
    webPreferences: {
      preload: path.join(APP_ROOT, "renderer", "panel-preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false
    }
  });

  overlayPanelView = panelView;
  parent.overlayPanelView = panelView;
  overlayPanelReady = false;
  overlayPanelRenderedRevision = 0;
  panelView.setBackgroundColor(stealth.getPalette()?.paper ?? DEFAULT_PAPER_COLOR);
  panelView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
  panelView.setVisible(false);
  parent.contentView.addChildView(panelView);

  panelView.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });

  panelView.webContents.on("did-finish-load", () => {
    if (overlayPanelView !== panelView) {
      return;
    }

    overlayPanelReady = true;
    appendStartupLog("overlay-panel-did-finish-load", {
      revision: overlayPanelRevision,
      kind: overlayPanelKind
    });
    sendOverlayPanelPayloadIfReady(parent, panelView);
  });

  panelView.webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || isAbortedNavigationFailure(errorCode, errorDescription)) {
        return;
      }

      appendStartupLog("overlay-panel-did-fail-load", {
        errorCode,
        errorDescription,
        validatedURL
      });
      scheduleOverlayPanelRecovery(parent, panelView, "did-fail-load");
    }
  );

  panelView.webContents.on("preload-error", (_event, preloadPath, error) => {
    appendStartupLog("overlay-panel-preload-error", {
      preloadPath,
      message: error.message,
      stack: error.stack ?? ""
    });
    scheduleOverlayPanelRecovery(parent, panelView, "preload-error");
  });

  panelView.webContents.on("render-process-gone", (_event, details) => {
    appendStartupLog("overlay-panel-render-process-gone", details);
    scheduleOverlayPanelRecovery(parent, panelView, "render-process-gone");
  });

  panelView.webContents.on("console-message", (details) => {
    if (details.level !== "warning" && details.level !== "error") {
      return;
    }

    appendStartupLog("overlay-panel-console-message", {
      level: details.level,
      message: details.message,
      lineNumber: details.lineNumber,
      sourceId: details.sourceId
    });
  });

  void panelView.webContents.loadFile(path.join(APP_ROOT, "renderer", "panel.html")).catch((error) => {
    appendStartupLog("overlay-panel-load-rejected", {
      message: error instanceof Error ? error.message : String(error)
    });
    scheduleOverlayPanelRecovery(parent, panelView, "load-rejected");
  });

  return panelView;
}

function ensureOverlayPanelView(parent: StickyBrowserWindow): WebContentsView {
  if (!overlayPanelView || overlayPanelView.webContents.isDestroyed()) {
    if (overlayPanelView) {
      discardOverlayPanelView(parent, overlayPanelView);
    }
    return createOverlayPanelView(parent);
  }

  return overlayPanelView;
}

function openOverlayPanel(window: StickyBrowserWindow, payload: OverlayPanelOpenPayload): OverlayPanelStatePayload {
  if (overlayPanelRecoveryTimer) {
    clearTimeout(overlayPanelRecoveryTimer);
    overlayPanelRecoveryTimer = null;
    if (overlayPanelView) {
      discardOverlayPanelView(window, overlayPanelView);
    }
  }

  const panelView = ensureOverlayPanelView(window);
  clearOverlayPanelAckTimer();
  overlayPanelRecoveryAttempts = 0;
  overlayPanelRevision += 1;
  overlayPanelRenderedRevision = 0;
  overlayPanelKind = payload.kind;
  overlayPanelPendingPayload = {
    ...payload,
    revision: overlayPanelRevision
  };

  stageOverlayPanelViewForPaint(window, payload.kind);
  sendOverlayPanelPayloadIfReady(window, panelView);
  scheduleOverlayPanelAckWatchdog(window, overlayPanelRevision);
  return sendOverlayPanelState(window, payload.kind);
}

function getReaderViewOrThrow(window: StickyBrowserWindow): WebContentsView {
  if (
    !window.readerView
    || window.readerView.webContents.isDestroyed()
    || window.readerFailedGeneration === window.readerGeneration
  ) {
    throw new Error("No active reader view");
  }

  return window.readerView;
}

function getReaderWebContentsOrThrow(window: StickyBrowserWindow): WebContents {
  return getReaderViewOrThrow(window).webContents;
}

function canReaderGoBack(contents: WebContents | null | undefined): boolean {
  return contents?.navigationHistory.canGoBack() ?? false;
}

function canReaderGoForward(contents: WebContents | null | undefined): boolean {
  return contents?.navigationHistory.canGoForward() ?? false;
}

function isAbortedNavigationFailure(errorCode: number, errorDescription: string): boolean {
  return errorCode === -3 || /aborted/i.test(String(errorDescription || ""));
}

function isAbortedNavigationError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }

  const candidate = error as { code?: string; errno?: number; message?: string };
  const message = String(candidate.message || "");
  const isReleaseVerifyFailure = IS_RELEASE_VERIFY && (candidate.code === "ERR_FAILED" || candidate.errno === -2);
  return (
    isReleaseVerifyFailure ||
    candidate.code === "ERR_ABORTED" ||
    candidate.errno === -3 ||
    message.includes("ERR_ABORTED") ||
    message.includes("(-3) loading")
  );
}

function getReaderViewUrl(view: WebContentsView | null | undefined): string {
  if (!view || view.webContents.isDestroyed()) {
    return "";
  }

  try {
    return view.webContents.getURL();
  } catch {
    return "";
  }
}

function getReaderSnapshot(window: StickyBrowserWindow): Omit<ReaderEventPayload, "type" | "errorCode" | "errorDescription"> {
  const contents = window.readerView && !window.readerView.webContents.isDestroyed()
    ? window.readerView.webContents
    : null;
  let url = window.readerDesiredUrl ?? "";
  let title = "";
  let canGoBack = false;
  let canGoForward = false;

  if (contents) {
    try {
      url = contents.getURL() || url;
      title = contents.getTitle();
      canGoBack = canReaderGoBack(contents);
      canGoForward = canReaderGoForward(contents);
    } catch {
      // A renderer can disappear between the identity check and the snapshot.
    }
  }

  return {
    url,
    title,
    canGoBack,
    canGoForward,
    loading: Boolean(window.readerLoading)
  };
}

function sendReaderEvent(
  window: StickyBrowserWindow,
  type: ReaderEventType,
  extra: Partial<Pick<ReaderEventPayload, "url" | "errorCode" | "errorDescription">> = {}
): void {
  if (window.isDestroyed()) {
    return;
  }

  const payload: ReaderEventPayload = {
    type,
    ...getReaderSnapshot(window),
    ...extra
  };

  if (shouldLogReaderUrl(payload.url) || type === "did-fail-load") {
    appendReaderLog(type, {
      url: payload.url,
      title: payload.title,
      loading: payload.loading,
      canGoBack: payload.canGoBack,
      canGoForward: payload.canGoForward,
      errorCode: payload.errorCode,
      errorDescription: payload.errorDescription
    });
  }

  window.webContents.send("reader:event", payload);
}

function normalizeReaderBounds(bounds: Rectangle): Rectangle {
  return {
    x: Math.max(0, Math.round(bounds.x)),
    y: Math.max(0, Math.round(bounds.y)),
    width: Math.max(0, Math.round(bounds.width)),
    height: Math.max(0, Math.round(bounds.height))
  };
}

function isCurrentReaderView(
  window: StickyBrowserWindow,
  view: WebContentsView,
  generation: number
): boolean {
  return (
    !window.isDestroyed()
    && !window.readerRecoveryStopped
    && window.readerView === view
    && window.readerGeneration === generation
  );
}

function isUsableReaderView(
  window: StickyBrowserWindow,
  view: WebContentsView,
  generation: number
): boolean {
  return (
    isCurrentReaderView(window, view, generation)
    && window.readerFailedGeneration !== generation
    && !view.webContents.isDestroyed()
  );
}

function clearReaderRecoveryTimer(window: StickyBrowserWindow): void {
  if (!window.readerRecoveryTimer) {
    return;
  }

  clearTimeout(window.readerRecoveryTimer);
  window.readerRecoveryTimer = null;
}

function restoreOverlayPanelTopmost(parent: StickyBrowserWindow): void {
  const panelView = overlayPanelView;
  if (
    !panelView
    || panelView.webContents.isDestroyed()
    || parent.overlayPanelView !== panelView
    || parent.isDestroyed()
  ) {
    return;
  }

  try {
    parent.contentView.removeChildView(panelView);
    parent.contentView.addChildView(panelView);
  } catch {
    return;
  }

  if (overlayPanelKind) {
    positionOverlayPanelView(parent, overlayPanelKind);
  } else {
    panelView.setVisible(false);
  }
}

function discardReaderView(parent: StickyBrowserWindow, view: WebContentsView): void {
  if (parent.readerView === view) {
    parent.readerView = null;
  }

  try {
    view.setVisible(false);
    parent.contentView.removeChildView(view);
  } catch {
    // The parent may already be closing.
  }

  if (!view.webContents.isDestroyed()) {
    view.webContents.close();
  }
}

function applyReaderBackground(readerView: WebContentsView | null): void {
  if (!readerView || readerView.webContents.isDestroyed()) {
    return;
  }

  try {
    readerView.setBackgroundColor(readerBackdropTransparent ? "#00000000" : "#ffffff");
  } catch {
    // The view may be closing.
  }
}

function setReaderBounds(window: StickyBrowserWindow, bounds: Rectangle): void {
  const nextBounds = normalizeReaderBounds(bounds);
  window.readerBounds = nextBounds;

  if (!window.readerView) {
    return;
  }

  window.readerView.setBounds(nextBounds);
  if (window === mainWindow) {
    stealth.syncReaderBackdrop();
  }
  window.readerView.setVisible(
    !window.readerRecovering
    && !window.readerRecoveryStopped
    && Boolean(window.readerVisible)
    && nextBounds.width > 0
    && nextBounds.height > 0
  );
}

function setReaderVisibility(window: StickyBrowserWindow, visible: boolean): void {
  window.readerVisible = visible;

  if (!window.readerView) {
    return;
  }

  const bounds = window.readerBounds ?? createDefaultReaderBounds();
  window.readerView.setVisible(
    !window.readerRecovering
    && !window.readerRecoveryStopped
    && visible
    && bounds.width > 0
    && bounds.height > 0
  );
}

function finishReaderRecovery(
  window: StickyBrowserWindow,
  view: WebContentsView,
  generation: number,
  reason: string
): void {
  if (!isUsableReaderView(window, view, generation)) {
    return;
  }

  clearReaderRecoveryTimer(window);
  window.readerRecovering = false;
  window.readerRecoveryInProgress = false;
  window.readerRecoveryAttempts = 0;
  window.readerFailedGeneration = null;
  window.readerLoading = false;
  setReaderBounds(window, window.readerBounds ?? createDefaultReaderBounds());
  restoreOverlayPanelTopmost(window);
  appendStartupLog("reader-recovery-complete", {
    generation,
    reason,
    url: getReaderViewUrl(view)
  });
}

function scheduleReaderRecovery(
  window: StickyBrowserWindow,
  view: WebContentsView,
  generation: number,
  reason: string
): void {
  if (!isCurrentReaderView(window, view, generation)) {
    return;
  }

  const currentUrl = getReaderViewUrl(view);
  if (currentUrl && currentUrl !== "about:blank") {
    window.readerDesiredUrl = currentUrl;
  }

  window.readerFailedGeneration = generation;
  window.readerRecovering = true;
  try {
    view.setVisible(false);
  } catch {
    // The renderer may already have destroyed its native surface.
  }

  if (window.readerRecoveryTimer || window.readerRecoveryInProgress) {
    return;
  }

  const attempts = window.readerRecoveryAttempts ?? 0;
  if (attempts >= READER_MAX_RECOVERY_ATTEMPTS) {
    const failedUrl = window.readerDesiredUrl ?? "";
    window.readerLoading = false;
    window.readerRecovering = false;
    window.readerRecoveryInProgress = false;
    discardReaderView(window, view);
    restoreOverlayPanelTopmost(window);
    appendStartupLog("reader-recovery-exhausted", {
      generation,
      reason,
      attempts,
      url: failedUrl
    });
    sendReaderEvent(window, "did-fail-load", {
      url: failedUrl,
      errorCode: -2,
      errorDescription: `Reader renderer recovery exhausted after ${attempts} attempts (${reason})`
    });
    return;
  }

  const attempt = attempts + 1;
  window.readerRecoveryAttempts = attempt;
  const retryDelay = READER_RECOVERY_BASE_DELAY_MS * (2 ** (attempt - 1));
  appendStartupLog("reader-recovery-scheduled", {
    generation,
    reason,
    attempt,
    retryDelay,
    url: window.readerDesiredUrl ?? ""
  });

  window.readerRecoveryTimer = setTimeout(() => {
    window.readerRecoveryTimer = null;
    if (!isCurrentReaderView(window, view, generation)) {
      return;
    }

    window.readerRecoveryInProgress = true;

    let replacement: WebContentsView;
    try {
      replacement = createReaderView(window, true);
    } catch (error) {
      window.readerRecoveryInProgress = false;
      appendStartupLog("reader-recovery-create-failed", {
        generation,
        attempt,
        message: error instanceof Error ? error.message : String(error)
      });

      const failedView = window.readerView;
      if (failedView && failedView !== view) {
        discardReaderView(window, view);
      }
      if (failedView) {
        scheduleReaderRecovery(
          window,
          failedView,
          window.readerGeneration ?? generation,
          "create-failed"
        );
      }
      return;
    }

    discardReaderView(window, view);
    window.readerRecoveryInProgress = false;
    const replacementGeneration = window.readerGeneration ?? 0;
    const targetUrl = window.readerDesiredUrl?.trim() ?? "";
    if (!targetUrl || targetUrl === "about:blank") {
      finishReaderRecovery(window, replacement, replacementGeneration, "empty-reader");
      return;
    }

    void replacement.webContents.loadURL(targetUrl).catch((error) => {
      if (
        isAbortedNavigationError(error)
        || !isCurrentReaderView(window, replacement, replacementGeneration)
      ) {
        return;
      }

      appendStartupLog("reader-recovery-load-rejected", {
        generation: replacementGeneration,
        attempt,
        url: targetUrl,
        message: error instanceof Error ? error.message : String(error)
      });
      if (replacement.webContents.isDestroyed()) {
        scheduleReaderRecovery(
          window,
          replacement,
          replacementGeneration,
          "recovery-load-destroyed"
        );
      }
    });
  }, retryDelay);
}

function createReaderView(window: StickyBrowserWindow, recovering = false): WebContentsView {
  const readerView = new WebContentsView({
    webPreferences: {
      partition: READER_PARTITION,
      preload: path.join(APP_ROOT, "renderer", "reader-preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false
    }
  });
  const generation = (window.readerGeneration ?? 0) + 1;

  window.readerGeneration = generation;
  window.readerView = readerView;
  applyReaderBackground(readerView);
  window.readerLoading = recovering && Boolean(window.readerDesiredUrl);
  window.readerBounds ??= createDefaultReaderBounds();
  window.readerVisible ??= false;
  window.readerDesiredUrl ??= "";
  window.readerRecovering = recovering;
  setReaderBounds(window, window.readerBounds);

  readerView.webContents.setWindowOpenHandler(({ url }) => {
    if (isUsableReaderView(window, readerView, generation)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  readerView.webContents.on("dom-ready", () => {
    if (!isUsableReaderView(window, readerView, generation)) {
      return;
    }
    // User-origin CSS outranks the site's !important rules. It stays inert until the reader
    // preload marks the page with data-sticky-backdrop.
    readerView.webContents.insertCSS(STEALTH_READER_BACKDROP_CSS, { cssOrigin: "user" }).catch((error: unknown) => {
      appendStartupLog("stealth-reader-css-failed", {
        message: error instanceof Error ? error.message : String(error)
      });
    });
    sendReaderEvent(window, "dom-ready");
  });

  readerView.webContents.on("did-start-navigation", (details) => {
    if (
      !isUsableReaderView(window, readerView, generation)
      || !details.isMainFrame
      || details.isSameDocument
    ) {
      return;
    }

    window.readerDesiredUrl = details.url;
    window.readerLoading = true;
    sendReaderEvent(window, "did-start-loading", { url: details.url });
  });

  // Generic did-stop-loading also fires for late subresources and SPA work.
  // Only the main-frame load should finish the blocking reader transition.
  readerView.webContents.on("did-finish-load", () => {
    if (!isUsableReaderView(window, readerView, generation)) {
      return;
    }

    if (window.readerRecovering) {
      finishReaderRecovery(window, readerView, generation, "did-finish-load");
    } else {
      window.readerLoading = false;
    }
    sendReaderEvent(window, "did-stop-loading");
  });

  readerView.webContents.on("did-navigate", () => {
    if (!isUsableReaderView(window, readerView, generation)) {
      return;
    }

    window.readerDesiredUrl = getReaderViewUrl(readerView) || window.readerDesiredUrl;
    sendReaderEvent(window, "did-navigate");
  });

  readerView.webContents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
    if (!isUsableReaderView(window, readerView, generation) || !isMainFrame) {
      return;
    }

    window.readerDesiredUrl = url || window.readerDesiredUrl;
    sendReaderEvent(window, "did-navigate-in-page");
  });

  readerView.webContents.on("page-title-updated", () => {
    if (!isUsableReaderView(window, readerView, generation)) {
      return;
    }
    sendReaderEvent(window, "page-title-updated");
  });

  readerView.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (
      !isUsableReaderView(window, readerView, generation)
      || !isMainFrame
      || isAbortedNavigationFailure(errorCode, errorDescription)
    ) {
      return;
    }

    window.readerLoading = false;
    if (window.readerRecovering) {
      finishReaderRecovery(window, readerView, generation, "did-fail-load");
    }
    sendReaderEvent(window, "did-fail-load", { url: validatedURL, errorCode, errorDescription });
  });

  readerView.webContents.on("render-process-gone", (_event, details) => {
    if (!isCurrentReaderView(window, readerView, generation)) {
      return;
    }

    appendStartupLog("reader-render-process-gone", {
      generation,
      ...details
    });
    scheduleReaderRecovery(window, readerView, generation, "render-process-gone");
  });

  readerView.webContents.on("preload-error", (_event, preloadPath, error) => {
    if (!isCurrentReaderView(window, readerView, generation)) {
      return;
    }

    appendStartupLog("reader-preload-error", {
      generation,
      preloadPath,
      message: error.message,
      stack: error.stack ?? ""
    });
    scheduleReaderRecovery(window, readerView, generation, "preload-error");
  });

  window.contentView.addChildView(readerView);
  restoreOverlayPanelTopmost(window);
  return readerView;
}

function createWindow(): StickyBrowserWindow {
  const window = asStickyWindow(
    new BrowserWindow({
      width: DEFAULT_WINDOW_WIDTH,
      height: DEFAULT_WINDOW_HEIGHT,
      minWidth: MIN_WINDOW_WIDTH,
      minHeight: MIN_WINDOW_HEIGHT,
      autoHideMenuBar: true,
      frame: false,
      show: false,
      titleBarStyle: "hidden",
      maximizable: false,
      fullscreenable: false,
      backgroundColor: DEFAULT_PAPER_COLOR,
      icon: APP_ICON_PATH,
      roundedCorners: true,
      // Without the thick frame Windows draws no drop shadow or 1px border around the memo.
      // Camouflage needs that: the shadow is what gives the window away on a plain backdrop,
      // and Windows only lets it be turned off when the window is created. Resizing still works
      // from the window's inner edge.
      thickFrame: false,
      title: DEFAULT_WINDOW_TITLE,
      webPreferences: {
        preload: path.join(APP_ROOT, "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        spellcheck: false,
        backgroundThrottling: false
      }
    })
  );

  window.rendererReady = false;
  window.startupTimer = setTimeout(() => {
    if (window.isDestroyed() || window.rendererReady) {
      return;
    }

    appendStartupLog("renderer-ready-timeout", { timeoutMs: STARTUP_TIMEOUT_MS });
    void window.webContents.executeJavaScript(`
      (() => {
        const cover = document.querySelector("#stage-cover");
        const placeholder = document.querySelector("#stage-placeholder");
        const title = document.querySelector("#stage-placeholder h2");
        const body = document.querySelector("#stage-placeholder .muted");
        cover?.classList.add("is-hidden");
        placeholder?.classList.remove("is-hidden");
        body?.classList.remove("is-hidden");
        if (title) title.textContent = "Startup recovery needed";
        if (body) body.textContent = "Close the app and start it again. Details were saved to the startup log.";
        return true;
      })()
    `, false).catch((error) => {
      appendStartupLog("startup-fallback-injection-failed", {
        message: error instanceof Error ? error.message : String(error)
      });
    }).finally(() => {
      if (!IS_RELEASE_VERIFY && !window.isDestroyed()) {
        window.show();
      }
    });
  }, STARTUP_TIMEOUT_MS);

  createReaderView(window);
  createOverlayPanelView(window);
  void window.loadFile(path.join(APP_ROOT, "renderer", "index.html")).catch((error) => {
    appendStartupLog("shell-load-rejected", {
      message: error instanceof Error ? error.message : String(error)
    });
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });

  // Pinned on top last time: pin again before the window first shows.
  if (readWindowPrefs().alwaysOnTop) {
    window.setAlwaysOnTop(true, "floating");
  }
  window.stickyState = createDefaultStickyState(window);

  // The shell keeps its own <title>; the window title is only changed by the disguise screen.
  window.on("page-title-updated", (event) => {
    event.preventDefault();
  });

  window.once("ready-to-show", () => {
    appendStartupLog("ready-to-show", { rendererReady: Boolean(window.rendererReady) });
  });

  window.webContents.on("did-finish-load", () => {
    sendWindowState(window);
    appendStartupLog("shell-did-finish-load", { url: window.webContents.getURL() });
  });

  window.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || isAbortedNavigationFailure(errorCode, errorDescription)) {
      return;
    }

    appendStartupLog("shell-did-fail-load", {
      errorCode,
      errorDescription,
      validatedURL
    });
  });

  window.webContents.on("preload-error", (_event, preloadPath, error) => {
    appendStartupLog("shell-preload-error", {
      preloadPath,
      message: error.message,
      stack: error.stack ?? ""
    });
  });

  window.webContents.on("render-process-gone", (_event, details) => {
    appendStartupLog("shell-render-process-gone", details);
  });

  window.webContents.on("console-message", (details) => {
    if (details.level !== "warning" && details.level !== "error") {
      return;
    }

    appendStartupLog("shell-console-message", {
      level: details.level,
      message: details.message,
      lineNumber: details.lineNumber,
      sourceId: details.sourceId
    });
  });

  window.on("focus", () => {
    registerWindowShortcuts(window);
  });

  window.on("blur", () => {
    unregisterWindowShortcuts();
  });

  window.on("resize", () => {
    if (overlayPanelKind) {
      positionOverlayPanelView(window, overlayPanelKind);
    }
  });

  window.on("close", () => {
    if (window.startupTimer) {
      clearTimeout(window.startupTimer);
      window.startupTimer = null;
    }
    unregisterWindowShortcuts();
    flushReaderSession();
    window.readerRecoveryStopped = true;
    window.readerGeneration = (window.readerGeneration ?? 0) + 1;
    window.readerRecoveryInProgress = false;
    window.readerRecovering = false;
    clearReaderRecoveryTimer(window);
    clearOverlayPanelAckTimer();
    if (overlayPanelRecoveryTimer) {
      clearTimeout(overlayPanelRecoveryTimer);
      overlayPanelRecoveryTimer = null;
    }
    if (window.readerView) {
      discardReaderView(window, window.readerView);
    }
    if (window.overlayPanelView) {
      discardOverlayPanelView(window, window.overlayPanelView);
    }
  });

  window.on("closed", () => {
    if (mainWindow === window) {
      mainWindow = null;
    }

    window.readerView = null;
    window.readerRecoveryTimer = null;
    window.overlayPanelView = null;
    overlayPanelView = null;
    overlayPanelReady = false;
    overlayPanelKind = "";
    overlayPanelPendingPayload = null;
  });

  mainWindow = window;
  stealth.attach(window);
  return window;
}

function getSenderWindowOrThrow(sender: WebContents): StickyBrowserWindow {
  const window = BrowserWindow.fromWebContents(sender);
  if (!window) {
    throw new Error("No sender window");
  }

  return asStickyWindow(window);
}

function sendWindowState(window: StickyBrowserWindow): void {
  const payload: WindowStateSnapshot = {
    collapsed: Boolean(window.stickyState?.collapsed),
    alwaysOnTop: Boolean(window.isAlwaysOnTop())
  };

  window.webContents.send("window:state", payload);
}

function toggleCollapsed(window: StickyBrowserWindow): WindowStateSnapshot {
  if (!window.stickyState) {
    window.stickyState = createDefaultStickyState(window);
  }

  if (!window.stickyState.collapsed) {
    if (overlayPanelKind) {
      closeOverlayPanel(window);
    }
    if (window.isMaximized()) {
      window.unmaximize();
    }

    window.stickyState.normalBounds = window.getBounds();
    window.stickyState.collapsed = true;
    window.setResizable(false);
    window.setMinimumSize(320, COLLAPSED_HEIGHT);

    const { x, y, width } = window.stickyState.normalBounds;
    window.setBounds({ x, y, width, height: COLLAPSED_HEIGHT }, true);
    sendWindowState(window);
    return { collapsed: true, alwaysOnTop: window.isAlwaysOnTop() };
  }

  const fallbackBounds: Rectangle = {
    x: window.getBounds().x,
    y: window.getBounds().y,
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT
  };

  const nextBounds = window.stickyState.normalBounds ?? fallbackBounds;
  window.stickyState.collapsed = false;
  window.setResizable(true);
  window.setMinimumSize(MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT);
  window.setBounds(nextBounds, true);
  sendWindowState(window);
  return { collapsed: false, alwaysOnTop: window.isAlwaysOnTop() };
}

function toggleAlwaysOnTop(window: StickyBrowserWindow): WindowStateSnapshot {
  const nextValue = !window.isAlwaysOnTop();
  window.setAlwaysOnTop(nextValue, nextValue ? "floating" : "normal");
  writeWindowPrefs({ alwaysOnTop: nextValue });
  sendWindowState(window);
  return { collapsed: Boolean(window.stickyState?.collapsed), alwaysOnTop: nextValue };
}

function registerWindowShortcuts(window: StickyBrowserWindow): void {
  unregisterWindowShortcuts();

  WINDOW_SHORTCUTS.forEach(({ accelerator, command }) => {
    globalShortcut.register(accelerator, () => {
      if (!window || window.isDestroyed()) {
        return;
      }

      window.webContents.send("shortcut:command", command);
    });
  });
}

function unregisterWindowShortcuts(): void {
  WINDOW_SHORTCUTS.forEach(({ accelerator }) => {
    if (globalShortcut.isRegistered(accelerator)) {
      globalShortcut.unregister(accelerator);
    }
  });
}

function flushReaderSession(): void {
  try {
    const readerSession = session.fromPartition(READER_PARTITION);
    void readerSession.flushStorageData();
    void readerSession.cookies.flushStore();
  } catch (error) {
    console.error(error);
  }
}

function isWindowPositionPayload(value: unknown): value is WindowPositionPayload {
  if (!value || typeof value !== "object") {
    return false;
  }

  const payload = value as Partial<WindowPositionPayload>;
  return typeof payload.x === "number" && typeof payload.y === "number";
}

function isReaderBoundsPayload(value: unknown): value is ReaderBoundsPayload {
  if (!value || typeof value !== "object") {
    return false;
  }

  const payload = value as Partial<ReaderBoundsPayload>;
  return (
    typeof payload.x === "number" &&
    typeof payload.y === "number" &&
    typeof payload.width === "number" &&
    typeof payload.height === "number"
  );
}

function isRendererReadyPayload(value: unknown): value is RendererReadyPayload {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<RendererReadyPayload>;
  return (
    Number.isFinite(candidate.shellElementCount)
    && Number.isFinite(candidate.stageWidth)
    && Number.isFinite(candidate.stageHeight)
    && Number(candidate.shellElementCount) >= 3
    && Number(candidate.stageWidth) > 0
    && Number(candidate.stageHeight) > 0
  );
}

function isOverlayPanelSettings(value: unknown): value is OverlayPanelSettings {
  if (!value || typeof value !== "object") {
    return false;
  }

  const payload = value as Partial<OverlayPanelSettings>;
  return (
    typeof payload.fontSize === "number" &&
    typeof payload.lineHeight === "number" &&
    typeof payload.letterSpacing === "number" &&
    typeof payload.fontFamilyPreset === "string"
  );
}

function isOverlayPanelRenderedPayload(value: unknown): value is OverlayPanelRenderedPayload {
  if (!value || typeof value !== "object") {
    return false;
  }

  const payload = value as Partial<OverlayPanelRenderedPayload>;
  return Number.isInteger(payload.revision) && Number(payload.revision) > 0;
}

function isOverlayPanelSettingsUpdatePayload(value: unknown): value is OverlayPanelSettingsUpdatePayload {
  if (!value || typeof value !== "object") {
    return false;
  }

  const payload = value as Partial<OverlayPanelSettingsUpdatePayload>;
  return (
    Number.isInteger(payload.revision)
    && Number(payload.revision) > 0
    && isOverlayPanelSettings(payload.settings)
  );
}

function isOverlayPanelOpenPayload(value: unknown): value is OverlayPanelOpenPayload {
  if (!value || typeof value !== "object") {
    return false;
  }

  const payload = value as Partial<OverlayPanelOpenPayload>;
  return (
    (payload.kind === "settings" || payload.kind === "help") &&
    isOverlayPanelSettings(payload.settings)
  );
}

function isOverlayPanelStealthUpdatePayload(value: unknown): value is OverlayPanelStealthUpdatePayload {
  if (!value || typeof value !== "object") {
    return false;
  }

  const payload = value as Partial<OverlayPanelStealthUpdatePayload>;
  return (
    Number.isInteger(payload.revision)
    && Number(payload.revision) > 0
    && Boolean(payload.stealth)
    && typeof payload.stealth === "object"
  );
}

function handleGetStartupStatus(): StartupStatus {
  return { ...startupStatus };
}

function handleRendererReady(event: IpcMainEvent, value: unknown): void {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || !isRendererReadyPayload(value)) {
    appendStartupLog("renderer-ready-invalid", { value });
    return;
  }

  const stickyWindow = asStickyWindow(window);
  if (stickyWindow.rendererReady) {
    return;
  }

  stickyWindow.rendererReady = true;
  if (stickyWindow.startupTimer) {
    clearTimeout(stickyWindow.startupTimer);
    stickyWindow.startupTimer = null;
  }

  appendStartupLog("renderer-ready", {
    value,
    readerBounds: stickyWindow.readerBounds,
    softwareRendering: startupStatus.softwareRendering
  });

  if (!IS_RELEASE_VERIFY) {
    stickyWindow.show();
    return;
  }

  void writeReleaseVerifyFile(stickyWindow, value).then(() => {
    setTimeout(() => {
      if (!stickyWindow.isDestroyed()) {
        stickyWindow.close();
      }
    }, 250);
  }).catch((error) => {
    appendStartupLog("release-verify-write-failed", {
      message: error instanceof Error ? error.message : String(error)
    });
    app.exit(1);
  });
}

function handleMinimizeWindow(event: IpcMainEvent): void {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (window) {
    window.minimize();
  }
}

function handleToggleMaximize(event: IpcMainEvent): void {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window) {
    return;
  }

  if (window.isMaximized()) {
    window.unmaximize();
    return;
  }

  window.maximize();
}

function handleCloseWindow(event: IpcMainEvent): void {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (window) {
    window.close();
  }
}

function handleSetWindowPosition(event: IpcMainEvent, value: unknown): void {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || !isWindowPositionPayload(value)) {
    return;
  }

  window.setPosition(Math.round(value.x), Math.round(value.y), true);
}

async function handleSnapWindowPosition(event: IpcMainInvokeEvent, value: unknown): Promise<Rectangle | null> {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || !isWindowPositionPayload(value)) {
    appendSnapLog("snap-window-invalid-payload", { hasWindow: Boolean(window), value });
    return null;
  }

  try {
    const currentBounds = window.getBounds();
    const snappedBounds = await getSnappedBounds(window, value);
    window.setPosition(snappedBounds.x, snappedBounds.y, true);
    const finalBounds = window.getBounds();
    appendSnapLog("snap-window-position", {
      requested: value,
      currentBounds,
      snappedBounds,
      finalBounds
    });
    return finalBounds;
  } catch (error) {
    appendSnapLog("snap-window-error", {
      requested: value,
      message: error instanceof Error ? error.message : String(error)
    });
    return window.getBounds();
  }
}

function handleSetReaderBounds(event: IpcMainEvent, value: unknown): void {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || !isReaderBoundsPayload(value)) {
    return;
  }

  setReaderBounds(asStickyWindow(window), value);
}

function handleSetReaderVisibility(event: IpcMainEvent, value: unknown): void {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || typeof value !== "boolean") {
    return;
  }

  setReaderVisibility(asStickyWindow(window), value);
}

function isCurrentOverlayPanelSender(event: IpcMainEvent): boolean {
  return Boolean(
    overlayPanelView
    && !overlayPanelView.webContents.isDestroyed()
    && overlayPanelView.webContents === event.sender
  );
}

function handleOverlayRendered(event: IpcMainEvent, value: unknown): void {
  if (
    !mainWindow
    || mainWindow.isDestroyed()
    || !isCurrentOverlayPanelSender(event)
    || !isOverlayPanelRenderedPayload(value)
    || !overlayPanelKind
    || value.revision !== overlayPanelRevision
    || overlayPanelPendingPayload?.revision !== value.revision
  ) {
    return;
  }

  clearOverlayPanelAckTimer();
  overlayPanelRecoveryAttempts = 0;
  overlayPanelRenderedRevision = value.revision;
  positionOverlayPanelView(mainWindow, overlayPanelKind);
  if (overlayPanelView && !overlayPanelView.webContents.isDestroyed()) {
    overlayPanelView.webContents.focus();
  }
  appendStartupLog("overlay-panel-rendered", {
    revision: value.revision,
    kind: overlayPanelKind
  });
}

function handleOverlayRequestClose(event: IpcMainEvent, value: unknown): void {
  if (
    !mainWindow
    || mainWindow.isDestroyed()
    || !isCurrentOverlayPanelSender(event)
    || !isOverlayPanelRenderedPayload(value)
    || value.revision !== overlayPanelRevision
  ) {
    return;
  }

  closeOverlayPanel(mainWindow);
}

function handleOverlayUpdateSettings(event: IpcMainEvent, value: unknown): void {
  if (
    !mainWindow
    || mainWindow.isDestroyed()
    || !isCurrentOverlayPanelSender(event)
    || !isOverlayPanelSettingsUpdatePayload(value)
    || value.revision !== overlayPanelRevision
  ) {
    return;
  }

  mainWindow.webContents.send("overlay:settings-update", value.settings);
}

function handleOverlayUpdateStealth(event: IpcMainEvent, value: unknown): void {
  if (
    !mainWindow
    || mainWindow.isDestroyed()
    || !isCurrentOverlayPanelSender(event)
    || !isOverlayPanelStealthUpdatePayload(value)
    || value.revision !== overlayPanelRevision
  ) {
    return;
  }

  mainWindow.webContents.send("overlay:stealth-update", normalizeStealthSettings(value.stealth));
}

function handleOverlayOpen(event: IpcMainInvokeEvent, value: unknown): OverlayPanelStatePayload {
  const window = getSenderWindowOrThrow(event.sender);
  if (!isOverlayPanelOpenPayload(value)) {
    return sendOverlayPanelState(window, overlayPanelKind);
  }

  return openOverlayPanel(window, {
    ...value,
    stealth: normalizeStealthSettings(value.stealth)
  });
}

function isMainShellSender(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents === event.sender);
}

function isMainReaderSender(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const readerView = mainWindow && !mainWindow.isDestroyed() ? mainWindow.readerView : null;
  return Boolean(readerView && !readerView.webContents.isDestroyed() && readerView.webContents === event.sender);
}

function handleReadingReport(event: IpcMainEvent, value: unknown): void {
  if (!isMainReaderSender(event)) {
    return;
  }

  const record = readingPositions.set(value);
  if (record && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("reading:position", record);
  }
}

function handleReadingGet(event: IpcMainInvokeEvent, url: unknown): ReadingPositionRecord | null {
  if (!isMainReaderSender(event) || typeof url !== "string") {
    return null;
  }

  return readingPositions.get(url);
}

// The current page's position; with includeLatest, the most recent one when this page has none.
function handleReadingGetCurrent(event: IpcMainInvokeEvent, includeLatest: unknown): ReadingPositionRecord | null {
  if (!isMainShellSender(event)) {
    return null;
  }

  const readerView = mainWindow && !mainWindow.isDestroyed() ? mainWindow.readerView : null;
  const current = readerView && !readerView.webContents.isDestroyed()
    ? readingPositions.get(readerView.webContents.getURL())
    : null;
  return current ?? (includeLatest === true ? readingPositions.latest() : null);
}

function handleClipboardWriteText(event: IpcMainEvent, value: unknown): void {
  if (!isMainShellSender(event) || typeof value !== "string" || value.length > 2000) {
    return;
  }

  if (IS_STEALTH_VERIFY) {
    // Automated checks must not overwrite the clipboard of the person running them.
    appendStartupLog("verify-clipboard-write", { text: value });
    return;
  }
  // Since Electron 44 the clipboard follows the async W3C Clipboard API.
  clipboard.writeText(value).catch((error: unknown) => {
    appendStartupLog("clipboard-write-failed", {
      message: error instanceof Error ? error.message : String(error)
    });
  });
}

function handleStealthConfigure(event: IpcMainEvent, value: unknown): void {
  if (isMainShellSender(event)) {
    stealth.configure(value);
  }
}

function handleStealthSetMode(event: IpcMainEvent, value: unknown): void {
  if (!isMainShellSender(event)) {
    return;
  }

  stealth.setMode(value);
  if (value === "disguise" && mainWindow && !mainWindow.isDestroyed()) {
    // The hidden reader view may still hold keyboard focus; the disguise screen lives in the shell.
    mainWindow.webContents.focus();
  }
}

function handleStealthSetDisguiseWindow(event: IpcMainEvent, value: unknown): void {
  if (isMainShellSender(event)) {
    stealth.setDisguiseWindow(value);
  }
}

function handleStealthGetState(): StealthStatePayload {
  return stealth.getState();
}

function handleStealthGetPalette(event: IpcMainEvent): void {
  // Reader and panel preloads ask synchronously so the first paint already uses the palette.
  event.returnValue = stealth.getPalette();
}

function handleStealthGetBackdrop(event: IpcMainEvent): void {
  // The reader preload asks synchronously so a page loaded mid-camouflage paints right away.
  event.returnValue = isMainReaderSender(event) ? stealth.getReaderBackdrop() : null;
}

function handleStealthDebug(event: IpcMainEvent, value: unknown): void {
  if (!IS_STEALTH_VERIFY || !isMainShellSender(event) || !value || typeof value !== "object") {
    return;
  }

  const payload = value as { presence?: unknown; color?: unknown; backdrop?: unknown; sampler?: unknown };
  if ("backdrop" in payload) {
    stealth.debugBackdrop(payload.backdrop);
  }
  if ("sampler" in payload) {
    stealth.debugSampler(payload.sampler);
  }
  if (payload.presence === "inside" || payload.presence === "outside" || payload.presence === "real") {
    stealth.debugSetPresence(payload.presence === "real" ? null : payload.presence === "inside");
  }

  if (payload.color === null) {
    stealth.debugSampleColor(null);
  } else if (payload.color && typeof payload.color === "object") {
    const color = payload.color as { r?: unknown; g?: unknown; b?: unknown };
    const channels = [color.r, color.g, color.b].map((channel) => Number(channel));
    if (channels.every((channel) => Number.isInteger(channel) && channel >= 0 && channel <= 255)) {
      stealth.debugSampleColor({ r: channels[0], g: channels[1], b: channels[2] });
    }
  }
}

function handleOverlayClose(event: IpcMainInvokeEvent): OverlayPanelStatePayload {
  return closeOverlayPanel(getSenderWindowOrThrow(event.sender));
}

function handleToggleCollapsed(event: IpcMainInvokeEvent): WindowStateSnapshot {
  return toggleCollapsed(getSenderWindowOrThrow(event.sender));
}

function handleToggleAlwaysOnTop(event: IpcMainInvokeEvent): WindowStateSnapshot {
  return toggleAlwaysOnTop(getSenderWindowOrThrow(event.sender));
}

function handleGetWindowState(event: IpcMainInvokeEvent): WindowStateSnapshot {
  const window = getSenderWindowOrThrow(event.sender);
  return {
    collapsed: Boolean(window.stickyState?.collapsed),
    alwaysOnTop: Boolean(window.isAlwaysOnTop())
  };
}

function handleGetWindowBounds(event: IpcMainInvokeEvent): Rectangle {
  return getSenderWindowOrThrow(event.sender).getBounds();
}

function handleReaderNavigate(event: IpcMainEvent, url: unknown): void {
  if (typeof url !== "string" || !url.trim()) {
    return;
  }

  const window = getSenderWindowOrThrow(event.sender);
  const targetUrl = url.trim();
  const readerView = window.readerView;
  const generation = window.readerGeneration ?? 0;
  window.readerDesiredUrl = targetUrl;
  if (shouldLogReaderUrl(targetUrl)) {
    appendReaderLog("navigate-request", {
      url: targetUrl,
      currentUrl: getReaderViewUrl(readerView)
    });
  }
  if (
    IS_RELEASE_VERIFY
    || !readerView
    || readerView.webContents.isDestroyed()
    || window.readerFailedGeneration === generation
  ) {
    return;
  }

  void readerView.webContents.loadURL(targetUrl).catch((error) => {
    if (
      !isUsableReaderView(window, readerView, generation)
      || isAbortedNavigationError(error)
    ) {
      if (isAbortedNavigationError(error) && shouldLogReaderUrl(targetUrl)) {
        appendReaderLog("navigate-aborted", {
          url: targetUrl,
          message: error instanceof Error ? error.message : String(error)
        });
      }
      return;
    }

    window.readerLoading = false;
    appendReaderLog("navigate-error", {
      url: targetUrl,
      message: error instanceof Error ? error.message : String(error)
    });
    sendReaderEvent(window, "did-fail-load", {
      url: targetUrl,
      errorCode: -2,
      errorDescription: error instanceof Error ? error.message : String(error)
    });
    console.error(error);
  });
}

function handleReaderReload(event: IpcMainEvent): void {
  const window = getSenderWindowOrThrow(event.sender);
  const readerView = window.readerView;
  if (
    !readerView
    || readerView.webContents.isDestroyed()
    || window.readerFailedGeneration === window.readerGeneration
  ) {
    return;
  }
  readerView.webContents.reload();
}

function handleReaderGoBack(event: IpcMainEvent): void {
  const window = getSenderWindowOrThrow(event.sender);
  const readerView = window.readerView;
  if (
    !readerView
    || readerView.webContents.isDestroyed()
    || window.readerFailedGeneration === window.readerGeneration
  ) {
    return;
  }

  const readerContents = readerView.webContents;
  if (canReaderGoBack(readerContents)) {
    readerContents.goBack();
  }
}

function handleReaderGoForward(event: IpcMainEvent): void {
  const window = getSenderWindowOrThrow(event.sender);
  const readerView = window.readerView;
  if (
    !readerView
    || readerView.webContents.isDestroyed()
    || window.readerFailedGeneration === window.readerGeneration
  ) {
    return;
  }

  const readerContents = readerView.webContents;
  if (canReaderGoForward(readerContents)) {
    readerContents.goForward();
  }
}

async function handleReaderInsertCss(event: IpcMainInvokeEvent, css: unknown): Promise<string | null> {
  if (typeof css !== "string" || !css) {
    return null;
  }

  return getReaderWebContentsOrThrow(getSenderWindowOrThrow(event.sender)).insertCSS(css);
}

async function handleReaderRemoveInsertedCss(event: IpcMainInvokeEvent, key: unknown): Promise<void> {
  if (typeof key !== "string" || !key) {
    return;
  }

  await getReaderWebContentsOrThrow(getSenderWindowOrThrow(event.sender)).removeInsertedCSS(key);
}

async function handleReaderExecuteJavaScript(
  event: IpcMainInvokeEvent,
  code: unknown,
  userGesture: unknown
): Promise<unknown> {
  if (typeof code !== "string" || !code) {
    return null;
  }

  return getReaderWebContentsOrThrow(getSenderWindowOrThrow(event.sender)).executeJavaScript(code, Boolean(userGesture));
}

async function handleReaderCapturePreview(event: IpcMainInvokeEvent): Promise<string | null> {
  const window = getSenderWindowOrThrow(event.sender);
  const readerView = window.readerView;
  const generation = window.readerGeneration ?? 0;
  if (!readerView || !isUsableReaderView(window, readerView, generation)) {
    return null;
  }

  try {
    const image = await readerView.webContents.capturePage();
    if (
      image.isEmpty()
      || !isUsableReaderView(window, readerView, generation)
    ) {
      return null;
    }

    return image.toDataURL();
  } catch (error) {
    appendReaderLog("capture-preview-unavailable", {
      message: error instanceof Error ? error.message : String(error)
    });
    return null;
  }
}

async function handleReaderToggleDevTools(event: IpcMainInvokeEvent): Promise<boolean> {
  const readerContents = getReaderWebContentsOrThrow(getSenderWindowOrThrow(event.sender));
  if (readerContents.isDevToolsOpened()) {
    readerContents.closeDevTools();
    return false;
  }

  readerContents.openDevTools({ mode: "detach", activate: true });
  return true;
}

if (hasSingleInstanceLock) {
  app.on("second-instance", () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return;
    }

    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }

    mainWindow.focus();
  });
}

if (hasSingleInstanceLock) {
  app.whenReady().then(() => {
    ipcMain.on("app:renderer-ready", handleRendererReady);
    ipcMain.handle("app:get-startup-status", handleGetStartupStatus);
    ipcMain.on("window:minimize", handleMinimizeWindow);
    ipcMain.on("window:toggle-maximize", handleToggleMaximize);
    ipcMain.on("window:close", handleCloseWindow);
    ipcMain.on("window:set-position", handleSetWindowPosition);
    ipcMain.handle("window:snap-position", handleSnapWindowPosition);
    ipcMain.on("reader:set-bounds", handleSetReaderBounds);
    ipcMain.on("reader:set-visible", handleSetReaderVisibility);
    ipcMain.on("reader:navigate", handleReaderNavigate);
    ipcMain.on("reader:reload", handleReaderReload);
    ipcMain.on("reader:go-back", handleReaderGoBack);
    ipcMain.on("reader:go-forward", handleReaderGoForward);
    ipcMain.on("overlay:request-close", handleOverlayRequestClose);
    ipcMain.on("overlay:rendered", handleOverlayRendered);
    ipcMain.on("overlay:update-settings", handleOverlayUpdateSettings);
    ipcMain.on("overlay:update-stealth", handleOverlayUpdateStealth);
    ipcMain.on("stealth:configure", handleStealthConfigure);
    ipcMain.on("stealth:set-mode", handleStealthSetMode);
    ipcMain.on("stealth:set-disguise-window", handleStealthSetDisguiseWindow);
    ipcMain.on("stealth:get-palette", handleStealthGetPalette);
    ipcMain.on("stealth:get-backdrop", handleStealthGetBackdrop);
    ipcMain.on("stealth:debug", handleStealthDebug);
    ipcMain.handle("stealth:get-state", handleStealthGetState);
    ipcMain.on("reading:report", handleReadingReport);
    ipcMain.handle("reading:get", handleReadingGet);
    ipcMain.handle("reading:get-current", handleReadingGetCurrent);
    ipcMain.on("clipboard:write-text", handleClipboardWriteText);
    ipcMain.handle("window:toggle-collapsed", handleToggleCollapsed);
    ipcMain.handle("window:toggle-always-on-top", handleToggleAlwaysOnTop);
    ipcMain.handle("window:get-state", handleGetWindowState);
    ipcMain.handle("window:get-bounds", handleGetWindowBounds);
    ipcMain.handle("overlay:open", handleOverlayOpen);
    ipcMain.handle("overlay:close", handleOverlayClose);
    ipcMain.handle("reader:insert-css", handleReaderInsertCss);
    ipcMain.handle("reader:remove-inserted-css", handleReaderRemoveInsertedCss);
    ipcMain.handle("reader:execute-javascript", handleReaderExecuteJavaScript);
    ipcMain.handle("reader:capture-preview", handleReaderCapturePreview);
    ipcMain.handle("reader:toggle-devtools", handleReaderToggleDevTools);

    createWindow();
    writeDevInstanceFile();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });
}

app.on("before-quit", () => {
  readingPositions.flush();
  removeDevInstanceFile();
  unregisterWindowShortcuts();
  flushReaderSession();
});

app.on("window-all-closed", () => {
  removeDevInstanceFile();
  if (process.platform !== "darwin") {
    app.quit();
  }
});
