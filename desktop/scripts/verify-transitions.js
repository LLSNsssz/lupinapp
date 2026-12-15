"use strict";

const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");

const DESKTOP_ROOT = path.resolve(__dirname, "..");
// Since Electron 42 npm install no longer fetches the binary; require("electron") downloads it on first use.
const ELECTRON_PATH = require("electron");
const RUNTIME_ROOT = path.join(DESKTOP_ROOT, ".runtime-transition-verify", String(process.pid));
const FIXTURE_NAME = "release-reader-fixture.html";
const POSITIONAL_ARGUMENTS = process.argv.slice(2).filter((argument) => !argument.startsWith("--"));
const MODE_TOGGLE_COUNT = Number(POSITIONAL_ARGUMENTS[0] || "20");
const PANEL_CYCLE_COUNT = Number(POSITIONAL_ARGUMENTS[1] || "20");
const RUN_BURSTS = !process.argv.includes("--no-burst");
const CRASH_READER = process.argv.includes("--crash-reader");

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function waitUntil(check, label, timeoutMs = 12000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) {
        return value;
      }
    } catch (error) {
      lastError = error;
    }
    await delay(intervalMs);
  }

  const detail = lastError instanceof Error ? `: ${lastError.message}` : "";
  throw new Error(`Timed out waiting for ${label}${detail}`);
}

