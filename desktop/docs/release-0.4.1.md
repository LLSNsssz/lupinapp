# Sticky Lupin Desktop 0.4.1

Windows 11 startup recovery patch.

## Fixed

- Prevents the main window from opening as a plain yellow surface before the renderer is ready.
- Uses software rendering by default on Windows to avoid blank-window failures after graphics-driver changes.
- Moves packaged Chromium data to `%LOCALAPPDATA%\StickyLupinReader\`, where Windows can grant the network sandbox its required permissions.
- Migrates existing portable reader data from `StickyLupinReader-data\` while excluding disposable caches.
- Detects a Chromium encryption key that Windows can no longer decrypt after an OS or credential update.
- Backs up the unreadable key and cookie databases under `profile-recovery\` before Chromium creates a clean key. Reader settings and history are retained; site login must be completed again.
- Writes startup, preload, renderer, and shell-load diagnostics to `logs\startup.log`.
- Uses the bundled JavaScript resource editor for the Windows app icon and version metadata, avoiding a packaging-time dependency that requires symbolic-link privileges.

## Release gates

- [x] TypeScript typecheck passes.
- [x] Release verification waits for an explicit renderer-ready signal.
- [x] Release verification validates shell DOM and non-zero renderer geometry.
- [x] Release verification exercises incompatible Windows credential-profile recovery.
- [x] Windows portable package builds successfully.
- [x] Packaged executable passes an isolated startup smoke test.
