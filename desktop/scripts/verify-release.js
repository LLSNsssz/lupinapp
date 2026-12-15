const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const projectRoot = path.resolve(__dirname, "..");
const releaseExecutable = process.env.STICKY_RELEASE_EXECUTABLE
  ? path.resolve(process.env.STICKY_RELEASE_EXECUTABLE)
  : "";
const electronBinary = releaseExecutable || require("electron");
const electronArgs = releaseExecutable
  ? ["--release-verify"]
  : [projectRoot, "--release-verify"];

const VERIFY_TIMEOUT_MS = 35000;
const VERIFY_POLL_MS = 200;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createRuntimeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sticky-lupin-release-verify-"));
}

function seedIncompatibleWindowsProfile(runtimeRoot) {
  if (process.platform !== "win32") {
    return;
  }

  const sessionData = path.join(runtimeRoot, "session-data");
  const invalidKey = Buffer.concat([
    Buffer.from("DPAPI", "ascii"),
    Buffer.from("invalid-release-verification-key", "utf8")
  ]).toString("base64");
  fs.mkdirSync(sessionData, { recursive: true });
  fs.writeFileSync(
    path.join(sessionData, "Local State"),
    JSON.stringify({ os_crypt: { encrypted_key: invalidKey } }),
    "utf8"
  );
}

async function waitForVerifyFile(verifyFile) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < VERIFY_TIMEOUT_MS) {
    if (fs.existsSync(verifyFile)) {
      return JSON.parse(fs.readFileSync(verifyFile, "utf8"));
    }

    await sleep(VERIFY_POLL_MS);
  }

  throw new Error("Release verification timed out before the app reported a ready window.");
}

function validateVerification(payload, options) {
  if (!payload?.rendererReady) {
    throw new Error("Release verification did not receive the renderer-ready signal.");
  }

  const rendererPayload = payload.rendererPayload;
  if (
    !rendererPayload
    || rendererPayload.shellElementCount < 3
    || rendererPayload.stageWidth <= 0
    || rendererPayload.stageHeight <= 0
  ) {
    throw new Error("Release verification received invalid renderer geometry.");
  }

  const shell = payload.shellSnapshot;
  if (
    !shell
    || shell.readyState !== "complete"
    || !shell.hasShell
    || !shell.hasToolbar
    || !shell.hasStage
    || shell.bodyWidth <= 0
    || shell.bodyHeight <= 0
  ) {
    throw new Error("Release verification could not confirm the desktop shell DOM.");
  }

  if (options.expectReaderFixture) {
    const readerFixture = payload.readerFixture;
    if (
      !readerFixture?.scriptExecuted
      || readerFixture.scriptDisplay !== "none"
      || readerFixture.scriptVisibility !== "hidden"
      || readerFixture.scriptClientRectCount !== 0
    ) {
      throw new Error("Release verification detected visible script source in the reader surface.");
    }
  }

  if (
    typeof options.expectProfileRecovery === "boolean"
    && Boolean(payload.startupStatus?.profileRecovered) !== options.expectProfileRecovery
  ) {
    throw new Error(options.expectProfileRecovery
      ? "Release verification did not recover the incompatible Windows profile fixture."
      : "Release verification repeated Windows profile recovery and would discard login cookies.");
  }

  if (options.expectSessionFixtureMode) {
    const sessionFixture = payload.sessionFixture;
    if (
      sessionFixture?.mode !== options.expectSessionFixtureMode
      || sessionFixture.cookiePresent !== true
    ) {
      throw new Error(options.expectSessionFixtureMode === "restore"
        ? "Release verification could not restore the persisted login-cookie fixture."
        : "Release verification could not seed the login-cookie fixture.");
    }
  }
}

async function cleanupRuntimeRoot(runtimeRoot) {
  const tempRoot = path.resolve(os.tmpdir());
  const resolvedRuntimeRoot = path.resolve(runtimeRoot);
  if (path.dirname(resolvedRuntimeRoot) !== tempRoot || !path.basename(resolvedRuntimeRoot).startsWith("sticky-lupin-release-verify-")) {
    throw new Error(`Refusing to remove unexpected verification path: ${resolvedRuntimeRoot}`);
  }

  for (let attempt = 1; attempt <= 6; attempt += 1) {
    try {
      await fs.promises.rm(resolvedRuntimeRoot, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
      return;
    } catch (error) {
      if (attempt === 6) {
        console.warn(`Could not remove temporary verification data: ${error.message}`);
        return;
      }

      await sleep(attempt * 250);
    }
  }
}

async function waitForExit(child) {
  if (child.exitCode !== null) {
    if (child.exitCode !== 0) {
      throw new Error(`Release verification exited with code ${child.exitCode}.`);
    }
    return;
  }

  await new Promise((resolve, reject) => {
    child.once("exit", (code) => {
      if (code && code !== 0) {
        reject(new Error(`Release verification exited with code ${code}.`));
        return;
      }

      resolve();
    });

    child.once("error", reject);
  });
}

async function runVerification(runtimeRoot, extraEnv = {}) {
  const verifyFile = path.join(runtimeRoot, "release-verify.json");
  fs.rmSync(verifyFile, { force: true });
  const child = spawn(electronBinary, electronArgs, {
    cwd: projectRoot,
    stdio: "inherit",
    env: {
      ...process.env,
      STICKY_RELEASE_VERIFY: "1",
      STICKY_RUNTIME_ROOT: runtimeRoot,
      STICKY_RELEASE_VERIFY_FILE: verifyFile,
      ...extraEnv
    }
  });

  try {
    const payload = await waitForVerifyFile(verifyFile);
    await waitForExit(child);
    return payload;
  } catch (error) {
    if (!child.killed) {
      try {
        child.kill();
      } catch {
        // Ignore cleanup failures after verification errors.
      }
    }

    throw error;
  }
}

async function main() {
  const verificationRuns = [];
  const rendererRuntimeRoot = createRuntimeRoot();
  verificationRuns.push({ runtimeRoot: rendererRuntimeRoot, passed: false });

  try {
    const rendererPayload = await runVerification(rendererRuntimeRoot);
    validateVerification(rendererPayload, {
      expectReaderFixture: true,
      expectProfileRecovery: false,
      expectSessionFixtureMode: null
    });
    verificationRuns[0].passed = true;

    if (process.platform === "win32") {
      const recoveryRuntimeRoot = createRuntimeRoot();
      verificationRuns.push({ runtimeRoot: recoveryRuntimeRoot, passed: false });
      seedIncompatibleWindowsProfile(recoveryRuntimeRoot);
      const recoveryPayload = await runVerification(recoveryRuntimeRoot, {
        STICKY_PROFILE_RECOVERY_VERIFY: "1"
      });
      validateVerification(recoveryPayload, {
        expectReaderFixture: false,
        expectProfileRecovery: true,
        expectSessionFixtureMode: "seed"
      });

      const persistencePayload = await runVerification(recoveryRuntimeRoot, {
        STICKY_PROFILE_PERSISTENCE_VERIFY: "1"
      });
      validateVerification(persistencePayload, {
        expectReaderFixture: false,
        expectProfileRecovery: false,
        expectSessionFixtureMode: "restore"
      });
      verificationRuns[1].passed = true;
    }

    console.log("Release verification passed.");
  } finally {
    for (const run of verificationRuns) {
      if (run.passed) {
        await cleanupRuntimeRoot(run.runtimeRoot);
      } else {
        console.error(`Preserved failed verification data: ${run.runtimeRoot}`);
      }
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