async function listTargets(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`);
  if (!response.ok) {
    throw new Error(`DevTools target request failed with ${response.status}`);
  }
  return response.json();
}

class CdpClient {
  constructor(url, target) {
    this.targetId = target.id;
    this.targetUrl = target.url;
    this.socket = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.opened = new Promise((resolve, reject) => {
      this.socket.addEventListener("open", resolve, { once: true });
      this.socket.addEventListener("error", () => reject(new Error("CDP socket failed to open")), { once: true });
    });
    this.socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (!message.id) {
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) {
        return;
      }
      this.pending.delete(message.id);
      if (message.error) {
        pending.reject(new Error(message.error.message || "CDP request failed"));
      } else {
        pending.resolve(message.result);
      }
    });
    this.socket.addEventListener("close", () => {
      for (const pending of this.pending.values()) {
        pending.reject(new Error("CDP socket closed"));
      }
      this.pending.clear();
    });
  }

  async call(method, params = {}) {
    await this.opened;
    const id = this.nextId++;
    const response = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    this.socket.send(JSON.stringify({ id, method, params }));
    return response;
  }

  async evaluate(expression) {
    const result = await this.call("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true
    });
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description
        || result.exceptionDetails.text
        || "Runtime evaluation failed";
      throw new Error(description);
    }
    return result.result?.value;
  }

  close() {
    try {
      this.socket.close();
    } catch {
      // The target may already have closed with the app.
    }
  }
}

async function connectTarget(port, predicate, label, timeoutMs = 12000) {
  const target = await waitUntil(async () => {
    const targets = await listTargets(port);
    return targets.find((candidate) => (
      candidate.type === "page"
      && candidate.webSocketDebuggerUrl
      && predicate(candidate)
    ));
  }, label, timeoutMs);
  const client = new CdpClient(target.webSocketDebuggerUrl, target);
  await client.call("Runtime.enable");
  return client;
}

function targetUrlsMatch(left, right) {
  try {
    return new URL(left).href === new URL(right).href;
  } catch {
    return left === right;
  }
}

async function getShellSnapshot(shell) {
  return shell.evaluate(`(() => ({
    enabled: state.simplifyEnabled,
    requested: requestedSimplifyEnabled,
    intentRevision: memoModeIntentRevision,
    appliedRevision: appliedMemoModeIntentRevision,
    transitionIdle: memoModeTransitionPromise === null,
    settingsIdle: settingsRefreshPromise === null,
    busy: document.querySelector("#toggle-simplify")?.hasAttribute("aria-busy") || false,
    loading: document.body.classList.contains("is-loading"),
    holdActive: isReaderVisualHoldActive(),
    coverHidden: document.querySelector("#stage-cover")?.classList.contains("is-hidden") || false,
    placeholderHidden: document.querySelector("#stage-placeholder")?.classList.contains("is-hidden") || false,
    panelKind: activeOverlayPanelKind
  }))()`);
}

async function getReaderSnapshot(reader) {
  return reader.evaluate(`(() => {
    const mask = document.querySelector("#sticky-reader-mask");
    const tracking = document.querySelector("#tracking-list");
    const maskStyle = mask ? getComputedStyle(mask) : null;
    const trackingStyle = tracking ? getComputedStyle(tracking) : null;
    return {
      ready: document.documentElement.getAttribute("data-sticky-reader-ready"),
      readyRevision: Number(document.documentElement.getAttribute("data-sticky-reader-ready-revision") || "0"),
      maskOpacity: maskStyle?.opacity || "",
      maskVisibility: maskStyle?.visibility || "",
      fixtureExecuted: window.__stickyReleaseFixtureExecuted === true,
      trackingHidden: Boolean(trackingStyle && (
        trackingStyle.display === "none"
        || trackingStyle.visibility === "hidden"
      ))
    };
  })()`);
}

function assertSettledShell(snapshot, label) {
  assert(snapshot.enabled === snapshot.requested, `${label}: final mode does not match the last request`);
  assert(snapshot.intentRevision === snapshot.appliedRevision, `${label}: intent revision was not drained`);
  assert(snapshot.transitionIdle, `${label}: mode transition is still running`);
  assert(snapshot.settingsIdle, `${label}: settings refresh is still running`);
  assert(!snapshot.busy, `${label}: MEMO button is still busy`);
  assert(!snapshot.loading, `${label}: loading cover is still active`);
  assert(!snapshot.holdActive, `${label}: visual hold leaked`);
  assert(snapshot.coverHidden, `${label}: stage cover is visible`);
  assert(snapshot.placeholderHidden, `${label}: stage placeholder is visible`);
}

function assertReader(snapshot, previousRevision, label) {
  assert(snapshot.ready === "1", `${label}: reader mask never became ready`);
  assert(snapshot.readyRevision >= previousRevision, `${label}: reader ready revision went backwards`);
  assert(snapshot.maskOpacity === "0", `${label}: reader mask opacity is not zero`);
  assert(snapshot.maskVisibility === "hidden", `${label}: reader mask is still visible`);
  assert(snapshot.fixtureExecuted, `${label}: fixture script did not execute`);
  assert(snapshot.trackingHidden, `${label}: non-visual script source became visible`);
}

function isExpectedCrashDisconnect(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (/method (?:was not|wasn't) found|unknown method/i.test(message)) {
    return false;
  }
  return /(?:crash|closed|disconnected|socket|target.*(?:gone|closed))/i.test(message);
}

async function crashReaderAndReconnect(port, reader, fixtureUrl) {
  const crashedTargetId = reader.targetId;
  assert(crashedTargetId, "Reader target has no CDP target id");

  try {
    await Promise.race([
      reader.call("Page.crash"),
      delay(5000).then(() => {
        throw new Error("Timed out waiting for Page.crash");
      })
    ]);
  } catch (error) {
    if (!isExpectedCrashDisconnect(error)) {
      throw error;
    }
  } finally {
    reader.close();
  }

  const replacement = await connectTarget(
    port,
    (target) => (
      target.id !== crashedTargetId
      && targetUrlsMatch(target.url, fixtureUrl)
    ),
    "replacement reader fixture target",
    20000
  );

  let lastSnapshot = null;
  try {
    assert(targetUrlsMatch(replacement.targetUrl, fixtureUrl), "Recovered reader loaded a different fixture URL");
    const snapshot = await waitUntil(async () => {
      const current = await getReaderSnapshot(replacement);
      lastSnapshot = current;
      return current.ready === "1"
        && current.maskOpacity === "0"
        && current.maskVisibility === "hidden"
        && current.fixtureExecuted
        ? current
        : null;
    }, "recovered reader fixture", 12000);
    assertReader(snapshot, 0, "reader crash recovery");
    return { client: replacement, snapshot };
  } catch (error) {
    replacement.close();
    throw new Error(`${error instanceof Error ? error.message : String(error)}; last reader snapshot=${JSON.stringify(lastSnapshot)}`);
  }
}

function getDeclaredReaderRecoveryEvents(phases) {
  const mainPath = path.join(DESKTOP_ROOT, "main.js");
  if (!fs.existsSync(mainPath)) {
    return [];
  }

  const mainSource = fs.readFileSync(mainPath, "utf8");
  const declared = [];
  const eventPattern = /appendStartupLog\(\s*["']([^"']+)["']/g;
  let match = null;
  while ((match = eventPattern.exec(mainSource)) !== null) {
    const eventName = match[1];
    if (
      eventName.includes("reader")
      && eventName.includes("recovery")
      && phases.some((token) => eventName.includes(token))
    ) {
      declared.push(eventName);
    }
  }
  return declared;
}

function assertReaderRecoveryDiagnostics(startupLog) {
  assert(
    startupLog.includes("reader-render-process-gone"),
    "Reader crash was not recorded in runtime diagnostics"
  );

  const recoveryPhases = [
    { label: "scheduled", tokens: ["scheduled"] },
    { label: "succeeded", tokens: ["succeeded", "complete", "success"] }
  ];
  for (const phase of recoveryPhases) {
    const declaredEvents = getDeclaredReaderRecoveryEvents(phase.tokens);
    if (declaredEvents.length === 0) {
      continue;
    }
    assert(
      declaredEvents.some((eventName) => startupLog.includes(eventName)),
      `Reader recovery never reported ${phase.label}: ${declaredEvents.join(", ")}`
    );
  }
}

async function waitForModeDrain(shell) {
  return waitUntil(async () => {
    const snapshot = await getShellSnapshot(shell);
    return snapshot.transitionIdle
      && snapshot.intentRevision === snapshot.appliedRevision
      && !snapshot.busy
      ? snapshot
      : null;
  }, "memo mode transition", 12000);
}

async function click(shell, selector) {
  await shell.evaluate(`(() => {
    const target = document.querySelector(${JSON.stringify(selector)});
    if (!(target instanceof HTMLElement)) {
      throw new Error("Missing control: " + ${JSON.stringify(selector)});
    }
    target.click();
    return true;
  })()`);
}

async function burstClick(shell, selector, count, intervalMs) {
  await shell.evaluate(`new Promise((resolve, reject) => {
    const target = document.querySelector(${JSON.stringify(selector)});
    if (!(target instanceof HTMLElement)) {
      reject(new Error("Missing control: " + ${JSON.stringify(selector)}));
      return;
    }
    let clicked = 0;
    const timer = setInterval(() => {
      target.click();
      clicked += 1;
      if (clicked >= ${count}) {
        clearInterval(timer);
        resolve(true);
      }
    }, ${intervalMs});
  })`);
}

async function waitForPanelRendered(shell, panel, previousRevision) {
  await waitUntil(async () => {
    const shellSnapshot = await getShellSnapshot(shell);
    return shellSnapshot.panelKind === "settings";
  }, "settings panel open");

  let lastSnapshot = null;
  try {
    return await waitUntil(async () => {
      const snapshot = await panel.evaluate(`(() => ({
        revision: activePanelRevision,
        acknowledgedRevision: acknowledgedPanelRevision,
        visibility: document.visibilityState,
        width: document.body.getBoundingClientRect().width,
        title: document.querySelector("#panel-title")?.textContent || "",
        rows: document.querySelectorAll(".settings-list:not([data-section='stealth']) .setting-row").length,
        stealthRows: document.querySelectorAll(".settings-list[data-section='stealth'] .setting-row").length
      }))()`);
      lastSnapshot = snapshot;
      return (
        snapshot.revision > previousRevision
        && snapshot.acknowledgedRevision === snapshot.revision
        && snapshot.width > 0
        && snapshot.title === "Display"
        && snapshot.rows === 4
        && snapshot.stealthRows === 7
      ) ? snapshot : null;
    }, "settings panel painted", 5000);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}; last panel snapshot=${JSON.stringify(lastSnapshot)}`);
  }
}

