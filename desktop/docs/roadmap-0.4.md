# Sticky Lupin Desktop 0.4 Release Checklist

Current baseline: `0.4.0`

## Release rule

`0.4.0` is not a feature release.

`0.4.0` ships only when the current desktop flow is stable enough to hand to another person without explaining which pages are unsafe.

## Product line for 0.4.0

- Platform: desktop only
- Build target: Windows portable
- Default mode: `WEB`
- Optional mode: `MEMO`
- First-class sites for this release:
  - `Novelpia`
  - `Munpia`
- Conditional sites for this release:
  - `Joara`
  - `KakaoPage`

## Current assessment

| Area | Status | Notes |
| --- | --- | --- |
| Separate settings/help panel | In progress | Native split is wired. Needs real usage verification so content never shifts or gets covered incorrectly. |
| Global typography controls | In progress | Font size, line height, letter spacing, and family controls exist. Needs persistence and cross-site polish verification. |
| `WEB` / `MEMO` split | In progress | Direction is right. Default/optional behavior and site cleanup boundaries still need tightening. |
| Novelpia stabilization | In progress | Reader cleanup improved, but list/home interactions and regression pass are still needed. |
| Munpia stabilization | In progress | Episode list and reader flow are usable again, but flicker/back/list regression risk remains high. |
| Joara reader support | Not started | Scope still unclear. |
| KakaoPage support policy | Not started | Must be declared explicitly before release. |
| Packaging pipeline | Ready | `verify:release` and `dist:win` already exist. Final smoke test still required for `0.4.0`. |

## Must-pass gates

### P0 Stability

- [ ] Settings panel and help panel stay separate from the reader surface and never push content down.
- [ ] Reader text never disappears during mode switch, site transition, or popup open/close.
- [ ] White-background flattening does not hide real content blocks on supported sites.
- [ ] Native reader stage, loading mask, and web content no longer flicker in normal use on Novelpia and Munpia.
- [ ] Keyboard fallbacks exist for every critical action hidden by cleanup rules.

### P0 Supported-site flows

- [ ] Novelpia home, ranking/list, novel page, episode page, comments, previous/next episode.
- [ ] Munpia novel page, episode list, episode read, back flow, next/previous episode.
- [ ] Supported flows are written down per site so release scope is explicit.

### P1 UX consistency

- [ ] `WEB` is safe default behavior.
- [ ] `MEMO` is clearly optional and can be toggled without breaking site navigation.
- [ ] Reader typography identity is consistent across web view and extracted reader view.
- [ ] Settings changes persist and restore correctly after restart.
- [ ] Overlay controls stack above content instead of fighting layout.

### P1 Packaging

- [ ] `npm run build:ts`
- [ ] `npm run verify:release`
- [ ] `npm run dist:win`
- [ ] Fresh packaged exe launches on first run.
- [ ] Packaged build keeps user data in `StickyLupinReader-data`.

## Site support decision table

| Site | 0.4.0 support target | Release condition |
| --- | --- | --- |
| Novelpia | First-class | Main browse and read loop must be stable enough for daily use. |
| Munpia | First-class | Episode list and reading transitions must be stable without visual corruption. |
| Joara | Either first-class or browse-only | Do not release in an ambiguous half-supported state. |
| KakaoPage | Either browse-only or excluded | Do not imply reader support unless it is repeatable. |

## Manual verification matrix

### Novelpia

- [ ] Main page browse
- [ ] Horizontal drag or equivalent list browsing on wide thumbnail rows
- [ ] Novel detail page
- [ ] Episode open
- [ ] Previous / next episode
- [ ] Episode list
- [ ] Comments
- [ ] Hidden page counter stays hidden
- [ ] No top paragraph artifact or masking line

### Munpia

- [ ] Novel detail page
- [ ] Episode list fully visible
- [ ] Episode open
- [ ] Back flow from reader
- [ ] Next / previous episode
- [ ] No reader text disappearance
- [ ] No repeated flicker during entry or exit

### Shared desktop shell

- [ ] `WEB` / `MEMO` toggle
- [ ] Gear panel
- [ ] Help panel
- [ ] Bookmarks
- [ ] Recent pages
- [ ] Collapse / expand
- [ ] Always on top
- [ ] Window drag
- [ ] Restart persistence

## Milestone exits

### `0.4.0-alpha`

- Separate settings/help panel verified in daily use
- Novelpia regressions no longer coming from broad hide rules
- Munpia episode list and reader loop stable enough for repeated testing

### `0.4.0-beta`

- Site support level is declared for Joara and KakaoPage
- Manual verification matrix completed once with no P0 blocker
- Packaged Windows portable build smoke-tested

### `0.4.0`

- No open P0 blocker
- No ambiguous site support claim
- Portable build can be generated without source-side hotfixing during release

## Immediate next pass

1. Finish verifying the separate settings/help panel so it never shifts reader content.
2. Freeze Novelpia behavior for home, list, reader, episode list, and comments.
3. Freeze Munpia behavior for novel page, episode list, reader, and back navigation.
4. Decide and document `Joara` and `KakaoPage` support boundaries.
5. Run the full manual verification matrix and only then cut `0.4.0-beta`.
