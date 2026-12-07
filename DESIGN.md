# Design System: Downlodly Media Studio

**Stitch Project ID:** `projects/17112800020932263785`  
**Stitch Design System Asset:** `assets/7503863852672435426` (`Downlodly Studio Dark & Light`)  
**Source of Truth:** `frontend/src/app/tokens.css` & `frontend/src/app/globals.css`

---

## 1. Visual Theme & Atmosphere

Downlodly is designed as a consumer-pro **Media Studio** — tactile, calm, and precision-engineered like a modern desktop mastering console or nonlinear media workspace. It replaces stark pure-black developer wireframes and generic purple-blue AI gradients with **layered neutral-slate surfaces**, **anodized terracotta-amber accents**, and **uncluttered progressive disclosure**.

- **Density:** Balanced Studio (`5/10`) — breathing room around the hero URL intake, compact structured controls inside the workbench, and a tight scannable queue rail.
- **Themes:** Dual-mode **Dark (default)** and **Light** parity derived from a single semantic token architecture (`[data-theme="dark"]` and `[data-theme="light"]`), persisted in `localStorage` with zero flash before first paint.
- **Clarity Rule:** Zero developer noise in consumer chrome. Engine internals (`yt-dlp` / `FFmpeg` versions, custom worker URLs, session `cookies.txt` attach) live exclusively inside the Settings dialog or recovery action drawers.

---

## 2. Color Palette & Roles

Every color is tokenized at `:root` / `[data-theme]` in `frontend/src/app/tokens.css`. Never use `#000000`, `#FFFFFF` on dark, or hardcoded hex values inside component markup.

### Dark Theme (Default — Deep Studio Obsidian)
- **Obsidian Canvas** (`#10131C`) — Primary page canvas (`--color-paper`)
- **Recessed Console Well** (`#0B0E17`) — URL input channel, progress tracks, preview path chips (`--color-well`)
- **Studio Panel Surface** (`#181B24`) — Primary elevated card containers (`--color-paper-2`)
- **Elevated Card Surface** (`#1C1F29`) — Interactive workbench and queue cards (`--color-paper-3`)
- **Interactive Hover Surface** (`#272A33`) — Hover and selected pill fills (`--color-surface-hover`)
- **Track & Subtle Fill** (`#32343E`) — Progress bar track and muted dividers (`--color-surface-track`)
- **Crisp Alabaster Ink** (`#E0E2EF`) — Primary headings and interactive text (`--color-ink`)
- **Warm Studio Ash** (`#A3AAB8`) — Secondary labels, metadata, captions (`--color-muted`, `7.05:1` on `#1C1F29`)
- **Studio Hairline Border** (`#2C3140`) — 1px structural card and input borders (`--color-rule`)
- **Terracotta Signal Accent** (`#F26430`, hover `#FF7A47`) — Primary CTAs (`Inspect Media`, `Start Download`), active tabs, selected preset borders (`--color-accent`)
- **Espresso Accent Ink** (`#180802`) — High-contrast foreground on primary orange buttons (`--color-accent-ink`, `6.18:1`)
- **Soft Peach Accent Text** (`#FFB59D`) — Active icon/text accent on dark panels (`--color-accent-text`, `10.11:1`)
- **Emerald Ready Signal** (`#4EDEA3` / container `#00A572`) — `Engine Ready`, `HLS .m3u8` pill, completed transfer state (`--color-success`)
- **Amber Processing Signal** (`#FFB95F` / container `#CA8100`) — `Waking Engine...`, `FFmpeg Merge`, `Tagging` stage badges (`--color-warning`)
- **Coral Alert Signal** (`#FFB4AB` / container `#93000A`) — Structured error alerts and invalid inputs (`--color-error`)

### Light Theme (Daylight Studio Parchment)
- **Warm Daylight Canvas** (`#F6F6F3`) — Primary page canvas (`--color-paper`)
- **Soft Stone Well** (`#ECECE6`) — Recessed URL input channel and path bars (`--color-well`)
- **Clean Studio Surface** (`#FCFCF9`) — Primary panel containers (`--color-paper-2`)
- **Elevated Ivory Card** (`#F7F6F2`) — Interactive quality cards and queue cards (`--color-paper-3`)
- **Interactive Hover Fill** (`#F0EFE9`) — Hover states and neutral pill backgrounds (`--color-surface-hover`)
- **Deep Graphite Ink** (`#14171F`) — Primary headings and text (`--color-ink`, `16.55:1`+)
- **Muted Slate Ink** (`#555C6E`) — Secondary labels and metadata (`--color-muted`, `6.35:1`)
- **Warm Hairline Border** (`#DFDFD6`) — 1px structural borders (`--color-rule`)
- **Burnt Terracotta Accent** (`#C84317`, hover `#B23911`) — Primary CTA fill with warm ivory `#FCFAF6` ink (`4.8:1` AA)
- **Signal Semantic Roles:** Emerald `#0D7A4D` (`Ready`), Amber `#9A5600` (`Processing`), Crimson `#B42318` (`Error`).

---

## 3. Typography Rules

