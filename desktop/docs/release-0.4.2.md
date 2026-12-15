# Sticky Lupin Desktop 0.4.2

Hidden-source rendering patch.

## Fixed

- Prevents analytics and tag-manager `<script>` source from appearing as ordinary text on the yellow reader surface.
- Restricts Munpia catalog flattening selectors to real layout elements instead of every element whose class or ID contains `list`, `item`, or related tokens.
- Keeps `script`, `style`, `noscript`, `template`, and metadata elements hidden with inline `!important` styles even when a site tries to display them.
- Watches dynamically inserted non-visual elements so late analytics scripts remain hidden.

## Release gates

- [x] TypeScript typecheck passes.
- [x] Release verification confirms a forced-visible script executes but has no rendered box.
- [x] Windows portable package builds successfully.
- [x] Packaged executable passes an isolated startup smoke test.
