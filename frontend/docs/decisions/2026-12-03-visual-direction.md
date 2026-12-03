# Visual direction

- **Date:** December 3, 2026
- **Status:** Accepted

## Decision

The look borrows the general mood of anthropic.com: editorial, calm and scientific. It does not copy Anthropic. We use none of its logo, proprietary fonts, illustrations, copy or exact colors.

- **Palette.** The light theme uses a warm ivory background, warm near-black text and warm greys. The dark theme uses warm dark tones, not blue-black.
- **One accent.** The logo violet `#571ef1` is the only accent. Use it sparingly, for links, primary actions and focus. Gradients appear only in the logo.
- **Statuses.** Payment, application and check colors are desaturated so they sit calmly on the warm neutrals. They meet WCAG AA in both themes.
- **Typography.** Use a serif display face (Newsreader) only for landing headlines and page titles. Use a sans for the UI and data, and a monospace (JetBrains Mono) for hashes, IDs and amounts. Fonts are self-hosted from `frontend/styles/fonts/` under their open licenses.
- **Layout.** Leave generous whitespace and wide margins, and keep few elements on each screen. Separate sections with thin rules, not boxes or shadows; only form panels get a box. Keep motion restrained.
- **ENS names.** Name pills are neutral grey. Names appear on every screen, and violet would stop being rare.

## Why

The tone we agreed on is trustworthy and scientific, not degen crypto. The logo is violet, so the accent stays violet rather than following another brand's colors.

## Sources of truth

- [Probono Design System](https://claude.ai/artifact/8GTLtSesqqzMwzktYBXXhU) is a claude.ai artifact. It holds the brand README, the tokens for both themes, and components with live previews.
- [Probono screens](https://claude.ai/artifact/Wesp73uG6xyUwcpw8ovu3p) is a claude.ai Design canvas with these artboards:
  - the landing page, desktop and mobile;
  - `/grants/:grantId`;
  - `/providers`;
  - `/lab`;
  - `/labs/:ensName`.
- `frontend/styles/tokens.css` is the code copy. Keep it and both artifacts in sync. The canvas holds its own copy of the system, so recopy it after any palette change.

## Open items

- A light wordmark for dark backgrounds, and SVG sources for the logo.
- A standalone mobile landing layout. The current mobile artboard reuses the desktop file.
- Designs for `/donor` and `/decisions/:decisionId`.