- **Display & Headings (`--font-display`):** `Space Grotesk` (weights `500`, `600`, `700`), tight tracking (`-0.025em`), balanced line wrap (`text-wrap: balance`).
- **Body & Controls (`--font-body`):** `Plus Jakarta Sans` (weights `400`, `500`, `600`), relaxed reading measure (`1.55` line-height, `65ch` max measure).
- **Technical Telemetry (`--font-mono`):** `JetBrains Mono` (weights `400`, `500`), applied strictly with `font-variant-numeric: tabular-nums` on durations, bitrates, file sizes, timestamps, URLs, and resolved folder paths.
- **Label Rule:** Sentence-case or natural title-case labels (`HLS .m3u8`, `Recommended`, `Engine Ready`). Avoid all-caps tracked eyebrow text.
- **Banned Faces:** `Inter`, generic classic serifs (`Georgia`, `Times New Roman`).

---

## 4. Component Stylings & Geometry

- **Corner Radii:**
  - Studio Panels & Modals: Gently rounded (`12px` / `0.75rem`)
  - Inner Quality Cards, Queue Items & Input Wells: Subtly rounded (`10px` / `0.625rem`)
  - Action Buttons & Text Inputs: Crisp control radius (`8px` / `0.5rem`, `40px` minimum interactive height)
  - Status, Sample & Format Pills: Full pill (`9999px`)
- **Buttons:** Solid terracotta fill for the single primary action per section (`Inspect Media`, `Start Download`). Neutral elevated fill with `1px` border for secondary actions (`Paste`, `Save ZIP`, `Open Settings`). Instant `:focus-visible` outline (`2px solid var(--color-focus)` with `2px` offset) and `translateY(1px)` tactile press feedback.
- **Quality & Audio Preset Cards:** Radio-style selectable studio tiles showing resolution/codec/bitrate and detected size/rate, highlighting the active card with a `2px` terracotta border (`--color-accent`) and checkmark icon. No nested card-inside-card stacks.
- **Downloads & History Rail:** Compact transfer cards displaying title, format/container chip, animated GPU-composited progress bar (`transform: scaleX(...)` — never animating `width`), stage badge (`Fetching` → `FFmpeg Merge` → `Tagging` → `Ready`), live speed/ETA, and one-click Download / Save ZIP / Save to Folder buttons.
- **Structured Error Recovery Card:** Crisp tinted alert surface with semantic icon, clear human title, full non-truncated explanation, recovery hint, and inline action buttons (`Attach cookies.txt`, `Open Settings / Use Local Worker`, `Try sample stream`, `Dismiss`).

---

## 5. Layout Principles

- **Container & Gutters:** Centered max-width `1280px` (`max-w-7xl`) with responsive horizontal padding (`16px` mobile, `24px` tablet/desktop) and `overflow-x: clip` on `html` and `body`.
- **Top Navigation Bar:** Sticky `64px` single-row header — Left: custom Downlodly SVG prism aperture mark + wordmark; Right: `Engine Ready` / `Waking Engine...` live status pill, Dark/Light theme toggle, Downloads drawer trigger with active count badge, and Settings gear button.
- **Hero Media Intake:** Centered hero card visible cleanly above the fold on desktop (`1280x800` / `1440x900`), containing format recognition pills, headline, 1-line subtitle, full-width recessed URL intake bar with inline `Paste` and `Inspect Media`, optional collapsible `cookies.txt` attach disclosure, and compact `"Try a sample:"` pill row underneath.
- **Studio Workspace Grid:** Asymmetric 12-column desktop layout (`lg:grid-cols-12`, `8 cols` Interactive Media Workbench + `4 cols` Downloads & History Dock) collapsing cleanly to a single column below `1024px`. Image-bearing grid tracks always use `minmax(0, 1fr)`.
- **Empty State:** 4 compact, scannable capability tiles (icon + title + 1 short line each) replacing heavy prose blocks.

---

## 6. Motion & Accessibility

- **GPU-Only Motion:** Animate exclusively `transform` and `opacity` (plus `background-color`/`border-color` micro-transitions at `120ms–200ms cubic-bezier(0.16, 1, 0.3, 1)`). Never use `transition: all` and never animate layout geometry (`width`, `height`, `top`, `left`).
- **Reduced Motion:** Global `@media (prefers-reduced-motion: reduce)` rule collapsing all durations to `0.01ms`.
- **WCAG 2.2 AA:** Minimum `4.5:1` text contrast in both Dark and Light modes, `>= 40px–44px` interactive touch targets, full keyboard tab/Enter/Escape navigation, native `<dialog>` focus management for Settings, and `aria-live` / `role="status"` announcements on engine health and transfer updates.

---

## 7. Anti-Patterns (Strictly Forbidden)

- Purple-to-blue neon gradients, glowing shadows, or `#000000` pure black backgrounds
- `transition: all` or layout-shifting hover animations
- Raw Debian/CLI version strings (`5.1.9-0+deb12u1`) or architecture descriptions in main navbar/footer
- Raw truncated `yt-dlp` stderr strings (`...for how to manually pass cook`) shown to end users
- Invented metrics, fake testimonials, logo walls, or placeholder download sizes presented as real data
- Tracked uppercase eyebrows, card-inside-card nesting, or emojis used as UI icons