async function run() {
  const port = await findFreePort();
  fs.mkdirSync(RUNTIME_ROOT, { recursive: true });

  const child = spawn(
    ELECTRON_PATH,
    [`--remote-debugging-port=${port}`, "."],
    {
      cwd: DESKTOP_ROOT,
      env: {
        ...process.env,
        STICKY_RUNTIME_ROOT: RUNTIME_ROOT
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: false
    }
  );

  let processOutput = "";
  child.stdout.on("data", (chunk) => { processOutput += String(chunk); });
  child.stderr.on("data", (chunk) => { processOutput += String(chunk); });

  let shell = null;
  let reader = null;
  let panel = null;

  try {
    shell = await connectTarget(
      port,
      (target) => target.url.endsWith("/renderer/index.html"),
      "shell target"
    );
    panel = await connectTarget(
      port,
      (target) => target.url.endsWith("/renderer/panel.html"),
      "panel target"
    );
    // The target shows up while index.html is still parsing; wait for the shell scripts to run.
    await waitUntil(
      () => shell.evaluate(`document.readyState === "complete" && typeof readerController === "object"`),
      "shell scripts loaded"
    );

    const fixtureUrl = await shell.evaluate(`(() => {
      const fixture = new URL("./${FIXTURE_NAME}?site=novelpia.com&viewer=1", location.href).href;
      readerController.setSource(fixture);
      return fixture;
    })()`);
    assert(typeof fixtureUrl === "string" && fixtureUrl.includes(FIXTURE_NAME), "Fixture navigation was not requested");

    reader = await connectTarget(
      port,
      (target) => target.url.includes(FIXTURE_NAME),
      "reader fixture target"
    );

    await waitUntil(async () => {
      const snapshot = await getReaderSnapshot(reader);
      return snapshot.ready === "1" && snapshot.fixtureExecuted ? snapshot : null;
    }, "initial reader fixture", 12000);

    let readyRevision = 0;
    if (CRASH_READER) {
      const recovered = await crashReaderAndReconnect(port, reader, fixtureUrl);
      reader = recovered.client;
      readyRevision = recovered.snapshot.readyRevision;
    }

    for (let index = 0; index < MODE_TOGGLE_COUNT; index += 1) {
      await click(shell, "#toggle-simplify");
      const shellSnapshot = await waitForModeDrain(shell);
      assertSettledShell(shellSnapshot, `mode toggle ${index + 1}`);
      let lastModeReaderSnapshot = null;
      const readerSnapshot = await waitUntil(async () => {
        const snapshot = await getReaderSnapshot(reader);
        lastModeReaderSnapshot = snapshot;
        return snapshot.ready === "1" && snapshot.maskVisibility === "hidden" ? snapshot : null;
      }, `reader after mode toggle ${index + 1}`, 6000).catch((error) => {
        throw new Error(`${error.message}; last reader snapshot=${JSON.stringify(lastModeReaderSnapshot)}`);
      });
      assertReader(readerSnapshot, readyRevision, `mode toggle ${index + 1}`);
      readyRevision = readerSnapshot.readyRevision;
    }

    if (RUN_BURSTS && MODE_TOGGLE_COUNT > 0) {
      await burstClick(shell, "#toggle-simplify", 21, 24);
      const burstModeSnapshot = await waitForModeDrain(shell);
      assertSettledShell(burstModeSnapshot, "mode burst");
      const burstReaderSnapshot = await waitUntil(async () => {
        const snapshot = await getReaderSnapshot(reader);
        return snapshot.ready === "1" && snapshot.maskVisibility === "hidden" ? snapshot : null;
      }, "reader after mode burst", 6000);
      assertReader(burstReaderSnapshot, readyRevision, "mode burst");
      readyRevision = burstReaderSnapshot.readyRevision;
    }

    let panelRevision = 0;
    for (let index = 0; index < PANEL_CYCLE_COUNT; index += 1) {
      await click(shell, "#toggle-settings");
      const painted = await waitForPanelRendered(shell, panel, panelRevision);
      panelRevision = painted.revision;
      await click(shell, "#toggle-settings");
      await waitUntil(async () => {
        const snapshot = await getShellSnapshot(shell);
        return snapshot.panelKind === "";
      }, `settings panel close ${index + 1}`);
    }

    if (RUN_BURSTS && PANEL_CYCLE_COUNT > 0) {
      await burstClick(shell, "#toggle-settings", 21, 18);
      const burstPanel = await waitForPanelRendered(shell, panel, panelRevision);
      panelRevision = burstPanel.revision;
      await click(shell, "#toggle-settings");
      await waitUntil(async () => {
        const snapshot = await getShellSnapshot(shell);
        return snapshot.panelKind === "";
      }, "settings panel close after burst");
    }

    const finalShell = await getShellSnapshot(shell);
    assertSettledShell(finalShell, "final state");

    const startupLogPath = path.join(RUNTIME_ROOT, "logs", "startup.log");
    const startupLog = fs.existsSync(startupLogPath)
      ? fs.readFileSync(startupLogPath, "utf8")
      : "";
    const forbiddenEvents = [
      "overlay-panel-render-timeout",
      "overlay-panel-recovery-scheduled",
      "overlay-panel-recovery-exhausted",
      "overlay-panel-preload-error",
      "overlay-panel-render-process-gone",
      "reader-render-process-gone",
      "reader-preload-error",
      "shell-render-process-gone",
      "shell-preload-error"
    ];
    const failures = forbiddenEvents.filter((eventName) => (
      !(CRASH_READER && eventName === "reader-render-process-gone")
      && startupLog.includes(eventName)
    ));
    assert(failures.length === 0, `Runtime diagnostics reported: ${failures.join(", ")}`);

    if (CRASH_READER) {
      assertReaderRecoveryDiagnostics(startupLog);
    }

    const panelRenderedCount = (startupLog.match(/overlay-panel-rendered/g) || []).length;
    const expectedPanelRenders = PANEL_CYCLE_COUNT + (RUN_BURSTS && PANEL_CYCLE_COUNT > 0 ? 1 : 0);
    assert(panelRenderedCount >= expectedPanelRenders, "Not every panel cycle reached rendered ACK");

    console.log(JSON.stringify({
      passed: true,
      modeToggles: MODE_TOGGLE_COUNT,
      modeBurstClicks: RUN_BURSTS && MODE_TOGGLE_COUNT > 0 ? 21 : 0,
      panelCycles: PANEL_CYCLE_COUNT,
      panelBurstClicks: RUN_BURSTS && PANEL_CYCLE_COUNT > 0 ? 21 : 0,
      finalReadyRevision: readyRevision,
      panelRenderedCount,
      ...(CRASH_READER ? { readerCrashRecovery: true } : {})
    }, null, 2));
  } catch (error) {
    if (processOutput.trim()) {
      console.error(processOutput.trim());
    }
    throw error;
  } finally {
    try {
      await shell?.evaluate("window.stickyDesktop?.closeWindow(); true");
    } catch {
      // The shell may already be gone after a failed startup.
    }
    shell?.close();
    reader?.close();
    panel?.close();

    const exited = new Promise((resolve) => child.once("exit", resolve));
    await Promise.race([exited, delay(3000)]);
    if (child.exitCode === null) {
      child.kill();
    }
  }
}

run().catch((error) => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
