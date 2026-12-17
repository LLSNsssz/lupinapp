# Sticky Lupin Desktop 0.4.3

Login-session persistence patch.

## Fixed

- Prevents Windows credential-profile recovery from moving the reader cookie database on every launch.
- Records at most one profile-recovery attempt for each Windows release, including attempts that fail partway through.
- Recognizes recovery backups made by 0.4.1 and 0.4.2 so upgrading does not discard the current cookie database again.
- Verifies login-cookie persistence by writing a cookie, restarting with the same profile, and reading it back.

Users affected by 0.4.2 may need to sign in one final time after upgrading. That new login is retained on later launches.

## Release gates

- [x] TypeScript typecheck passes.
- [x] Release verification restores a cookie after restarting with the same profile.
- [x] Windows portable package builds successfully.
- [x] Packaged executable passes an isolated startup and session-persistence smoke test.
