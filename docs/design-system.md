# myOKR Desktop — Design System

The canonical reference for the desktop UI's tokens, layout, icons, and empty-state
pattern. This is the presentation counterpart to `CONTEXT.md` (which is the pure
domain glossary): color roles, spacing, and grid live **here**, not in
`CONTEXT.md`.

## Obsidian Studio (v2 Desktop Design System — Current Authority)

The v2 **Obsidian Studio** overhaul supersedes earlier per-screen hex overrides
(including the R3 `--obj-*` literal palette, legacy `--ct-*` strip overrides,
uppercase pre-heading eyebrows, and frozen-sidebar rules below). Every desktop
screen now draws from one cohesive cool-obsidian token system in
`src/styles/global.css`.

### Surface & Border Ramp (`:root` in `src/styles/global.css`)

| Token | Value | Role |
|---|---|---|
| `--bg-primary` | `#0b0e14` | App canvas & deepest background |
| `--bg-secondary` | `#0f131b` | Sidebar rail, nested inputs, code blocks |
| `--bg-card` | `#141923` | Primary cards, panels, modals |
| `--bg-tertiary` | `#1a2130` | Inset surfaces, empty tracks, secondary buttons, Select triggers |
| `--bg-hover` | `#212a3b` | Hover / elevated interactive surfaces |
| `--border-subtle` | `rgba(255, 255, 255, 0.06)` | Hairline dividers & default resting card borders |
| `--border-color` | `rgba(255, 255, 255, 0.09)` | Controls, inputs, buttons |
| `--border-strong` | `rgba(255, 255, 255, 0.16)` | Active/hover borders |

### Text Hierarchy

| Token | Value | Role |
|---|---|---|
| `--text-primary` | `#edf1f7` | Headings, primary copy, active tab/nav |
| `--text-secondary` | `#9ca6b8` | Secondary prose, descriptions, inactive interactive labels |
| `--text-muted` | `#7c879b` | Metadata, helper copy, table headers |
| `--text-tertiary` | `#667185` | Subdued counters, chart axis ticks, unstarted slots |

### Semantic Accent Roles

| Token | Value | Role |
|---|---|---|
| `--color-primary` / `--color-focus` | `#22d3ee` | Single primary CTA per screen & focus-session semantics |
| `--color-objective` | `#a855f7` | OKR Objectives |
| `--color-streak` | `#f59e0b` | Streaks only (carve-out: Habits weak-day streak insight); Behind pace uses `--color-pace-behind` (`#f5a524`) on the R3 Objectives tab and on Day plan (RFC 0001 cycle card, RFC 0002 drift nudge label) |
| `--color-success` / `--okr-on-track` | `#10b981` / `#22c55e` | Emerald success/reviewed states (`#10b981`) & OKR on-track green (`#22c55e`) |
| `--color-risk` / `--okr-at-risk` | `#f43f5e` | At-risk / warning states |
| `--color-danger` | `#e87975` | Destructive confirmation fill (`--okr-off-track` is `#ef4444`) |
| `--accent-gradient` | `linear-gradient(135deg, #22d3ee 0%, #a855f7 100%)` | **Logo wordmark & mark only** — never on buttons, bars, or headings |

### Typography Scale & Rules

- **Families:** `--font-sans` (`Inter`) + `--font-mono` (`JetBrains Mono`), with `font-variant-numeric: tabular-nums` set on `body`.
- **4-step body scale:** `--text-heading: 17px`, `--text-body: 14px`, `--text-sm: 13px`, `--text-xs: 12px` (dense axes/timestamps/badges only).
- **Exempt display sizes:** `--text-page-title: 26px` (`h1`), `--text-brand: 18px`, `--text-kpi: 28px` (KPI numerals & timer readout).
- **Zero pre-heading eyebrows:** No `FOCUS`, `PLAN`, `PROGRESS`, `SETTINGS`, `HELP & TOUR`, or `TASK` uppercase kickers above page/modal titles.
- **Sentence case everywhere:** No `ALL CAPS` micro-headers (`text-transform: uppercase` banned in desktop stylesheets).
- **Zero prose em-dashes (`—`):** Use commas, periods, colons, or semicolons in UI copy (en-dashes `–` remain standard for numeric/time ranges like `08:00–10:00`).

### Unified Shell Metrics & Interaction Standards

- **Shell parity:** All 5 top-level groups (`Focus`, `Plan`, `Progress`, `Settings`, `Help & tour`) share `--shell-max-width: 1200px`, `--shell-pad-top: 24px`, `--shell-pad-x: 32px`, `--shell-pad-bottom: 32px`, and `--shell-gap: 20px`. Switching tabs within or across groups causes zero layout jump.
- **Flat architectural surfaces:** No ambient glow blobs (`body::before` removed), no neon box-shadows, no nested card-in-card cages (use hairline-divided rows inside a single card).
- **Motion discipline:** Zero `transition: all` across `src/`; explicit property transitions with `--ease-out: cubic-bezier(0.22, 1, 0.36, 1)`, zero infinite idle bobbing/pulsing loops, and global `@media (prefers-reduced-motion: reduce)` protection.
- **Sidebar:** `220px` obsidian rail (`60px` icon rail at `<= 1280px`, drawer `< 900px`), zero raw hexes, `2px` cyan active indicator, crisp hover flyout.

---

## Historical v1 Redesign Reference (Superseded Where Conflicting Above)

Decided in the item-1a grilling session; see
[ADR-0010](./adr/0010-desktop-ui-design-system.md).

Source of the redesign: `~/Downloads/myOKR Redesign - Standalone.html`
("MYOKR DESKTOP v0.2.0 — UI REVIEW & PROPOSED FIX"). The Plan-group
sections P1–P7 live in `~/Downloads/myOKR Redesign.html`.

## Fidelity policy (Plan Group)

**Hybrid fidelity** (decided in the Plan-group grilling session): structural
and behavioral parity with the design's *intent* everywhere, using tokens;
**mockup-exact values** (its hexes and paddings; JetBrains Mono stands in for
the mockup's IBM Plex Mono — no font loading added) on the **flagship screens
only**: Tasks board (P1), Objectives (P7), Done (P5), Task detail (P4).
Raw mockup hexes are illustrative elsewhere — never copied verbatim (no-raw-hex
rule). Two standing constraints:

- **Sidebar is frozen** — the left nav (logo, Focus/Day plan/Session/Habits,
  Plan/Tasks/Objectives/Done, Progress, Settings, Help & tour, v0.3.0) is
  excluded from the redesign. No ⌘K chip next to the logo, no nav restructuring.
- **No keyboard shortcuts** — ⌘1/⌘2/⌘3 navigation, ⌘↵ start-focus, ⌘⇧ reopen,
  and shortcut legends are deferred (see [ADR-0011](./adr/0011-no-keyboard-shortcuts.md)). The existing Meta+K opening
  of the search modal is kept (it predates this policy); no new keybindings.

## Color roles (semantic tokens)

Defined as CSS custom properties on `:root` in `src/styles/global.css`. Color is
for **meaning, never decoration**. One hue can carry more than one role when the
meaning aligns (cyan = primary action = focus).

| Token | Value | Role |
|---|---|---|
| `--color-primary` | `#22D3EE` | THE single primary action per screen (e.g. the one Start / Save CTA) |
| `--color-focus` | `#22D3EE` | Focus-session / timer semantics (same hue as primary) |
| `--color-focus-border` | `#1a4b54` | Subtle teal border for session-timer surfaces (the global Session widget card) |
| `--color-objective` | `#a855f7` (violet) | OKR Objectives |
| `--color-streak` | `#f59e0b` (amber) | Streaks (current/best) — amber means streak, nothing else. **Carve-outs:** the Habits analytics weak-day insight banner (2026-08-08, Habits tracker — an insight derived from streak data), and the Objectives tab's **Behind pace** amber (2026-09-12, R3) — a *different* literal value (`#F5A524`, scoped `--obj-amber`, never `--color-streak`) because pace degradation is meaning, not decoration; see the Objectives tab (R3) section. The same `--color-pace-behind` token also marks **Behind pace** on Day plan: the Current cycle card bars (RFC 0001) and the drift nudge status label (RFC 0002) |
| `--color-risk` | `#f43f5e` (rose) | At-risk / warning |
| `--color-danger` | `#e87975` (salmon) | Destructive-action fill (ConfirmModal delete confirms). Dark text on the fill (`--bg-primary`), same treatment as `.btn` — added 2026-08-29 with the confirm-modal visibility fix (danger = a solid soft-red action, not a red heading). |

OKR `Confidence` status mapping (the enum is domain vocabulary in `CONTEXT.md`;
its colors are presentation, recorded here):

| Confidence | Color |
|---|---|
| `on_track` | green `#22c55e` |
| `at_risk` | rose (`--color-risk`) |
| `off_track` | red `#ef4444` |
| `not_set` | grey `#6b7280` |

**Gradient rule:** the cyan→violet `--accent-gradient` is **logo-only**. The
global `.btn` class is solid `--color-primary`, not gradient. Do not reintroduce
the gradient on buttons, chart bars, or page titles — that is the P03 regression.

> Migration note: the old `--accent-cyan` (`#06b6d4`) brightens to `#22D3EE`;
> the old `--okr-at-risk` (amber) is repurposed — at-risk is now rose, and amber
> is reserved for streaks.

## Spacing scale

`4 · 8 · 12 · 16 · 24 · 32 · 48px` (exposed as tokens). Page gutters use **32px**.

## Typography

Two font families only — both loaded by the `@import` at the top of
`src/styles/global.css` and exposed as tokens on `:root`. Reference the tokens;
never hardcode a family stack.

| Token | Stack | Role |
|---|---|---|
| `--font-sans` | `"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif` | all UI text — set on `body`, inherited everywhere |
| `--font-mono` | `"JetBrains Mono", monospace` | numbers / code / mono labels (pomodoros, dates, counts) |

JetBrains Mono stands in for the mockup's IBM Plex Mono — no IBM Plex is loaded.
Form controls use `font-family: inherit` so they pick up `--font-sans` instead of
the browser default. (SVG `<text>` can't use `var()` in attributes, so the
Walkthrough sets the font once via `.walkthrough-svg text` and lets `<text>`
inherit it.)

## Page shell

A `.page-shell` container inside `.app-main`:

- **max-width:** 1180px (centered; content stops sprawling on wide canvases)
- **gutters:** 32px
- **grid:** a 12-column CSS grid utility screens span into, instead of
  hand-rolled per-screen widths

The outer shell stays `flex` (sidebar + main); the page shell is the inner
content system.

## Responsive layout (Turn 2, section 2a)

The responsive behaviour is specified verbatim in **Turn 2 / section 2a** of the
redesign document (`~/Downloads/myOKR Redesign - Standalone.html`). The reference
"small" target is **1024×720** — "the size an Electron window lands at on a 13″
laptop with something else open beside it." Principle: **nothing is hidden, only
re-stacked.**

| Viewport | Sidebar | Content |
|---|---|---|
| ≥ 1280px | 212px labelled | full layout — three columns, side rails visible ("everything in turn 1") |
| 1100 – 1280px | 60px icon rail + tooltips + Pomodoro flyout | keeps **three columns** (gains back ~150px) |
| 900 – 1100px | icon rail | **two columns** — side rails move under the main pane as a horizontal strip; Tasks drops to two buckets with Backlog collapsed |
| < 900px | drawer (hamburger) | single column, list fallbacks |

Habits also gets a dedicated **860px** state (the case the audit called out): the
tracker re-stacks rather than hiding — the bottom panels (suggestions +
analytics) go single-column and the matrix's day cells shrink (see the Habits
tracker section).

The Pomodoro sub-items (Timer / Tasks / Analytics) show as a **hover flyout** on
the collapsed icon rail. Per-screen resize examples continue in the document as
**2b (Today at 1024)**, **2c (Tasks at 1024)**, etc. — consult those when
implementing each screen.

**Window:** default 1280×800, minimum **820×640** in `src-tauri/tauri.conf.json`
(was default 540×820 / min 420×600 — the old default opened already in the
sub-900 state). Habits also gets an 860px state.

## Today screen (1b) — per-screen rules

The responsive detail section 2b of the redesign doc specifies ("Today at 1024:
Now card goes horizontal · ring and streak join the bottom strip"). The wide
layout is unchanged (hero row + 3-col grid from Turn 1); only the 900–1100px
tier re-stacks.

| Tier (window width) | Today layout |
|---|---|
| ≥ 1100px | Hero row `[NOW · Plan · Streak]` (3-across) above grid `[UP NEXT · HABITS · CYCLE]` (3-col). "Everything in turn 1." |
| 900 – 1100px (2b) | **Three zones:** NOW card full-width horizontal (top) → UP NEXT + HABITS as two equal columns (middle) → **bottom strip** holding Plan stat + Streak stat + Cycle panel in one horizontal row. The Plan & Streak stats leave the hero and join the Cycle at the bottom. |
| < 900px | Single column: NOW → Plan → Streak → UP NEXT → HABITS → CYCLE. |

Implemented as one `.today-body` CSS grid driven by `grid-template-areas`, so
the Plan/Streak cards can relocate from the hero zone to the bottom strip at the
2-col tier — a cross-container move that needs a shared parent grid.

> **Every tier's `grid-template-columns` must use `minmax(0, …)`, including the
> `<900px` single column (`minmax(0, 1fr)`, never bare `1fr`).** A bare `1fr`
> track is `minmax(auto, 1fr)` — the `auto` minimum lets a long task title or
> KR/objective breadcrumb set the track's min-width, blowing the grid (and the
> whole pane) far past the viewport. With a bounded track the NOW title wraps
> (line-clamp 2) and the UP NEXT / KR text truncates (ellipsis) as designed.
> Short seed data hides this; it only shows with realistic long content.

> The mockup draws the Plan stat as a circular ring; that visualization is
> **deferred**. The stat stays a numeric readout (`X/Y pomodoros`) for now.

### Up Next card accent

The left accent stripe on Up Next items uses the task's **Eisenhower category
color** — the canonical `EISENHOWER_META` scheme shared with the Tasks and
Prioritize screens:

| Category | Accent |
|---|---|
| `do` | red `#ef4444` |
| `decide` | amber `#eab308` |
| `delegate` | orange `#f97316` |
| `delete` | grey `#6b7280` (never shown — filtered out before UP NEXT) |

> Reverses the earlier "accent = KR confidence only" decision: the stripe now
> signals the task's priority quadrant, matching Tasks. The category palette
> (`EISENHOWER_META`) is applied by value as the canonical Eisenhower scheme —
> an exception to the "no raw hex" rule, consistent with how Tasks renders it.

### Token usage

Today follows the `okr.css` / `review.css` precedent: semantic colors via
`var(--color-*)` / `var(--okr-*)`, neutrals via `var(--text-*)` / `var(--bg-*)`,
**zero raw hex**. Alpha tints of a token use `color-mix()`, not hardcoded RGB.

### Prompt slot and drift nudge strip (RFC 0002, 2026-12-13)

The shared prompt slot is the first row of `.today-dashboard`, full width at
every tier and above the `NOW` area, so it shows even when nothing is queued
(the empty plan keeps every panel, see the RFC 0004 section below). It holds at
most one prompt per local day (RFC 0004 cold-start, then RFC 0003 weekly
review, then the RFC 0002 drift nudge).

- **Surface:** `.drift-nudge` is a flat hairline card (`--bg-card`,
  `--border-subtle`, 14px radius), like `.today-card-panel`. **No colored left
  edge:** it would sit next to the Up next category stripes and read as a
  priority.
- **Text:** key result title (`--text-body`, 600, one line with ellipsis),
  then a small **Pace status** label: `Behind pace` in `--color-pace-behind`,
  `At risk` in `--color-risk`, and `--text-muted` grey at 0% (ADR-0020). The
  status is always words, never color alone. The summary line
  (`--text-sm`, `--text-secondary`) is forward-looking and in the key
  result's units ("4 essays to go, 2 weeks left."), followed by the rescue
  question. Sentence case, no em-dashes.
- **Actions:** ghost buttons only (`.drift-nudge-btn`, 36px, hairline
  border). `Start focus` stays the single primary action on Day plan. The
  starter form is inline: input + `Add task` + `Cancel`; Enter and Escape act
  on the input only (ADR-0011).
- **After an action:** the strip is replaced for 5 seconds by a plain
  confirmation line (`.prompt-slot-confirm`, shared by every slot prompt); a visually hidden polite live
  region in `DayPlanBody` announces it, and focus moves to `Start focus`.
  `Show habit` highlights the habit's row with the focus tint
  (`--color-focus-soft` / `--color-focus-border`), not a status color.
- **Responsive:** text and actions sit side by side and wrap; below 900px the
  actions (or the form) take the full width, right-aligned.

### Weekly review prompt, footer and One change line (RFC 0003, 2026-12-13)

The weekly review prompt is the slot's second prompt: after RFC 0004's
cold-start prompt, before the drift nudge. It only ever asks about last week.

- **Strip:** `.review-nudge` shares the drift strip's flat hairline card
  (`--bg-card`, `--border-subtle`, 14px radius, no colored edge) through
  grouped selectors, under its own class names. Title `Weekly review`
  (`--text-body`, 600), then one sentence (`--text-sm`, `--text-secondary`):
  `Last week is ready to review. It takes a few minutes.`, `Your weekly review
  draft is ready to finish.`, or `Missed a few weeks? Start fresh with last
  week.` Never a count of missed weeks, never a red overdue state.
- **Actions:** ghost buttons (`.review-nudge-btn`, the drift button's style):
  `Start review`, `Continue review` or `Review last week`, then `Not this
  week`. `Start focus` stays the single primary action on Day plan. After
  `Not this week` the slot's confirmation line (`No review reminder this
  week.`) takes the strip's place for 5 seconds and is announced in the polite
  live region; focus moves to `Start focus`.
- **One change line:** `.today-one-change`, directly under the slot, full
  width, a plain text row with no surface or border. `This week's one change:`
  in `--text-muted`, the answer in `--text-secondary` (500), one line with an
  ellipsis and the full text in its tooltip, then a 28px ghost icon button
  (`X`, "Hide this week's one change") that hides it for the rest of the week.
  It shows on the empty plan too, and it is not a prompt.
- **Current cycle footer:** `.today-review-callout` is a `<button>` (it was a
  clickable `div`) with the same `--text-sm` 500 `--color-primary` link styling,
  a chevron, and a focus ring. Its copy names last week's state: `Last week is
  ready to review`, `Finish last week's review`, `Last week reviewed`, or a
  plain `Weekly review`.
- **Responsive:** as the drift strip, below 900px the actions take the full
  width, right-aligned. The footer moves with the Cycle panel (into the bottom
  strip at 900–1100px).

### First-Win, the empty plan and the cold-start prompt (RFC 0004, 2026-12-14)

`Day plan` never swaps its body for an empty state. `Today`, `Habits` and
`Current cycle` always render; only the `NOW` grid area (`grid-area: now`)
varies: `.first-win` while the setup is open, else the `NOW` card, else
`.today-nothing-queued` (rendered once the day's data is in, so a brand-new
user never sees it for a moment before First-Win opens). All three are flat hairline cards (`--bg-card`,
`--border-subtle`, 14px radius, 20px 22px padding) and follow the `NOW` card's
placement at every tier: top of the hero row at 1100px and wider, full width on
top at 900 to 1100px, first in the single column below 900px.

- **First-Win setup (`.first-win`):** title `Start <Month> with one measurable
  goal` (`--text-heading`, 600; the month Day plan is on, so January in the last
  days of December), then `Step 1 of 2: Objective & key
  result` in `--text-sm` `--text-muted`. Each field is a label (88px,
  `--text-secondary`) beside a `.drift-nudge-input`; `Track by` reuses the key
  result draft controls (`KrDraftControls`, styled by `src/styles/kr-draft.css`
  so it looks right when this is the first screen a user opens, before the
  lazy Objectives screen loads) and defaults to `Pomodoros`, target 20, here
  only. **One primary action per step:** `Next: add first action` in step 1,
  `Start focus` in step 2; `Skip` (`Cancel` when the user opened it with `Set a
  goal`) and `Save for later` are ghost buttons. A `Habit` key result adds a
  `Habit` name field (it follows the key result's title until edited), the
  primary button reads `Create goal`, and there is no step 2 (the field says `New
  habit`, because it makes one). Each step has one primary action (`Next`, `Create goal` or `Start focus`),
  the designed exception to Day plan's one primary; a primary that cannot run
  yet is `aria-disabled` (dimmed, `not-allowed` cursor, the same muted label
  under a pointer, like the Objectives screen's Create) rather than `disabled`,
  so it stays reachable and pressing it, or Enter in a field, says what is
  missing and focuses it. The hint is a `role="alert"` paragraph that is a new
  element each time (said again on a repeated press), tied to its field with
  `aria-invalid` and `aria-describedby`, and cleared when the user types or
  changes the type. Step 2's task field has an example for a placeholder, not the
  key result's name: its header already names it, and a long name clipped in a
  focused input. After the goal is
  saved the way out of step 2 is `Skip`, never `Cancel`. `Skip` and
  `Cancel` are never disabled by a save in flight (Rule 3); the buttons that
  wait on one are, and the form says `aria-busy`. Errors use `--color-risk`
  text. Below 900px a label sits above its field and the input
  must not keep its row `flex-basis` (`flex: none`), or that basis becomes the
  input's height in a column.
- **Focus and announcements:** opening the setup focuses the objective field;
  step 2 focuses its task field; closing the first-launch tour (the App fires
  `myokr-walkthrough-closed`) moves focus into the setup instead of the page
  body; `Create goal` on a habit highlights its row in `Habits` and focuses it.
  Escape leaves the setup like `Skip`/`Cancel` (an open Select takes it first,
  an open popover closes first from anywhere in its group, and Escape while an
  input method is composing, or the keyCode 229 WebKit fires after it, does not
  count). Leaving gives focus to the first control that is left,
  or back to `Set a goal` when the user opened the setup with it. Saving, closing
  (skipped, cancelled, or closed while a save still runs) and goals arriving by
  sync are announced in the polite live region. The key result controls
  (`KrDraftControls`) are keyboard and screen reader usable: the target box is a
  popover button (`aria-expanded`, its name carries the value), the popover is a
  dialog that takes focus, closes on Escape or when focus leaves its group, and
  gives focus back to its box (the Objectives screen's key result row does the
  same, and a derived key result, whose value box is locked, opens its target
  popover from its progress line, a keyboard control); the stepper's value is spoken once the user pauses, not on every
  hold-repeat tick; the derived current value is a disabled box that says it is
  counted automatically.
- **Empty plan card (`.today-nothing-queued`):** `Nothing queued for today.`
  (`--text-heading`), the starter form when a task can move a key result (the
  input takes its own row so the key result's name in its placeholder is not
  clipped; `Add task` and `Go to Tasks` sit side by side under it), and
  `Go to Tasks` alone otherwise. The form steps aside while the slot shows a
  prompt that offers its own task rescue, never while it has text or focus, so
  the plan never shows two starter buttons.
- **Current cycle with no goals (`.today-cycle-empty`):** `<Month> has no goals
  yet.` (`--text-sm`, `--text-muted`) and two link-styled actions with a `+`
  icon in `--color-primary`: `Copy <Previous month>'s goals` (only when an
  earlier cycle has goals) and `Set a goal`. While the setup is open the card
  shows its text only: one ask at a time. "This month" is the cycle that holds
  today's week, so in the last days of a month it is already next month's.
- **Cold-start strip:** the drift strip's surface and classes with
  `.cold-start-nudge` (`data-prompt="cold-start"`). Title, then a grey `Not
  started` label in `--text-muted` (words, not color; amber and the status
  colors are not used), then `No progress yet this cycle.` and a hint that
  follows the key result (`One focus session gets it moving.`, `Finishing one
  task gets it moving.`, `One tick of <habit> gets it moving.`) and the rescue
  question. It never says a key result lapsed. Ghost buttons only: the rescue
  and `Not this cycle`.
- **First-progress line (`.today-first-move`):** the One change line's
  styling, directly under the slot and above the One change line:
  `First progress this cycle: <key result>, 1 of 20 pomodoros.` with a 28px
  ghost `X` that hides it for the day. A line of text, not a card, not a
  prompt, no confetti.

## Icons

- **Library:** `lucide-react` — the single icon set. The sidebar's hand-inlined
  SVGs are already Lucide paths and migrate to Lucide components.
- **Size/stroke:** 16px nav/content icons (the review's "16px stroke icon set"),
  18px for top-level nav glyphs, `strokeWidth` 1.5–2, round caps.
- **Timer action icons are solid, not outline (2026-08-15):** every pause/start
  action button — the Session tab's Pause/Start, the global Session widget's
  ring button, Task detail's "Start focus", and the Day plan NOW card's "Start
  focus" (the original precedent) — renders its Lucide `Play`/`Pause` with
  `fill="currentColor"`: a solid play triangle / two solid pause bars. At
  action-button size a stroked outline reads as a disabled ghost. Guarded by
  fill-attribute assertions in `tests/focus-session.spec.ts` and
  `tests/session-widget.spec.ts`.
- **No emoji for UI affordances.** Emoji are replaced by Lucide components
  (🍅→Timer/Play, 🏆→Trophy, 🔥→Flame, 📊→ChartBar, 📅→Calendar, 📖→BookOpen, …).
- **Logo:** the 🎯 emoji becomes a gradient-filled Lucide `Target` — the one
  surface where `--accent-gradient` is permitted.

## Empty states

Shared `<EmptyState>` primitive: icon + heading + message + **3 one-click starter
actions**. An empty state must offer a next step, never a dead end.

Applied to: Review ("do 2 reviews first" → starter actions), OKR empty. `Day plan`
no longer uses it: an empty plan keeps its panels and shows the `Nothing queued
for today.` card (RFC 0004 section above). Habits
shipped its own take on 2026-08-08 (tracker): the starter suggestions became an
**always-visible** `SuggestedHabits` chip panel (mockup authority) — see the
Habits tracker section below.

**Cloud Sync:** the five-step Dropbox developer-console tutorial is replaced by
the EmptyState pattern, with the bring-your-own-app-key flow behind an
"Advanced" disclosure. True one-click connect (bundled Dropbox key + Tauri
deep-link) is deferred — see ADR-0010.

## Menu component (Select) — 2026-08-23

`Select` (`src/components/shared/Select.tsx`) is the app's **single menu
component** — every dropdown is an instance of it (see ADR-0018). The
review tab's `CycleWeekPicker` is a composed two-level menu built on this
anatomy, not a Select variant (ADR-0018 addendum, 2026-09-07). Boxed
variant for form / toolbar / cell pickers; `bare` for compact inline badge or
dot pickers (KR mode, priority dots), where the badge itself is the
affordance (no chevron) but the panel, states, and keyboard behave the same.

**Trigger anatomy** `[ icon ] text [ chevron ]` — icon only when the value
has a colour/glyph identity (priority dot, KR swatch, bucket icon); without
one, text sits at the same 11px left inset. Text is the current value at
0.72rem `--text-primary`; the empty state is an **imperative placeholder**
in `--menu-placeholder` ("Link a key result"). Chevron never disappears on
boxed triggers and rotates 180° while open. Metrics: **32px** high (40px
≤900px), 8px radius, 11px side padding, 8px gap; width hugs content,
ellipsis past 220px, never wrap.

**States.** Rest `--menu-bg-rest` + 8% white border + `--menu-chevron-rest`
chevron → hover `--menu-bg-hover` + 16% border + `--menu-chevron-hover`
(120ms) → **pressed-open** `--menu-bg-open` + 1px `--color-primary` border +
3px cyan ring (`color-mix` 30%), held while open — press and open are one
state. Disabled: 40% opacity, no hover lift, chevron stays.

**Panel.** 5px padding, 34px rows at 7px radius, 1px between rows, ~5 rows
then scroll. **Exactly one chosen row** — cyan tick + 10% cyan tint; the tick
wins over any trailing label on that row. Hover row: 5% white fill. Trailing
slot: quiet mono hint/count in `--menu-hint` — tick *or* label, never both.
Below a divider: the clear row (dashed icon placeholder, secondary text),
then action rows (fire a callback without changing the value). Panel min-width
= trigger width, 280px cap, entrance `sel-slide-down` 150ms, 6px gap.

**Behaviour.** Click commits and closes; **Esc closes with focus returned
to the trigger**; outside click closes unchanged and focus follows the click
(refocusing on outside click would steal focus from the thing clicked).
Keyboard is the full listbox pattern minus type-ahead (ADR-0011):
↑/↓/Home/End rove, Enter/Space commit. The panel is **portaled to
`<body>`**, fixed-positioned from the trigger rect (repositioned on
scroll/resize, flips above near the bottom edge), stacked above the modal
layer. The portaled panel sits at **z 2100** (raised 2026-09-07 from
1100 — Selects inside modal overlays (z 2000, e.g. the review's
link-sessions modal) were unclickable beneath them). Single-select, no
search; an empty option list
renders a quiet "No options yet" row. Menu icons are 14px (remove × 12px) —
the dense meta-size surface is the exception to the 16px content-icon rule.

**Tokens.** The `--menu-*` block in `global.css` is the only place the menu
hex values live; screen CSS uses tokens and `color-mix` only. "All X" filter
sentinels are normal chosen-able rows; the clear row exists only on nullable
links. Migration per `.scratch/custom-select/`.

## Verification

Screenshot tests in `tests/screenshots.spec.ts` carry `toHaveScreenshot()`
assertions at **1280×800** for all nine screens, plus a **1024×720** snapshot
covering the collapsed icon-rail state. Baselines regenerated once when 1a lands;
after that, unintended visual drift fails CI.

## Focus group screen — per-screen rules

Decided in the Focus-group grilling session (2026-08-04); desktop only. The
Focus group (Day plan / Session / Habits) is **one screen with an in-content tab
strip**, mirroring the Plan group's structure — see
[ADR-0014](./adr/0014-focus-group-consolidated-screen.md). This is a **shell**
change: the three existing screen bodies are embedded behind the tabs unchanged,
not redesigned. **Structural parity only** (not mockup-exact), consistent with
the Today screen (1b).

### Shell

| Slot | Rule |
|---|---|
| Header title | **Today's date, day-first**, real (never hardcoded): `{Weekday}, {D} {Mon-short}` → "Tuesday, 4 Aug". The old "Today's Focus" label is dropped. (Today's code builds this `en-US`, which prints month-first "Aug 3"; switch to day-first.) |
| Header action | **"Plan day"** button (renamed from "Replan day"; opens the preview-and-commit modal). **Cyan-outlined accent** (2026-08-16 revamp): `Asterisk` icon (six-spoke starburst, per the 2026-08-17 reference), `--color-primary` border/text, semibold, gap-2 — still **outlined, never solid**, so the NOW card's "Start focus" remains the single primary CTA (`--color-primary`) on the Day plan screen. **Day plan tab only** (2026-08-08 feedback): Session/Habits keep the date title with an empty right side. |
| Tab strip | `Day plan` · `Session` · `Habits`, reusing the `.plan-tab-strip` / `.plan-tab` styles for parity with the Plan group. |
| Cycle slot (right of tabs) | **Static text** "May cycle · week N of M" via `cycleWeekLabel()`. **Not a dropdown** — Day plan is today-scoped, so there is nothing to filter (unlike the Plan group's cycle-week dropdown). |

### Tab badges

| Tab | Badge | Rule |
|---|---|---|
| Day plan | none | A dashboard, not a list — no count. |
| Session | `live` | Shown while `isRunning` — any phase, focus or break; hidden when idle. |
| Habits | `4/21` | **This week's** completion ratio — `{completed scheduled cells}/{scheduled cells this week}` (habits × 7, implicit every-day scheduling). Same math as the week matrix. **Hidden when there are no habits** (no `0/0`). *(2026-08-08: was the daily `2/3` ratio; the tracker made the badge weekly.)* |

### NOW card status pill (2026-08-16)

Decided in the NOW-pill grilling session. The Day plan NOW card's status pill
**mirrors the linked KR's confidence, verbatim** (`CONFIDENCE_META` labels) —
KR health, never day-scoped task progress (the pomodoro segments one row below
already carry that). Three visual states: green `on-track` (`--okr-on-track`)
for `on_track`, red `at-risk` (`--color-risk`) for `at_risk`/`off_track`, and
**neutral gray `not-set`** (`--text-muted` + `color-mix()` tint) for
`not_set` — unknown ≠ healthy, so "Not Set" never wears green. (`at_risk` and
`off_track` deliberately collapse to the one red here, unlike the OKR screen's
confidence table, which keeps their two hexes distinct.) A task with
**no KR link shows no pill at all**: "On Track" with nothing to be on track
against is a false positive (the old code's unreachable `At Risk` fallback
always printed "On Track"). The pill is non-interactive, and UP NEXT rows
stay label-free — only the current commitment carries a status. Guarded by
class/text/color assertions in `tests/focus-shell.spec.ts`.

### Session tab ↔ global SessionWidget

No change to the existing architecture. The global `SessionWidget` already hides
when `activeSection === 'session'` (the full timer is on screen) and its "Open"
button navigates to the Session tab; the Session tab's `live` badge mirrors the
same `isRunning` flag the widget uses.

### Plan-day modal (2026-08-16)

The Day plan tab's **"Plan day"** header action opens a preview-and-commit modal
(`PlanDayModal`, ~640px, 86vh, internal scroll) instead of silently replanning.
Decided in the plan-day grilling session:

- **Open = fresh deterministic ranking** (reset semantics, no exclusions —
  previously-skipped tasks reappear); the tie-shuffle lives on the modal's
  explicit **Re-rank** action, which also discards manual edits. With no
  genuine ties and no edits the recompute is identical — the button flashes
  **"No changes"** rather than looking dead. The saved plan is untouched until **Accept**;
  X/Esc/overlay-click are true cancels. Snapshot-on-open — no live re-sync.
- **Accept writes only `TodayPlan`** (localStorage): `taskIds` = in-capacity
  order, `skippedIds` = declined candidates, so the dashboard's budget top-up
  can't silently re-add a task the user saw in overflow and passed on. No
  bucket/CRDT writes — the source-bucket badges (TODAY dark, THIS WEEK /
  FROM BACKLOG slate — **not amber**, amber is streak-only) are display-only.
- **Capacity bar** = committed pomos (`completedToday + Σ in-list slices`) over
  the daily budget; fill is solid `--color-primary` (no gradient), caps at
  100%, and switches to `--color-risk` when over. The CAPACITY REACHED divider
  (risk color, dashed flanks) is the in/overflow boundary, hidden with no
  overflow. The in-capacity list is **budget-bounded — `MAX_CARDS` does not
  apply** (it stays a dashboard auto-fill constraint).
- **PINNED** (cyan) is display-only on row 1 — the future NOW task. Card ratios
  use the canonical `displayedPomoCount` position derivation. **Reorder is
  click-select** (grip pick-up → row click places above → Esc cancels the pick
  before closing the modal) — same WKWebView constraint as sub-tasks. Row menu:
  *Pin to top* · *Move to overflow*. Overflow cards: title + KR/priority line +
  *Add anyway* only.
- Footer note names the real algorithm: "Ranked by importance (priority, key
  result, bucket) and deadline urgency." (OPT-A Eisenhower-gated scoring,
  ADR-0021). Deadline labels (`Overdue`, `Due today`, `Due tomorrow`, `Due Dec 9`)
  render inline in `.planday-card-sub` / `.planday-overflow-sub` (using
  `--color-risk` for overdue / due today, `--text-secondary` for upcoming —
  never amber, and never as a 3rd pill on `.planday-title-line` so titles stay
  readable).

### Responsive

The bodies inherit their existing rules — Day plan from the
[Today screen (1b)](#today-screen-1b--per-screen-rules) three-tier grid; Habits
its 860px state. The new shell mirrors the Plan-group shell. Two Focus-specific
rules:

- **Padding parity (hard constraint):** the Focus shell's top / right / bottom /
  left padding **must equal the Plan-group shell's exactly**, at all three
  responsive tiers (≥1100 / 900–1100 / <900). Asserted by a visual-regression
  baseline so drift fails CI.
- **Cycle text** hides at `<900px` (drawer sidebar, single column); the tab row
  stays. An exception to the global "nothing is hidden, only re-stacked" rule —
  a tab-row context label has nowhere useful to re-stack to.

### Verification

New `toHaveScreenshot()` baselines at **1280×800** for the Focus shell on each
tab (Day plan / Session / Habits), plus the **1024×720** collapsed-icon-rail
state. Padding-parity against the Plan group is asserted in the same suite.


## Habits tracker (2026-08-08) — per-screen rules

The Habits tab is a full tracker: a weekly/monthly completion matrix, one-click
suggestion chips, and a 30-day consistency panel. Desktop-only; the data model
is unchanged (`Habit = {id, name, status, ticks, createdAt, updatedAt}` — no
frequency/category fields, so **scheduling is implicit every-day**).

### Layout

- Header: `Habits` title · **[Week] [Month]** segmented toggle (Week default) ·
  `+ New habit` CTA (`.btn`, cyan `--color-primary`, the screen's single primary
  action). The CTA **expands** the existing inline input (type + Enter/Add) —
  no modal. Cycle context ("May cycle · week N of M") is already rendered by the
  Focus shell's tab strip (`cycleWeekLabel()`); the tracker does not repeat it.
- Matrix card: `HABIT | Mon..Sun | STREAK`. Each week block carries its own
  full header with the weekday **and day number stacked in the same header
  cell** (`Mon` / `25`; today in cyan) so month view shows correct dates per
  block. Cells are **~40px rounded squares**: completed = solid habit accent +
  ✓, pending = dark container (`--bg-tertiary`) with a subtle border, future =
  dashed + faded and **inert**. Past/today cells toggle (tap again to un-tick).
  The matrix **always shows the current period — no in-card navigation**
  (2026-08-08 feedback reversed the chevron decision; history lives in the
  analytics panel). Month view stacks one Mon–Sun block per week of the month.
- **STREAK column (2026-08-08 feedback, final):** the STREAK cell counts the
  ticks **inside the visible period** — week view: the current Mon–Sun week;
  month view: per week block. No visible ticks → "0 days"; three ticks in the
  visible week → "3 days". A global consecutive run proved unreadable (it read
  "1 day" for habits whose ticks didn't form a run ending today/yesterday, and
  "1 day" even with no visible ticks). The Today screen's streak pill and the
  mobile app keep `computeHabitStreaks` (consecutive run) for their own stats;
  the matrix does not use it.
- Bottom grid: `SuggestedHabits` (left) + `HabitAnalytics` (right), two equal
  columns; single column below 900px.

### Derived habit accents (no category field)

Each habit gets a **stable accent derived from its id** — a presentation hash
over the token palette, so the same habit always has the same color and no
category field is needed (a future stored category replaces the derivation):

| Class | Accent |
|---|---|
| `habit-accent-0` | `--okr-on-track` (green) |
| `habit-accent-1` | `--color-objective` (violet) |
| `habit-accent-2` | `--accent-emerald` |
| `habit-accent-3` | `--accent-orange` (new token, added with the tracker) |

Excluded by semantics: cyan (primary action), amber (streaks), rose (risk).
The accent paints the row dot, completed cells, and analytics bars.

### Streak / amber

The STREAK column and any streak numbers use `--color-streak` amber (the streak
role — no exception). The **analytics weak-day insight banner** is the single
carve-out: amber banner, because the insight is computed from streak history
(2026-08-08; see the color-roles table).

### Suggestion chips

`SUGGESTED — ONE CLICK TO ADD` renders four **daily-shaped** templates: *Inbox
to zero · Walk 8,000 steps · Lights out by 23:00 · Plan tomorrow before
closing*. Weekly-only templates were dropped (all habits are implicitly
every-day). A chip whose exact name already exists is **hidden** (dedupe). One
click creates the habit (`want_to_form`, no ticks). The footer keeps the
original empty-state copy: *"A habit needs a cue and a size you can't fail
at…"* — the chips are always visible (mockup authority), superseding the
empty-state-only reading of the Empty states section.

### Analytics math

Rolling **30-day window ending today** vs the **previous 30 days**:
`overall % = completed / scheduled` (per habit, a window day counts as
scheduled only on/after `createdAt` — a new habit isn't charged for days it
didn't exist). Trend badge (emerald, `+N pts vs last month`; rose when
negative) is the current-window rate minus the previous window's; **hidden when
either window has no scheduled days**. Per-habit bars use the derived accent.
Weak-day insight = the lowest-rate weekday with data, shown **only when it is
strictly below the best weekday** (an all-100% week has no weak day). Empty
state when nothing was scheduled in the window.

### Responsive

Bottom panels stack at ≤900px; matrix day cells shrink to 2rem (from 2.5rem)
at ≤900px; **row actions (status select + delete) are always visible at ≤900px**
(hover-reveal only applies above — touch devices have no hover; 2026-08-09 PR
feedback). Nothing else re-stacks — the matrix stays a matrix ("nothing hidden,
only re-stacked").

## Progress / Analytics screen — per-screen rules

### Cycle weeks are exclusive (2026-09-04)

A boundary week (the one containing the 1st of the next month) belongs to
the cycle it *opens*, never the one it closes — `getExclusiveCycleMondays`
(`src/lib/cycle-windows.ts`) drives the SESSIONS PER WEEK chart, the
cycle-vs-last-cycle KPI windows, and the tab strip's week filter. Without
this, a week like Aug 31–Sep 6 2026 counts toward both August and September
and the trajectory badge double-counts it ("0 vs last cycle" when the prior
month had no data of its own). The Plan tabs derive weeks their own way
(`getCycleWeeks` in PlanTabStrip).

**Superseded (2026-09-07, ADR-0019):** this used to be a deliberate *split* —
the weekly-review week picker kept the intersect rule (`getMondaysForCycle`)
while analytics went exclusive. The shared tab-strip week selector ends that:
every Progress tab, the weekly review included, lists exclusive weeks. Legacy
reviews created under the intersect rule must still resolve to exactly one
week/cycle (pinned by test).

### SESSIONS PER WEEK tooltips (2026-09-04)

Cycle week bars carry the week summary (`31 Aug – 6 Sep · 25 sessions ·
16h 40m`, or `Not started yet` for unstarted weeks) in the **native
`title` only**. A floating custom tooltip shipped alongside it briefly and
was removed for duplicating the same text — don't reintroduce one. Pinned by
the "cycle week bars keep only the native title tooltip" spec test.

## Weekly review revamp (2026-09-07) — per-screen rules

Three fixed steps (Week at a glance → Score key results → Reflect) per
[ADR-0019](./adr/0019-three-step-weekly-review-autosaved-drafts.md); glossary
in `CONTEXT.md`. Desktop-only; no mobile port.

### Tabs & header

- Progress tabs become **Focus analytics · Objectives · Weekly review** (the
  Objectives tab holds the moved progress-over-time chart; distinct from the
  Plan group's Objectives screen). The sidebar items match the tab labels.
  **Superseded 2026-09-12 (R3):** the Objectives tab no longer hosts the
  progress-over-time chart — it is the pace-marked objectives board (see the
  Objectives tab (R3) section); the chart component was deleted.
- Header h1 is `Week of {d}–{d} {Mon}` on **Objectives and Weekly review
  only**; Focus analytics keeps its cycle-overview/week-drill-down header
  logic. Eyebrow stays `PROGRESS`. **Superseded 2026-09-12 (R3):** the
  Objectives h1 is now the **cycle name** (stored name verbatim, e.g.
  "September 2026") — its picker scopes a whole cycle and there is no week
  dimension on that tab. Weekly review keeps the week h1 unchanged.
- The Weekly review tab carries a `step N/3` badge mirroring the step in view
  for the selected week — hidden when that week's review is finished (a
  finished review has no steps; the summary clears the badge).

### Step rail & wizard chrome

- Left rail: numbered items (1 Week at a glance, 2 Score key results, 3
  Reflect); completed steps show a check. **Freely clickable** — no gating;
  unscored KRs don't block Finish. A week with a draft lands on its first
  step with unanswered work.
- The rail and the week card travel as **one sticky sidebar unit**, capped
  to the viewport, with the card **anchored to the sidebar's bottom** — the
  same arrangement while reviewing and reviewed (they used to differ: 12px
  under "Reflect" vs 364px down the column). Each carrying its own sticky
  offset slid the card over the rail's last item once a long step-2 list
  scrolled. ≤900px the sidebar stacks statically above the pane.
- Save indicator top-right: `Nothing to save yet` (no edits) → `Saving…` →
  `Saved just now` (check icon, success color). Footer: `Step N of 3 · …`
  left, Back + primary action right (`Score key results` / `Continue to
  reflection` / `Finish review`).

### Week at a glance (step 1)

- Four stat cards — Sessions (+ delta vs last week), Focus time (+ per-day
  average), Tasks done (of KR-linked cohort + `N carried`), Habits % (+
  missed weekday names). **Habits % uses neutral/success color — never
  amber** (amber is streak-only; no carve-out added).
- SESSIONS PER DAY bars reuse the Analytics bar styling + one rule-based
  insight sentence (peak day; light-days ∩ missed-habit-days).
- KEY RESULTS THAT MOVED panel: per-KR delta rows — green `+`, rose `−`,
  neutral `0` — plus the "N other key results had no linked sessions"
  footnote. Values are **as-of week start/end**, computed whether or not a
  review exists.
- Unlinked-sessions banner (attention token, not amber) with the **Link
  sessions** button; hidden when the cycle has no derived-mode KRs.
- The IMMEDIATELY previous completed week's One-change answer renders as
  "Last week you committed to …" — never an older week's, and a blank
  answer in that review shows nothing.

### Score key results (step 2)

Row anatomy per R2 (2026-09-10; the dense-row decision — a card per KR cost
~850px, so 8 KRs scrolled ~7k px). **One card holds every KR**, rows divided
by hairlines, each row three lines (~120px; a row carrying the at-risk streak
warning adds one line):

- **Line 1** — objective eyebrow (muted, own line) · KR name · then
  right-aligned `delta chip` · `52×32 value box` · `/ {target}`. Targets
  render the **bare number — no unit** (the KR name states it). No cyan
  border/glow on the box.
- **Line 2** — the row's controls on one baseline: confidence chips, then the
  linked-tasks disclosure and **`Add note`** pushed right.
- **Line 3** — only when needed: the expanded linked-tasks list, then the
  streak warning (R2's placement — a warning follows the row's own content).
- Confidence chips are **content-width and left-aligned** (never stretched to
  equal columns).
- The KR name renders **once** and is **muted when the KR is unscored**
  (`confidence === not_set`) — the recess signals "still to score", not "no
  movement" (R2 dims its chip-less row while its `no change` row stays
  bright; the grey delta chip carries the unmoved signal).
- **No `Previous → Current` panel.** The delta chip carries the change;
  `previousValue` stays stored (the summary's Change column uses it).
- **No `"How confident are you?"` label** — the chips are self-evident (none
  in the reference design).
- **Confidence chips are `On track / At risk / Off track`** — canonical
  labels; the reference design's "Confident / Unsure" was rejected (history +
  mobile parity). Idle chips are a **1px neutral outline**; the selected chip
  takes a **confidence-tinted fill and a coloured label**. The selected
  at-risk tint is **rose** — the old amber tint (`rgba(234,179,8,.1)`) broke
  the amber-is-streak-only rule and is gone. Unscored = `not_set`, no tint
  (honest — `N of M scored` in the footer reads the same state).
- **No `AUTO` badge.** Derived KRs still render read-only (decision 3) as a
  boxed value visually identical to the manual input, carrying
  `title`/`aria-label` "Computed from your tasks" — the step subtitle
  ("Values carried over from your tasks") explains it once.
- **Notes** are a collapsed **`Add note`** disclosure that expands on click
  (the stored `entry.note` survives; free-text commentary belongs here, not
  as an always-open box). A true two-way toggle: it starts collapsed, reads
  `Note` instead of `Add note` once the row has text, and closes again.
- Per-KR linked-tasks detail survives as a compact inline control on the
  controls line, expanding to the full-width list below it; rendered only
  when that KR has linked tasks.
- At-risk streak banner per qualifying row: "Flagged at risk N weeks
  running." — no task-level clause (the reference design's "the same three
  tasks have carried over each time" needs per-review task snapshots we
  don't store).
- **Density bar**: a plain row is ≤130px at 1280×800, so with 8 KRs three rows
  stay in frame (pinned by test). The footer sits after the *last* row, so it
  is in frame only for a short cycle — the reference design's 2–3 KR case,
  also pinned.
- Kept deliberately against the reference design: the **objective eyebrow**
  (the only place naming which objective a KR belongs to).
- Steps 2–3 show the "This week" sidebar card: sessions / focus / tasks /
  habits %, plus `N linked to this cycle's KRs · M unlinked or other cycles`.

### Reflect (step 3)

- ≤3 prompts, rule-generated: at-risk streak → biggest positive mover →
  always **One change for next week?** ("Surfaces in next week's review"
  hint); `free` fallback when nothing notable. Answers autosave into the
  structured `prompts` array (never the legacy `reflection` string).

### Finished review summary (round 3, 2026-09-09)

A completed review renders one stacked page — the read-only wizard no longer
exists as a view state (ADR-0019 amendment; glossary: Finished review
summary).

- Left column: the three step names as **checked, non-clickable markers**
  (green check circles, no hover, no cursor — the content is all on the
  right) and the **That week** card pinned to the column's bottom ("That
  week", not "This week" — the week is over).
- **Key results as scored** panel: the review's *recorded* entries as a
  table (Key result / Value / Change / Confidence), capped at 3 rows with a
  `Show N more key results` toggle; panel meta is the bare `N of M` count
  (the panel title already says "as scored"). Deltas read
  "that week" (they are history, not this week's news).
- **Reflection** panel: prompt → answer pairs; an empty answer reads
  "No answer".
- **Where the pomodoros went** panel and the **That week** card read the
  review's **stored stats** — frozen at finish; retro task-linking must not
  rewrite what was reviewed (habits % is the one computed value — the review
  never stored it, and habit history is stable). The sessions-per-day chart,
  key-results-that-moved panel, and commitment line do **not** appear (the
  edit wizard keeps them).
- Header: "✓ Reviewed" chip beside the h1 and a `Completed Sun 26 Apr, 20:14`
  line under it (local time; completed-date only — duration tracking
  rejected). The save indicator and wizard footer are absent. The
  summary-head helper reads `Read-only · Reopen to change anything`.
- **Top-right slot**: a finished review puts the **Reopen review** button
  (pencil icon, outlined, 40px tall) there, **bottom-aligned with the header
  block** so it sits on the completed line rather than the title row; the
  `Cycle closed {date}` badge keeps the slot only when the selected week of
  a closed cycle has no finished review.
- Summary styles live in `review.css` under `rw-summary-*` / `rw-done-*` /
  `rw-pomo-*`; ≤900px the left column re-stacks horizontally above the main
  pane.

### Responsive

The wizard re-stacks on the 2a tiers: ≤1100px — stat cards 2-across; ≤900px —
rail becomes a horizontal strip above the main pane, glance columns stack,
footer buttons go full-width, and step 2's rows wrap (the KR name takes its
own line; delta · value · `/ target` stay right-aligned); ≤560px — stat cards
1-across. (The wizard CSS lives in `review.css` under the `rw-*` prefix.)

### Drafts, entry gating, reopen (2026-09-07 round 2; immutability reversed 2026-09-09)

- **Finished weeks only**: a week is reviewable once its Sunday has passed;
  the CycleWeekPicker lists unfinished weeks disabled, and the old
  in-progress/future guard cards are gone.
- Edits autosave (debounced ~1 s) into a draft `WeeklyReview` (`completedAt`
  undefined); **Finish review** stamps it and triggers KR sync. Drafts are
  invisible to the chart, streaks, and sync — and resurface as a **Draft**
  hint on the picker's week rows.
- **Completed reviews render the Finished review summary** (see above) —
  the whole review on one page — and are **reopenable** (round 3,
  2026-09-09; reverses the round-2 immutability): a confirmed **Reopen
  review** returns the review to a draft — the editable wizard comes back
  with every answer, draft exclusions apply (the week's chart point drops;
  no streaks or KR sync), and re-finishing re-stamps with a
  latest-completed-review-wins sync, so an older week can never clobber
  newer values. Late completion of unreviewed finished weeks stays
  possible.

- **The review tab's picker trigger is 40px tall** (`cwp-trigger`) — a
  first-class control on this tab, taller than the compact 32px Select
  elsewhere (round-3 UI feedback).
- The wizard content region carries **no wrapper surface** — the legacy
  `.review-wizard` card background is gone; the step panels are the only
  raised surfaces and sit directly on the page background (round-3 UI
  feedback, matching the mockup's panel-on-page structure).

### Cycle picker (review tab only)

The Weekly review tab's own two-level selector (`CycleWeekPicker`,
2026-09-07, reworked after round-3 user feedback): cycle rows newest-first —
meta = `N of M reviewed` in sans `--text-secondary` (counts completed
reviews only; drafts don't count), cycles with zero finished weeks are
**fully disabled** (no chevron, no hover, unexpandable; zero-*reviews* but
finished-week cycles stay expandable for late completion). Cycle rows
carry **no tick** (2026-09-09 round-4: the leading check read as clutter —
the trigger reads the selection and the selected week's row keeps its
tick). Commit happens
on **week rows only** — cycle rows steer an **accordion weeks block nested
inline** beneath the expanded cycle (no separate bottom section): rows read
`Week 5 · 24–30 Aug`, trailing status `Reviewed` / `Not reviewed` / `Draft`
/ a cyan `This week` chip on the in-progress week; the selected week's tick
wins over the trailing label. The Draft hint alone is cyan
(`--color-primary`) — it flags actionable work. Disabled cycles are also
excluded from search. A past cycle shows the derived
`Cycle closed 26 Apr` badge beside the week h1 (Sunday of the last
exclusive week). Expansion is browsing state and may differ
from the selection — the check follows the selection, the highlighted
expanded row already names the cycle whose weeks show (no separate label
line, 2026-09-09 round-4), and the trigger keeps reading the selected path
(cycle label via `cycleDisplayName` — `April cycle · week 4 of 4` (since 2026-09-13; the Plan group's own strip still shows stored names)). Search appears beyond 6 cycles (cycle
name/year + week date spans; a visible filter field, not type-ahead per
ADR-0011). Panel: left edge aligned to the trigger and clamped to the
viewport, list capped at 440px with internal scroll, selected row scrolled
into view on open. Keyboard: ↑/↓/Home/End rove, → expands, ← collapses,
Enter commits (cycle) / picks (week), Esc closes with focus returned to the
trigger. Meta/status text is sans (2026-09-08 round-3: the C1 mono trailing
hint is deliberately not used here). Focus analytics keeps the strip's week
Select; since 2026-09-12 (R3) the **Objectives tab has its own cycle-only
picker** (a 32px Select reading the cycle name, no week option) — one
selector per tab, never two, and no shared range.

## Objectives tab (R3, 2026-09-12) — per-screen rules

The R3 build spec, matched literally (mockup-exact fidelity like the
flagship screens; JetBrains Mono stands in for the spec's IBM Plex Mono per
the Typography rule). Domain terms — **Pace marker, Pace status, Cycle
roll-up, Trajectory, Projected landing, Diagnostic callout** — live in
`CONTEXT.md`; the derive-don't-store decision is
[ADR-0020](./adr/0020-pace-status-derived.md).

- **Tokens.** Every literal hex of the spec is named **once** in the scoped
  `--obj-*` block on `.obj-board` (the completed-strip `--ct-*` precedent):
  card fill `#10141A`, spec text ramp `#EDF0F5 → #3F4753`, emerald
  `#34D399`, pace amber `#F5A524`, red `#F87171`, bright cyan `#67E8F9` —
  separate from the semantic tokens (streak amber `--color-streak` is a
  different value and is not reused). Everything else references the block;
  zero raw hex outside it.
- **Pace marker** sits at the cycle-elapsed percent — days-based over
  [first exclusive Monday → Cycle closed date] — on **every** bar
  (objective, KR, roll-up) and in the list header meta
  (`pace marker at N%`). Past cycles pin at 100%. Never a weeks-based
  calculation (the spec's "62% at week 4 of 5" is only reachable days-based).
- **Pace status is derived, never entered** (ADR-0020, amended 2026-09-12):
  **Ahead of pace** strictly above the marker, On pace within 5 points
  below, Behind pace below that, At risk more than 20 below. Exact strings
  `Ahead of pace / On pace / Behind pace / At risk` — never Confidence's
  On Track / Off Track, and pace-"At risk" is unrelated to
  confidence-"At risk". **Zero is not green:** a 0% value renders grey bar +
  grey percent + grey-tinted pill; the pill label stays the derived status.
- **Bars.** Objective fill wears its status hue (Ahead shares the on-pace
  green `#34D399`; the Ahead pill alone takes the lighter `#6EE7B7` tint);
  KR fill is cyan when not behind and amber otherwise (two-state by spec —
  the design's at-risk KR shows amber); the roll-up fill is always cyan.
  Ticks: `rgba(255,255,255,.34)` on objective/roll-up bars, `.28` on KR
  bars, 1px wide, overhanging the track by 3px top and bottom, layered
  above the fill.
- **Grids reserve their columns** (`18px 1fr 150px 96px` objective row;
  `1fr 118px 150px 96px` KR row — its fourth track stays empty so the KR
  bar's ticks line up vertically with the objective bar's) even when a cell
  is empty, so names stay on one baseline; every long name truncates with
  an ellipsis — never wraps. The row chevrons are a dense-row exception to
  the 16px icon rule: 12px at `stroke-width 2.6` (spec literal, like the
  menu's 14px icons).
- **Selection & expansion.** One objective expanded at a time; clicking an
  objective row selects it (rolled-up trajectory) and toggles expansion;
  clicking a KR selects it. Default on load: the **worst-off KR** (lowest
  Projected landing) selected with its objective expanded. Keyboard is the
  in-component listbox carve-out (ADR-0011): ↑/↓ rove rows, →/←
  expand/collapse, Enter selects.
- **Trajectory.** SVG `viewBox="0 0 380 170"`, plot x 30..370, 0%→y 128,
  100%→y 8 (so the four spec gridlines y 8/48/88/128 carry the scale —
  100/50/0), baseline y 145. The x axis always spans the full cycle
  (remaining runway visible); **every** week is labelled `W1..Wn` plus `end`
  at the closed date (amended 2026-09-12 — dots plot on their own W tick,
  never between gridlines; the live week plots on its tick with today's
  value). Weekly values are as-of week close (same math family as *Moved*).
  **Weeks with no attributed activity break the line** — no interpolation.
  Dashed white `pace needed` line 0→100 inside the plot; dashed 50%-opacity
  cyan projection from the last point to cycle close at the current rate —
  past cycles drop it. Native `<title>` tooltips on the dots only (no
  floating tooltip). Empty selection data reads `Nothing logged yet`.
- **Pace card** (WHY IT IS BEHIND ↔ PACE CHECK) always rides with the
  selection — the eyebrow switches on the selection's status (behind/at risk
  → WHY…, on pace/ahead → PACE CHECK); hidden on closed cycles. The three
  rows are pure week math (feedback round 1): needed = target ÷ cycle
  weeks; actual = current ÷ fractional elapsed weeks (elapsed days ÷ 7,
  min 1); to finish = (target − current) ÷ remaining, "N next week" on the
  last week — clamped so 0%/divisors never yield NaN. Actual average wears
  amber unconditionally (it is not a health verdict). KR selection works in
  the KR's units; objective selection in percentage points (`N pts / week`).
  The closing note counts the last finished week's **Unlinked sessions**
  ("N of last week's sessions were unlinked…"); hidden at zero.
- **Diagnostic callout:** exactly one, sitting directly beneath the
  objectives list (feedback round 1 reversed the R2b bottom-pinning — with a
  short list the pinned gap read as a rendering fault), naming the worst
  objective (lowest Projected landing); zero-progress worst takes the short
  "X has not moved in N% of the cycle" form; hidden when every objective is
  Ahead/On pace or nothing has elapsed.
- **Picker & shell.** Objectives gets the cycle-only Select (above); header
  h1 = cycle label via `cycleDisplayName` ("{Month} cycle" for default-named
  cycles, custom names verbatim — one label rule across the header,
  the pickers, and the review tab's picker — the Plan group is out of scope); no CYCLE ELAPSED block (redundant
  with the marker), no Reviewed/Reopen chrome on this tab. The R3 shell restyle (eyebrow 11px
  mono `0.14em`, 25px h1, 22px tab gap, `#727C8C` inactive tabs) is scoped
  under `.progress-header` / `.progress-tab-strip` — the Plan group's strip
  is untouched. The tab also carries the spec's own main-column frame via
  the scoped `.progress-shell-inner--r3` modifier (padding 28px 32px, 18px
  rhythm) — sibling tabs keep the shared 20px shell (cross-group padding
  parity), pinned by test.
- **Responsive (2a tiers):** ≤1100px the two-column body re-stacks — the
  analytics column becomes a wrapping card row under the list; ≤900px it is
  single-column and the objective/KR rows wrap to their two-line grids
  (chevron column reserved; nothing hidden).
- **Verification:** `tests/objectives-revamp.spec.ts` (fixed clock
  2026-09-12 → marker exactly 44%: statuses, zero-grey, roll-up math,
  selection, the pace card incl. unconditional Actual-average amber and the
  PACE CHECK switch, fill/pill color assertions (regression: the status
  class ↔ CSS selector mismatch), callout, keyboard, past/empty cycles, gap
  segments, the final-Sunday closed edge, KR/objective bar alignment) +
  the rewritten Objectives tests in `tests/progress-analytics-revamp.spec.ts`.

## Plan group screens (P1–P7) — per-screen rules

Decided in the Plan-group grilling session (2026-08-01); all rules below apply
to the desktop app. Cycle-scoped filters on these screens follow the
presentational-rollover rule — see [ADR-0012](./adr/0012-presentational-cycle-rollover.md).

> **Shared content width (2026-08-02):** Tasks and Done are no longer clamped
> by the 900px `.pomodoro-container` timer/analytics shell — a `.plan-group-shell`
> modifier widens that wrapper to `.okr-container`'s 1280px on the `tasks`/`done`
> tabs only, so all three Plan-group tabs share identical left/right insets.

### Pomo count display — position, not completed (2026-08-03)

"pomo N of M" is the pomodoro you are **on**, not the count you have
**finished** — N advances when a focus *starts*, not when it ends. Decided in
the session-widget grilling; it resolves the "count jumps during the break"
report. Root cause of the report: focus-completion and the focus→break
transition fire in one handler (`handleSessionComplete`,
`src/components/PomodoroApp.tsx`), so a *completed*-count display ticks up at
the exact instant the break begins — reading as "increased during the break."

- **Persisted truth unchanged.** `task.completedPomodoros` still advances on
  focus completion only (`applyPomodoroCompletion`,
  `src/lib/pomodoro-storage.ts`); the focus-branch increment is untouched. The
  long break uses the same branch, so it inherits this for free — no separate
  long-break case.
- **Displayed N is derived:** `min(completedPomodoros + (focusRunning ? 1 : 0),
  estimatedPomodoros)`. M is `estimatedPomodoros` (per-task), **not**
  `pomosBeforeLongBreak` — the timer-screen dot row is the *cycle* position and
  is a separate control.
- **Applies everywhere the count shows:** Tasks card `4/6`, list-view POMOS
  cell, Task-detail weekly line, and the forthcoming global session widget.
  Mobile should mirror the derivation for parity.

### Session posture — auto-break, auto-focus (amended 2026-09-26)

**Current default: both transitions auto-start.** A focus ending starts the
break, and a break ending starts the focus — one field in `DEFAULT_SETTINGS`
(`autoStartFocus` → `true`, `src/lib/pomodoro-storage.ts`; desktop only, see
ticket 02 for the mobile follow-up). The No-Task / Task-Changed confirms
still gate a focus auto-start. The manual-focus behavior survives as the OFF
variant — both toggles remain user settings; "Posture ii" in
`tests/pomodoro-confirmations.spec.ts` pins the OFF variant and "Posture
revision" pins the new chain. Existing-user wrinkle: a stored explicit value
wins, no migration — the owner flips the toggle once.

**Why revised:** the "focus doesn't auto-start after short break" report
returned with the timer frozen *mid-break* — a lost `timer-complete` event
left the clock stuck at 00:01, and the manual-focus posture made the recovery
look like a dead end. Shipped with the revision, independent of posture: a
completion whose event is lost self-heals — the running-session backend
watchdog plus the window-focus / visibilitychange reconcile
(`tests/timer-completion-reliability.spec.ts`).

**Late-completion contract (amended 2026-10-12, ticket 05).** A break whose
completion is processed late — the norm for the 15-min long break, where the
machine sleeps or the webview suspends and the one-shot `timer-complete` is
dropped — must still close out honestly AND continue the chain: the session is
recorded with its true end, the next phase is staged, and a focus auto-starts
per settings. Two rules carry this:

- **The completion guard is re-armed at every session start** (the `beginRun`
  seam in `SessionProvider.tsx`), not only by an effect keyed to the
  `isRunning` state value: a completion's stop and the next phase's start can
  coalesce into one React commit (the completion's Automerge writes block the
  JS thread past the 500 ms auto-start), in which case the intermediate paused
  frame never renders and a state-only re-arm leaves the guard armed —
  silently swallowing the NEXT session's completion.
- **An expired session heals regardless of the frontend's `isRunning` belief.**
  The reconcile completes when the backend reports 0 seconds left and the
  frontend's clock sits at its final second; the watchdog also watches a
  session *parked* there while paused (no grace — nothing left to signal it);
  and the `timeLeft === 0` effect closes out a paused clock at 0. The state the
  2026-10-12 log shows (a `longBreak` parked paused at 00:00, isRunning false)
  therefore can no longer survive: it closes out and the focus starts on its
  own, with no click. The defect was that every recovery path required the
  frontend to still believe it was running, so a late completion could strand
  the clock with no self-heal at all. Long-break coverage now exists in
  `tests/timer-completion-reliability.spec.ts` (the suite previously exercised
  short breaks only).

**History — posture ii (2026-08-03, superseded 2026-09-26):** decided in the
session-widget grilling (posture **ii**); the original report was ruled the
*intended* default, not a bug — confirmed green by
`tests/pomodoro-confirmations.spec.ts` ("Default (auto-start off)" describe,
short *and* long break). Long break behaved identically; there was no
separate long-break case. As decided then:

- **`autoStartBreaks` default → `true`; `autoStartFocus` stays `false`.** Focus
  ending auto-starts the break; a break ending *stages* focus (full duration,
  paused) and waits for a deliberate tap — the global session widget's resume
  job. Concretely a one-field change in `DEFAULT_SETTINGS`
  (`src/lib/pomodoro-storage.ts`).
- **Existing-user wrinkle.** Settings persist per-doc; a user who already has
  `autoStartBreaks: false` stored won't inherit the new default. For the app
  owner it's a one-toggle change; a one-time migration is deferred (low-stakes,
  single-user-via-Dropbox). Revisit if the app ships beyond personal use.
- **Tests.** `pomodoro-confirmations.spec.ts` "Posture ii — auto-break,
  manual-focus" sets autoStartBreaks on / autoStartFocus off and asserts the
  break auto-starts (reaching Focus with no manual break click) while focus
  stays staged. The mock seed still stores `autoStartBreaks: false`
  (existing-user state), so posture ii is toggled on explicitly per test.

### Tasks board (P1/P2, flagship — mockup-exact values)

- **Header block**: title `PLAN` + cycle pill (`May cycle`) · Board/List
  segmented switch. **No New task button in the header** (2026-08-27: and the
  list toolbar's was removed too — the add-row is task creation's single
  home). **Board search toggle** (2026-09-21, amending the old "No Search
  button on the board" rule): an icon-only Search button sits left of the
  week-filter Select in the Tasks tab strip and opens the same ⌘K search
  modal — search stays reachable via Meta+K, and the labeled "Search ⌘K"
  button still appears on List and Done per P3/P5 (Objectives dropped its
  button in the 2026-08-19 P7 revamp below). The trigger's `Search` glyph is
  15px on every surface (all three triggers share the `SearchTrigger`
  component) — the content-icon rule's dense-trigger exception, like the
  menu's 14px.
- **Tab strip** (present on every Plan-group screen): `Tasks N | Objectives N |
  Done N` with the count badge styling, and the cycle·week slot on the right —
  static `May cycle · week 4 of 5` text elsewhere, the week-filter Select on
  Tasks (2026-08-27: the strip bottom-aligns its children, and the picker's
  `margin-bottom` holds it fully **clear of the strip's border-bottom rule** —
  the pill is translucent, so a flush resting line would graze through it).
  N = open tasks / objectives / completed tasks **in this cycle**
  (ADR-0012 rule; unlinked tasks always count).
- **SERVING strip**: the active cycle's *objectives* with progress bars (violet
  `--color-objective` at >0%, rose `--color-risk` at 0%) and a `0% · no tasks`
  warning when no open task in this cycle serves any of the objective's KRs,
  plus an `Open Objectives →` action that switches to the Objectives tab.
- **Add-row**: `[type, then ↵ to set priority and key result] [category] [key
  result] [Add]` — **no bucket select, no due date**. New tasks land in
  **Backlog** (matches the storage default; schema rule in CONTEXT.md).
- **Card anatomy** (2026-08-27 rework, round 4): `[✓ tick]` — a
  24px rounded-square checkbox (tick = complete; same-session undo via the
  completed strip) · title · **board-card mini-trigger** in the top-right
  corner beside the pomo counter: a rounded-rect pill (24px — sized to the
  counter's line, which it shares centered — radius-md,
  subtle surface + low-contrast 1px border) holding a `KanbanSquare` glyph +
  chevron in **muted foreground** (replaces the dashed "Add to <bucket>"
  button; opens the move panel — Select-style: mono `MOVE TO BUCKET`
  eyebrow, the task's current bucket ticked cyan on a raised row, divider,
  green `Mark done` action (round 8; picking a bucket or marking done also
  clears the ADR-0010 move selection)) · mono `4/6`
  (current-position / estimated — see *Pomo count display* above). The meta
  block is **two gap-2 flex rows that wrap**: row 1 = status pill + the
  **KR chip — the shared Select (bare variant) dressed as a pill**, which
  links/unlinks inline (clicking "Link a key result" opens the KR picker,
  never task detail); a linked chip shows its violet KR swatch dot and
  takes an objective tint (`color-mix` of `--color-objective`) while
  ellipsizing long titles; the empty prompt stays neutral/dashed and never
  shrinks. Row 2 = the due chip (`Thu` mono within 7 days, `Mon D` beyond,
  rose when overdue). **All three chips share one size token** — the
  block's `--chip-height/--chip-pad-x/--chip-radius/--chip-font` — so they
  render as identical pills. 3px left accent stripe in the task's
  Eisenhower category color (`EISENHOWER_META`, via `--today-accent`-style
  CSS var).
  **No focus button on cards** — focus starts from the detail modal's `Start
  focus` or ⌘K `Start`. No emoji (🎯🍅📅 → mono text / Lucide).
- **Bucket headers**: `Today · N · X pomos` (mono count pill + planned-pomo
  sum; mockup numbers are illustrative).
- **Completed strip** (reworked 2026-08-30, 10-point spec): `✓ N completed
  today · Show ⌄` in a boxed rounded row **at the foot of the Backlog column**
  (not below the grid). Filtered to tasks completed today *in this cycle*
  (ADR-0012). **Show ↔ Hide**: the chevron rotates 180° and label + chevron
  join the strip green `#6ee7b7` while open (the count and check glyph are
  always green); the strip itself never moves — cards expand below it. Cards
  are the board card **dimmed, not greyed**: line-through title `#727c8c`,
  meta `#5a6474` (`priority · KR · N pomo(s)` — logged pomodoros), surface
  `#0e1218`, and the left accent switches to the strip green at 45% instead
  of the priority colour; a mono 10.5px completion time on the right is the
  only element an open card doesn't have. Order is completion-time ascending
  (newest last, so a fresh check-off slides in as the last row). The green
  rounded-square tick un-completes (same-session undo — strip stays open,
  count decrements; at zero the strip disappears entirely); the card body
  opens P4 as normal, not a locked state. Expansion animates height 160ms
  ease-out (0fr→1fr grid trick) with a 120ms card fade, no stagger; the
  column list grows and the page scrolls — the sticky quick-add row stays
  pinned. Expanded state is **per column and per session** (never persisted),
  resetting collapsed at the day boundary along with the count. At the
  2-column tier (≤1100px) the strip renders **at the foot of This week** —
  it never rides in the collapsed Backlog bar. Values are mockup-exact,
  named once as scoped `--ct-*` vars on the strip. Guarded by
  `tests/completed-today-strip.spec.ts`.
- **Responsive ≤1100px (P2)**: Today + This week stay open; **Backlog collapses
  to a slim bar** (`Backlog · N · X pomos`, "drop a card here to defer it")
  that expands to a mini-list on click. **Board bucket-moving/deferring uses
  click-select → click-target, matching UP NEXT** — and so does **in-list
  reordering (Task-detail sub-tasks): click-select** (2026-08-05; HTML5
  drag-and-drop was tried and is dead in the packaged app — see the P4
  section).
  as precedent). The grip handle is the drag source; drop on a row inserts above.

### List view (P3, structural parity)

- Toolbar: **Group by** (bucket / key result / priority) + **Sort**
  (priority / due / pomos) dropdowns, **Search ⌘K**, and the bulk bar
  `N selected · Move to` (existing). Group headers carry the planning line
  (`TODAY — 3 tasks · 9 pomodoros planned`). **"New task" removed
  (2026-08-27)**: the add-row sits permanently above the toolbar in both
  views, so the button was a redundant focus affordance — task creation has
  one home (`tests/plan-group-feedback.spec.ts` Feedback 4).
- Columns already match the mockup (`TASK | PRIORITY | KEY RESULT | BUCKET |
  DUE | POMOS | SUBTASKS`); bucket/priority/KR stay inline-editable cells
  (the design's "re-schedule without dragging").

### Task detail (P4, flagship)

- Properties row across the top: PRIORITY · BUCKET · DUE · KEY RESULT
  (existing selects, restyled) + "click any field to edit" hint. Header:
  `Start` + `Complete` buttons (label shortened from `Start focus`,
  2026-09-21). **Four columns only** (2026-08-04): the
  estimate editor that used to be a 5th POMODOROS column moved into the
  pomodoro line. **2026-08-05:** the inline `est. N` control was replaced by
  the shared `PomoEstimatePopover` — the readout IS the editor (see below).
- **POMODOROS — `X / Y planned` on one row** (2026-08-05; replaces the weekly
  plan). **Lifetime** totals only: `X` = `completedPomodoros`, `Y` =
  `estimatedPomodoros`. The readout is clickable — it opens the shared
  "Adjust Total Pomodoros" popover (hold-to-repeat −/+, 1–20, same component
  as the Tasks rows). A thin muted bar (4px, `color-mix` of `--color-primary`)
  flexes to fill the rest of the row and mirrors the same ratio, capped at
  100%. Label · readout · bar align on one row and fit the modal width.
- **Weekly pomodoro plan — removed (2026-08-05).** The per-week plan
  (`weeklyPomodoroPlan` + "Change weekly plan") is gone: a total *and* a
  weekly counter per task duplicated the same intent with extra complexity,
  and the Session/Timer inline detail silently showed `0 / N` (it never had
  the history feed). The field is dropped from `PomodoroTask` and
  `normalizeTask` (destructure-dropped so the orphaned key never leaks into
  the typed view); legacy docs keep the key harmlessly in the CRDT
  (regression: `tests/task-detail-pomodoro.spec.ts` Seam A).
  `computeWeekTaskPomos` + the review flow are untouched. Desktop-only this
  week — mobile still ships the weekly plan (ticket
  `.scratch/pomodoro-weekly-plan-removal-mobile/`).
- Notes render in full through the shared **markdown surface** — the `.md-body`
  typography layer (`src/styles/markdown.css`, 2026-09-06; see the block below).
  The whole block is one Markdown field (not per-line); clicking anywhere in the
  rendered view swaps it for the raw-markdown editor (links/copy still work).
- Sub-tasks / comments as equal-weight tabs **only where the model has the
  data** (comments exist on the task type; an empty tab shows the empty state,
  never a dead end).

> **Shipped 2026-08-02:** the header is one row — the `TASK · click any field
> to edit` eyebrow on its own line, then the title (left) and `Start focus`
> (cyan `--color-primary`, the screen's single primary action) + `Complete` +
> close (right) with a separator. The pomodoro line and the sub-tasks tab each
> carry a cyan progress bar (`X / Y planned`, `X of Y done`); the sub-task Add
> button is cyan primary. *(The old "Open: 4 vs 5 property columns" item is
> resolved — see 2026-08-04 redesign below: four columns, estimate folded into
> the pomodoro line.)*

> **Rework 2026-08-29 (detail-panel polish round)** — supersedes the pieces of
> the 2026-08-02/04/05 decisions it names:
>
> - **Header.** Eyebrow splits into `TASK` + `click any field to edit` with a
>   plain gap (no `·`); the hint renders a step lower-contrast than the label
>   and keeps its authored sentence case — the uppercase mono treatment is
>   the label's alone (2026-08-30 review).
>   `Complete` is a text-only **ghost** (transparent fill + 1px muted border,
>   no icon) reading secondary to `Start focus`, which grows its padding as
>   the sole solid-cyan primary. Close `×` drops to 14px muted. The header's
>   own divider is gone — the meta bar's top border separates.
> - **Meta bar is a strip, not a card.** Full-bleed 4-cell row (negative
>   margins through the panel padding): top/bottom borders only, 1px vertical
>   rules between cells, no inner background, no per-field boxes. Each cell =
>   mono uppercase label over a plain-text value + chevron. Priority/Bucket
>   triggers are the shared Select with its boxed chrome stripped (menu
>   panel/states stay standard per ADR-0018); the priority value text wears
>   its Eisenhower category color (`EISENHOWER_META` by value) and Bucket
>   drops its calendar icon. **Due renders `EEE d MMM`** ("Fri 31 Jul") + a
>   chevron and opens the native picker on click (`showPicker()`; the raw
>   `input[type=date]` stays as a visually-hidden host — it can't be
>   `display:none` or the picker refuses). **Key result** switches to the
>   bare variant: full label in KR violet with the swatch dot, **no chevron,
>   no box**, ellipsis only at the full cell width. ≤700px re-stacks 2×2.
> - **Pomodoros band.** Label reads `POMODOROS THIS WEEK` (mockup copy); the
>   **data stays the lifetime `completed / estimated` totals** from the
>   2026-08-05 decision — only the label changed. Order flips to bar-first
>   (flex-1) then the readout, and the row becomes a slightly elevated band
>   (`--bg-secondary`, bottom divider) that bleeds edge-to-edge like the meta
>   bar; it sits flush beneath it, so no top divider of its own.
> - **Notes render in full.** No 220px cap, no fade, no `N lines · M chars`
>   counter, no Expand button (supersedes the 2026-08-04 cap). Body copy is
>   regular-weight UI sans at body size; ordered-list numbers move into a
>   muted right-aligned mono gutter column. Link display text strips the
>   protocol (`anthropic.skilljar.com/…`), renders cyan underlined, and wraps
>   mid-URL only when the URL alone can't fit a line. **Per-link copy chips
>   are removed** (supersedes the 2026-08-02 "links wrapped with a copy
>   button"); fenced code blocks get **one** Copy button top-right of the
>   block instead. (The `label — link` em-dash separator is note content, not
>   UI — the renderer only strips link protocols.)
> - **Sub-tasks.** Add row (input + Add) sits **above** the progress bar
>   (supersedes the 2026-08-02 bar-first order); the Add button is an
>   **outlined cyan ghost** (supersedes "cyan primary" — solid cyan stays
>   reserved for `Start focus`), placeholder `Add a sub-task`. Rows become
>   cards (subtle surface, radius, real padding, 8px gaps) and the list
>   **collapses to 4 rows** behind a muted `N more · M completed` line that
>   expands on click (supersedes "show all sub-tasks"). Delete `×` sits at
>   35% opacity and reveals on row hover (always visible ≤900px — touch
>   rule). Tab counts go **sans**: `4/8` is a subdued muted chip (no cyan
>   outline when active), the comment count is bare muted text; the cyan
>   active-tab underline stays.
> - **Panel.** Max-width 720 → **880px** so the four meta columns and full
>   note lines stop squeezing. Mono audit: monospace stays on section labels,
>   counters, code, and the footer — body copy and tab badges are UI sans.
> - **Follow-up 2026-08-30 (width + pinning feedback).** The POMODOROS band
>   joins the **pinned** stack, flush-attached under the meta bar (the bar's
>   bottom border is the band's top line), and the **footer pins to the
>   panel's bottom edge** — the scroll region is notes → tabs only. Rule
>   behind it: the panel's 1.5rem-padding negative-margin bleed is only safe
>   where overflow is hidden (the pinned stack, clipped by the panel); inside
>   the scroll container it becomes scrollable overflow — the band's bleed
>   there made the whole body swipe sideways. `.detail-scroll-body` carries
>   `overflow-x: hidden` as belt-and-braces, and nothing inside it may bleed.
> - **Follow-up 2026-08-30 (DUE picker feedback).** The Due cell's native
>   `input[type=date]` popover rendered tiny in WKWebView and outlived the
>   panel (outside clicks never dismissed it) — the hidden-host +
>   `showPicker()` approach above is **superseded** by the shared
>   **`DatePicker`** (`src/components/shared/DatePicker.tsx`): a portaled
>   in-app calendar on the Select panel system (fixed-positioned from the
>   trigger, flips above, z-1100, outside-mousedown closes unchanged, Esc
>   closes with the modal spared via the panel's `mousedown` preventDefault
>   keeping focus on the trigger). Monday-start 6×7 grid, ≥280px, month
>   seeded from the value; values are `YYYY-MM-DD` composed from the viewed
>   month — never round-tripped through `new Date(iso)` (UTC parse shifts
>   the picked day across timezones). Guarded by `tests/date-picker.spec.ts`.
> - **Follow-up 2026-09-21 (header actions).** The primary's label shortens
>   to `Start` — `Start focus` overstates it beside a `Complete` that is
>   equally one click. Earlier entries that name `Start focus` on this
>   header (the 2026-08-15 icons rule, this rework's bullets) all refer to
>   this same button; the `.start-focus-btn` class keeps the action's name.
>   It also stops growing its vertical padding: both
>   header buttons render at the **same height**, and the solid cyan fill +
>   the wider footprint alone carry "primary" (supersedes the "grows its
>   padding" clause of this rework's Header bullet).
> - Guarded by `tests/task-detail-restyle.spec.ts` (+ updated label
>   assertions in `tests/task-detail-pomodoro.spec.ts`).

> **Redesign 2026-08-04 (task-detail grilling session):**
>
> - **Pin / scroll.** The header + 4-column properties row are pinned; the body
>   (pomodoro line → notes → tabs → footer) scrolls beneath them. A long notes
>   block no longer shoves the Sub-tasks/Comments tabs off-screen.
> - **Notes — autosave, not explicit Save.** This **overrides** the prior
>   "explicit Save" posture (and the Objectives rule at line 352). Rationale:
>   autosave-on-blur cannot lose a long note the way a forgotten explicit Save
>   can, so it serves the original "losing a long note is unacceptable" goal
>   better. **Blur-autosave / ⌘+Enter save / Esc revert** — never per-keystroke
>   (the persistence-rules line still holds; a blur write is one `onUpdate`, not
>   a keystroke write). Esc sets a guard ref so the imminent blur-save is skipped
>   and the revert wins.
> - **Notes cap + Expand.** Rendered notes cap at 220px with a bottom fade and a
>   `N lines · M chars` count; a separate **Expand** chevron toggles a full
>   read view (clicking the text still swaps to edit — two distinct click
>   targets). The edit textarea is also capped ~220px with internal scroll.
> - **Sub-tasks.** Checkbox commits instantly (existing); click the label to
>   edit in place (Enter/click-away autosaves, Esc reverts); `×` opens a
>   `ConfirmModal` then deletes (no undo toast — considered and skipped).
>   **Reorder is click-select** — grip click picks the row up (it glows), a
>   click on another row places it *above* that row, Esc / re-click cancels.
>   HTML5 drag-and-drop was adopted on 2026-08-05 and **reverted the same day**:
>   WKWebView (the packaged macOS app) never initiates a drag inside a scrollable
>   region — an instrumented repro shows **zero drag events** when the list
>   overflows, and the modal body always scrolls. (`PrioritizeModal`'s drag
>   survives only because its grid never scrolls; the sub-task grip being a
>   `<button>` was a red herring — a `<div draggable>` fails identically.)
>   Click-select needs only plain clicks, so it works in every engine.
>   Show all sub-tasks (no collapse).
> - **Comments.** Click the label to edit in place (Enter/click-away autosaves);
>   `×` opens a `ConfirmModal` then deletes (comments previously deleted
>   silently — they now match the sub-task confirm). Chronological, not
>   reorderable.
> - **Footer.** `Created {date} · updated {rel} · {n} pomodoros logged` + a red
>   `Delete task` (→ `ConfirmModal` → new `onDelete` prop). "updated" reads a
>   new `updatedAt?: string` on `PomodoroTask` (falls back to `completedAt ??
>   createdAt` for legacy tasks), stamped centrally in `handleTasksChange`
>   (SessionProvider) on every edit path — and in `OKRApp.updateTask`, which
>   holds its own task state. Mobile mirrors the stamp in `_saveTask`; its
>   normalizer already preserves the field.
> - **Title.** Click to edit in place (Enter/blur saves, Esc cancels); the
>   pencil edit-icon was dropped — `cursor:text` + the eyebrow cover affordance.
>
> **Follow-up 2026-08-05 (task-detail feedback round 2):**
> - **Header is a 2-row grid** (`eyebrow` row; `title | actions` row,
>   `align-items: start`). A long title wraps to 2 lines inside its cell while
>   `Start focus`/`Complete`/X stay pinned **top-right** — they never wrap below
>   the title. (Replaces the old `flex-wrap` header, which dropped the buttons to
>   a new row on long titles.)
> - **Bar is subtle and fills the row.** The loud full-width bright-cyan bar
>   became a thin (4px), muted (`color-mix` of `--color-primary`) bar that
>   flexes to fill the row beside the readout. The estimate is the focal
>   point — the `PomoEstimatePopover` readout IS the count (final state: the
>   weekly plan was removed the same day, see the POMODOROS bullet above).
> - **Sub-task reorder: click-select (final).** HTML5 drag-and-drop was adopted
>   (this bullet's predecessor) and reverted the same day — WKWebView won't
>   start a drag in a scroll region, so the packaged app never dragged.
>   Click-select (grip pick-up → row place → Esc cancels) works everywhere.

> **Notes typography 2026-09-06 — the shared `.md-body` markdown layer.** The
> rendered notes (and any future markdown surface — the layer lives on the
> shared `<Markdown>` component, not on the pomodoro screen) styles every GFM
> block explicitly; previously headings, blockquotes, tables, inline code, `hr`,
> and task lists fell back to browser defaults inside a themed modal.
>
> - **Compact in-modal heading scale** (VS Code-like rhythm, not document-page
>   sizes): h1 1.15rem → h2 1.05rem → h3 0.95rem → h4 0.9rem → h5/h6 0.85rem,
>   all weight 600 in `--text-primary` (body stays `--text-secondary`), with
>   margin above so sections breathe; the first block sits flush. Body
>   line-height 1.6 (headings 1.3 — document-wide 1.6 would gap them).
> - **Lists keep the mono gutter identity**, not browser discs: `·` bullet
>   level 1, `–` bullet level 2, `·` again from level 3 (plain-descendant CSS
>   can't alternate past two depths) — depth counts *bullet-list* ancestors,
>   so a `ul` nested inside an `ol` is bullet level 1. Ordered lists keep bare
>   mono numbers. Wrapped lines hang-indent to the text column.
> - **Task-list checkboxes are display-only** — they render the `- [x]` state
>   (disabled + readOnly; the sanitize schema was extended to admit `input`
>   with `checked`/`disabled`/`type`), toggling means editing the notes. The
>   checkbox replaces the gutter marker on its list item, and passes clicks
>   through (`pointer-events: none`) so "click anywhere to edit" has no dead
>   zones — disabled inputs otherwise swallow clicks. The "Read-only — edit
>   notes to toggle" hint rides on the list item (which still receives
>   hover), not the input — `pointer-events: none` would make an input title
>   unhoverable. The checked state uses `--color-primary` as an
>   authored-content accent — deliberately not the done-state green, which
>   marks *app* task state, not notes text.
> - **Bare autolink URLs past 60 chars middle-truncate** for display
>   (34 chars + `…` + 22, keeping domain head and id-bearing tail). The `href`
>   keeps the literal full URL; the hover `title` shows the full
>   protocol-stripped form. A label that differs from its href is author-typed
>   and passes through verbatim, whatever it contains — but a label *identical*
>   to its href is presentationally a bare URL (indistinguishable from a true
>   autolink) and follows the autolink rules. Short autolinks just drop the
>   protocol, as before.
> - **Blockquote** (2px `--border-color` left rule, `--text-muted` text),
>   **table** (ruled cells, bright bold header, scrolls horizontally instead of
>   widening the column), **inline code** (mono chip on `--bg-tertiary`),
>   **`hr`** (1px `--border-color` rule) — tokens only, no raw hex.
> - The 2026-08-29 per-screen notes CSS (`.notes-content-view a`, the list
>   rules, `.md-code-block*`) migrated into the layer; `.notes-content-view`
>   is layout-only (cursor/position). The dead legacy description block
>   (`.task-detail-desc-text` and its section chrome, ~192 lines) was deleted.
>   Regression: `tests/notes-markdown.spec.ts`.

> **Notes width 2026-10-04 — full section width for both editor and render.**
> Supersedes the 2026-09-17 72ch reading column and 2026-09-18 editor-only exemption.
> Both the edit textarea (`.notes-textarea`) and the rendered view
> (`.notes-content-view` in `src/styles/pomodoro.css`) span **100%** of the
> scroll body. The earlier 72ch cap caused saved notes to abruptly shrink,
> leaving an awkward ~300px blank right gap, looking disconnected from the
> full-width header, meta strip, and sub-task rows, and needlessly forcing
> code blocks (`.md-code-block`) and tables into premature horizontal scrolling.
> Regression: `tests/task-detail-restyle.spec.ts`.

> **UX & Usability Audit 2026-10-31 — authoring affordances, IME safety, and consistency.**
> Supersedes the earlier bare-KR-without-chevron, `POMODOROS THIS WEEK` label,
> plain-text pomodoro readout, and one-way sub-task collapse rules:
> - **Notes authoring affordance:** `.notes-header` includes an explicit `Edit`
>   button (`.notes-edit-btn`) beside the `Markdown` badge so link-only notes
>   never trap click-to-edit. In edit mode, the header renders `Cancel Esc`
>   (`.notes-cancel-btn`) and `Save ⌘Enter` (`.notes-save-btn`), and committing
>   surfaces a transient `✓ Saved` status badge (`.notes-saved-badge`).
>   `.notes-content-view` renders inside a subtle bordered surface
>   (`--bg-secondary`, `1px solid var(--border-color)`, `border-radius: 8px`)
>   and `.notes-textarea` uses `field-sizing: content` to prevent height jumps.
> - **Meta & Pomodoro affordances:** `KEY RESULT` in `.detail-properties-bar`
>   uses the standard `Select` trigger with a trailing `.sel-chevron` (matching
>   `PRIORITY`, `BUCKET`, and `DUE`) plus a `title` tooltip on `.sel-text`.
>   `.weekly-plan-block` labels the lifetime counter `POMODOROS` and renders
>   `PomoEstimatePopover` as an interactive pill with timer icon + chevron.
> - **Sub-tasks & Comments consistency:** Both tabs use `.tab-badge` pills;
>   `.add-todo-btn` and `.add-comment-btn` are `disabled` (muted) when their
>   input is empty so they don't compete with `Start`; `.todo-grip` uses
>   `cursor: pointer`; expanding `.todos-more-btn` offers a `Show less` toggle,
>   and adding a sub-task past `SUBTASKS_VISIBLE` auto-expands the list.
> - **IME-safe Enter & CodeBlock copy feedback:** All single-line `Enter`
>   handlers guard against `e.nativeEvent.isComposing || e.keyCode === 229`
>   (WebKit/WKWebView IME safety), and `.md-code-copy` transitions to `Copied`
>   for 1.5s on click.
> - Regression: `tests/task-detail-restyle.spec.ts`,
>   `tests/task-detail-pomodoro.spec.ts`, `tests/notes-markdown.spec.ts`.

> **Linear-inspired UI & Inline-Editing Polish 2026-11-17 — elevated sheet, zero-shift edit states, window-blur persistence, and decluttered sub-tasks.**
> Supersedes the flat `--bg-primary` panel fill, `0px`-padded meta triggers, read-mode `Markdown` badge, below-input sub-task progress bar, and native browser sub-task checkbox:
> - **Elevated floating sheet & header polish:** `.task-detail-panel` uses `--bg-card` + `--shadow-modal` (`16px` radius, `modalSlideUp` entrance respecting `prefers-reduced-motion`) so recessed wells (`--bg-secondary` / `--bg-primary`) sit naturally inside the dialog. `.detail-eyebrow` scopes uppercase mono tracking to `.eyebrow-label` (`TASK`), renders `.eyebrow-hint` in UI sans, and surfaces a green `Completed` pill with a Lucide `Check` glyph (`.detail-completed-pill`, `--okr-on-track`) when `task.isCompleted` is true. `.modal-close-btn` scales to `32×32px`.
> - **Zero-shift inline editing & OS window-blur persistence:** `.detail-title` ↔ `.detail-title-input`, `.notes-content-view` ↔ `.notes-textarea` (`0.75rem 0.9rem` padding, `1.6` line-height), `.todo-item-row`, and `.comment-item-card` share matched geometry so entering/exiting edit mode causes 0px jump (sub-task and comment rows carry `.is-editing` on the row card itself rather than nesting an inner bordered input). When an OS window switch blurs an active inline editor (`document.activeElement === e.currentTarget`), the draft is persisted silently via `onUpdate` while keeping Edit mode open; `Cancel` / `Esc` still reverts to the pre-edit session baseline.
> - **Cushioned `0.8rem` property triggers:** All four `.detail-properties-bar` triggers (`PRIORITY`, `BUCKET`, `DUE`, `KEY RESULT`) render at a uniform `0.8rem` (`32px` tall, `40px` at `≤900px`) with negative-margin cushioned pills (`padding: 0 0.5rem; margin-left: -0.5rem`) so text/dots align flush under their mono labels at rest without clipping on hover.
> - **Decluttered Notes & Sub-tasks:** `.notes-format-hint` (`Markdown supported`) is hidden in read mode and shown quietly inline only while editing; empty `.notes-content-view.empty` uses a subtle dashed ghost border. `.detail-tab-progress` (`X of Y done` + compact `72×4px` bar, `--okr-on-track` green when complete) docks right inside `.detail-tab-headers` instead of sitting beneath `.add-todo-row`, and `.todo-checkbox` styles `<input type="checkbox">` via `appearance: none` into an `18×18px` rounded-square checkbox (`--okr-on-track` green fill when checked, keeping solid `--color-primary` reserved exclusively for `Start`).
> - Regression: `tests/task-detail-restyle.spec.ts`, `tests/visual-regression.spec.ts`.

### Done (P5, flagship)

- Header: filters `This week | All key results | All priorities` + summary
  `N pomodoros spent · X.X average per task`, then a **table**
  `TASK | KEY RESULT | POMODOROS | FINISHED | UNDO` (rows `4 / 4` · `14:20` ·
  `Reopen`), grouped by day (`TODAY · MONDAY 25 MAY — 2 tasks · 7 pomodoros`,
  `YESTERDAY · SUNDAY 24 MAY — …`). "This week" is a date-range filter;
  "All key results" / "All priorities" are dropdowns defaulting to All.
- **Row anatomy matches the Tasks list view (2026-08-29; revised 2026-08-30
  feedback)** — a deliberate deviation from the mockup's bare table for
  cross-tab consistency: the table carries the `.list-table` class (same card
  chrome, header row, paddings). The leading **checkbox is the task's done
  state**, checked by default — unchecking it opens a **`ConfirmModal`**
  ("Reopen task", non-danger, copy names the cost: the task leaves the Done
  list and returns to its bucket, logged pomodoros are kept); the checkbox is
  controlled by `task.isCompleted`, so it never flips until the modal decides.
  This replaced the earlier bulk-selection bar **and the mockup's UNDO
  column** (`Reopen` button gone with it — the checkbox is the reopen
  affordance). Titles are **not struck through** (done-ness is the checkbox's
  job). P5 columns otherwise unchanged (`TASK | KEY RESULT | POMODOROS |
  FINISHED`; no PRIORITY/BUCKET/DUE cells — those are editing controls for
  open tasks). Numeric columns stay right-aligned mono (scoped `.done-table`
  selectors, which also fixed the headers losing their right-alignment to the
  shared `text-align: left`). Reopen is one write (`onReopenTasks`), and the
  `.selected` tint stays list-view-only. **Style round (2026-08-30):** the
  tick is the mockup's **rounded-square green tick** (`.done-check`, 20px,
  `--okr-on-track` fill + white `Check` glyph — not a native checkbox), and
  the tables use **`table-layout: fixed` with shared column widths** — each
  day group renders its own `<table>` and auto layout let their columns
  drift apart. Long task/KR text truncates rather than re-flowing. Guarded
  by `tests/done-view-list-parity.spec.ts` (including a cross-group column
  alignment assertion).

### Objectives (P7, flagship)

Redesigned in the objectives-revamp grilling session (2026-08-19). Desktop only
— no CRDT/schema changes, so `mobile/` is untouched.

- **Header**: eyebrow `PLAN`, h1 `{Mon} cycle` (e.g. "May cycle"), the
  `CycleSelector` chip **inline right of the h1** (not stacked below), countdown
  line (`N days left in cycle · X objectives · Y key results`) beneath; the
  tab strip keeps the Plan-group's **1.25rem gap** above the first card
  (2026-08-19 polish — `okr-container` isn't flex, so the gap is a scoped
  `margin-bottom` on the strip). Right
  side: **inline `Cycle progress {N}%`** label + violet (`--color-objective`)
  bar — replacing the boxed "Overall" widget (whose logo-only gradient fill was
  a violation) — then the **"+ New objective"** button. **No Search ⌘K button**
  on this screen (List/Done keep theirs); the same Meta+K listener as Tasks
  opens the ⌘K modal.
- **Objective card**: **no left accent border** (uniform border). One header
  row: collapse chevron · **static violet dot** (`--color-objective`; there is
  no category field — the dot is identity, not data) · bold title (dbl-click
  edit, ellipsis) ⟷ **reward pill** · progress bar (**always violet** — no
  objective-level health color; health lives on the KR pills) + `%` · `✕`
  (ConfirmModal). Body = KR list + add-KR affordance only.
- **Reward pill is the sole reward UI**: empty = ghost pill (`Gift` + "Add
  reward", dashed); click → inline input swap (Enter saves / Esc cancels with
  an esc-guard so blur doesn't double-write; blur saves). Locked = `Gift` +
  text + `Lock`; unlocked (progress 100%) = `Trophy` + violet tint — **no amber,
  no pulse** (amber is streak-only). Pill text truncates.
- **KR row — 4-column grid**: `info | value badge | /target + bar | status pill
  | delete`. Col 1: title (dbl-click edit) + **muted subtitle** = mode label +
  linkage (`Completed Tasks · 3 tasks linked` / `Manual` / `Habit Ticks ·
  {habit}`; unserved shows `no tasks serving this KR` in risk color;
  **recency line dropped**); the subtitle **click opens the mode-change popup**.
  Col 2: current value in an outlined mono badge (click opens the existing
  value popover — **Manual adjusts the hand-set current; every derived mode
  adjusts its target** (Focus Hours included); derived currents are computed
  from linked tasks/habits and are never hand-written). Col 3: `/ {target}` mono + bar in **confidence colors**
  (green/rose/red per `CONFIDENCE_META`; `not_set` = grey `--okr-not-set`,
  never the gradient). **No percent readout** after the bar (2026-08-19 polish
  round — the badge/target carry the numbers); the bar is a **fixed width**
  (140px base; 90px ≤1100; flex only in the ≤900 re-stack) — **right-flushed**
  (`margin-left: auto`) and the col-3 track **caps at `max-content`** (a fixed
  220px max let the grid pump the track wide and blow a hole between target
  and bar), so `badge → "/ target" → bar → pill` share **one uniform 0.9em
  gap** (2026-08-20 feedback) — and the pills are
  **equal-width** (`min-width` + centered) so On Track / At Risk / Off Track
  align down the column. Col 4: confidence pill, far right. Delete ✕
  is **hover-reveal** (always visible ≤900px — touch rule). Habit KRs keep the
  habit-link select on a full-width nested line.
- **Add-KR row**: collapsed **"+ Add key result"** text button; click expands
  inline — title input · Type dropdown · the `current / target` **value boxes**
  (same `.kr-value-badge` as the rows; **pressing a box opens the shared
  `StepperPopover`** — hold-repeat −/+ with Cancel/Confirm, identical to the
  KR row's badge interaction; the current box **locks** (`.locked`,
  pointer-events none) for derived modes — "Nothing to update by hand") ·
  cyan `Add` · outlined `Cancel`, plus a **dynamic helper line** per type
  (`COMPLETION_MODE_HELPER`). Esc/Cancel collapse; Add keeps the row open
  (cleared) for rapid entry. The displayed `current` badge and `/ target`
  share one compact mono scale (0.75rem).
- **"+ New objective"** inserts an **inline form card at the top of the list**:
  violet dot + bold name input · `REWARD` row (gift icon, `optional` tag) ·
  `FIRST KEY RESULT` row (name + Type + `0 / target`) · `Create objective`
  (disabled = dark-teal + muted until name + KR name; enabled = solid cyan) +
  `Cancel` + "Needs a name and one key result" hint. **Esc = Cancel; Enter
  never submits** — only the explicit button writes. Always creates in the
  **viewed cycle** (no in-form cycle picker — the header selector scopes the
  list; creating elsewhere strands the card off-screen). New objectives always
  get ≥1 KR; habit-tick KRs are created unlinked (linked in the row after);
  targets default per mode (`DEFAULT_KR_TARGET`). The **bottom add-objective
  bar is removed**; the empty state (shared `EmptyState`) starter action opens
  the form.
- **Keep the explicit Save posture** — the creation form's button-only write and
  the reward pill's Enter-save honor the persistence rules
  (`docs/automerge-localstorage-rules.md`); no per-keystroke doc writes.
- **Responsive**: the objective title is a one-row-header invariant (ellipsis at
  all widths; wraps only ≤640). ≤1100 — reward pill gains a max-width, KR target
  column slims. ≤900 — KR row re-stacks to two lines (title+subtitle on top;
  badge · target+bar · pill below), delete ✕ always visible. <700 — the
  cycle-progress bar hides (percentage text stays; the one hide-not-restack
  exception here). ≤640 — the objective header wraps (pill, badge, actions flow
  to a second row) instead of hiding anything.
- **Verification**: `tests/objectives-redesign.spec.ts` (header, card, KR grid,
  hover-reveal, value popover, add-KR row, creation form, empty state) +
  `objective-rewards.spec.ts` (pill lifecycle) + `cycle-clone.spec.ts`
  (`.okr-overall-text` unchanged) — plus regenerated 1280×800 / 1024×720
  visual baselines.

### ⌘K search (P6, structural parity) — reworked 2026-08-30

> The 2026-08-30 rework supersedes the earlier P6 decisions (which had "no
> matched-term highlighting" and a cycle selector). Spec'd directly by the
> app owner against a reference mockup.

- **Container.** Standard **centered** modal overlay (`.app-modal-overlay`),
  panel **max-width 840px**, so rows don't stretch and the meta line stays
  near the title. The header (input + scope chips) is pinned; only
  `.command-k-results` scrolls.
- **Header is a flat row** — small search icon, borderless input (~14px,
  the global `input`/`input:focus` chrome and `--glow-cyan` focus ring are
  explicitly stripped; since the 2026-08-30 review a faint primary
  `color-mix` tint on `:focus` keeps keyboard focus visible without
  reinstating the ring), then right-aligned `N results` text + a mono `esc`
  chip. No X clear button: **Esc clears the query first, then closes**.
- **Scope chips only.** Everything (default) / Open / Completed / Sub-tasks /
  Notes. Active chip = cyan text on a cyan tint with a cyan border (never
  white-on-dark). **The cycle/month dropdown is removed** — chips are the only
  scope, and the choice **persists for the app session** (module variable,
  deliberately not storage: every launch starts on Everything).
- **Result meta — per-task, `·`-joined segments** (`MetaLine`: each segment its
  own element, separators rendered between them — text can never glue):
  `<bucket> · <priority> · <key result | "no key result"> · <done/total
  sub-tasks>` (segments drop out when absent). Completed rows read
  `Finished <EEE d MMM> · N pomodoros`; inside rows read
  `in <parent title> · <bucket | completed <Weekday>>`. **Dates are always
  formatted, never raw ISO.**
- **Match highlighting is ON** (supersedes the earlier "no"): every
  case-insensitive occurrence of the query gets a cyan-tinted `<mark>`
  (`.command-k-hl`) in titles, matched sub-task/note text, and the KR segment.
  Long note bodies trim to a ±60-char window around the match.
- **Rows.** Compact two-line (title 14px medium over 12px muted meta),
  transparent by default — **only the highlighted row** wears an elevated
  background + 1px cyan-mixed border. Leading checkbox is a rounded square
  (outlined open; green-filled + white check when done, mirroring
  `.done-check`). Row-density icon sizes are intentionally sub-16px (the
  content-icon rule's dense-surface exception, like the menu's 14px): inside
  icons 15px, check glyph 12px, Start-pill play 11px.
- **Groups.** `OPEN · N / COMPLETED · N / INSIDE TASKS · N` — uppercase mono
  header, bare `·` count (no badge pill). Open before completed; recency
  (updatedAt → completedAt → createdAt) desc within. INSIDE TASKS rows are the
  matches *inside* a task — `Sub-task — "<text>"` (checkbox glyph) and
  `Note — "<text>"` (document glyph), quoted + highlighted — and clicking one
  opens the parent task. A title-matching task and its matching sub-tasks can
  both appear (matching the mockup).
- **Selection / keyboard.** First result preselected; ↑/↓ move; **Enter
  starts a focus session** on the highlighted open task (completed → the
  reopen dialog, inside → open parent); the solid-cyan **Start pill renders
  only on the highlighted row**; completed rows always show the muted
  `Reopen` text link. **Clicking a row body is the same activation as
  Enter** (2026-08-30 review — a highlight-only click left completed rows
  with no usable affordance at all). These are palette-intrinsic keys scoped
  to the open
  modal — a deliberate, user-requested carve-out from the
  no-global-shortcuts policy
  ([ADR-0011](./adr/0011-no-keyboard-shortcuts.md)), not a legend'd global
  binding.
- **Done toggle + reopen confirm (2026-08-30 feedback).** The row checkbox
  is the task's done state, not decoration: clicking it on an open row
  completes the task instantly (the Tasks-board posture; the check appears
  and the row moves to COMPLETED live). Every un-complete path — the
  completed row's checkbox, the `Reopen` link, Enter on a completed row —
  opens the Done screen's **"Reopen task" `ConfirmModal`** (non-danger;
  copy names the cost: leaves the Done list, returns to its bucket, logged
  pomodoros kept) and only confirms then writes. While that dialog is open
  the palette's own keys are suspended.
- Guarded by `tests/command-k-search.spec.ts` (+ the chips-removal test in
  `tests/select-modal-filter-migration.spec.ts`).

## Settings screen — per-screen rules

Decided in the Settings-revamp grilling session (2026-11-17); desktop only
(zero CRDT schema changes, `mobile/` untouched).

### Shell & navigation

- **Sidebar stays frozen**: `Settings` remains a single entry in
  `.sidebar-bottom-section` carrying `.sync-status-dot`. Inside `.app-main`,
  `SettingsApp` adopts the group-shell architecture
  (`.pomodoro-container.settings-shell > .settings-shell-inner`, `max-width:
  1280px`, `padding: 1.25rem`, `gap: 1.25rem` — exact cross-group padding parity
  with `.focus-shell`, `.progress-shell`, and `.plan-group-shell`).
- **Header**: uppercase mono eyebrow `SETTINGS` above a dynamic `h1` matching
  the active tab (`Session defaults` · `Cloud sync` · `AI & MCP`), plus an
  inline emerald `Connected` chip beside `Cloud sync` when Dropbox credentials
  are active (mirroring Weekly review's `✓ Reviewed` chip). The MCP tab never
  uses that chip; only `Cloud sync` reports a client connection.
- **Tab strip** (`.plan-tab-strip.settings-tabs`): frequency-ordered
  `Session defaults` (default Tab 1) · `Cloud sync` (Tab 2, showing a quiet
  `connected` badge when linked, nothing when offline) · `AI & MCP` (Tab 3).
  Right end shows static `v{__APP_VERSION__} · Local-first` (hidden at
  `≤900px`, matching Focus's cycle-label rule). Active tab persists in module
  scope for the current app session (fresh launch starts on `Session
  defaults`), and `navigateToSection('sync' | 'session-defaults' | 'mcp')`
  jumps directly to the requested tab.

### 2-column layout & controls

- All three tabs use `.settings-grid-body` (`minmax(0, 1.35fr) minmax(0, 1fr)`,
  re-stacking to `minmax(0, 1fr)` at `≤900px`), pairing interactive controls on
  the left with a factual context rail on the right.
- **Session defaults**: wired directly to `useSession()` (`SessionProvider`) so
  edits immediately update the idle timer, `SessionWidget`, and active ambient
  synth. Left column splits into `TIMER DURATIONS & CADENCE` (2×2 grid with
  hold-to-repeat `−` / `NumberInput` / `+` steppers) and `TRANSITIONS & AMBIENT
  SOUND` (`role="switch"` rows with 1-line behavior subtitles +
  `AmbientPresetPicker`). Right rail (`DAILY RHYTHM`) computes the live daily
  budget via `getDailyPomodoroBudget(settings)` and full-set cadence, with an
  outlined `Reset to defaults` button (disabled at `DEFAULT_SETTINGS`, gated by
  a non-danger `ConfirmModal`, committed atomically via `resetSettings()`).
- **Cloud sync**: zero raw hex, zero yellow/amber icons (`amber = streak only`),
  and strictly **one** solid `--color-primary` CTA visible per state (`Get
  authorization link` in Step 1 → `Connect` in Step 2 → `Sync now` when
  connected). Step 1 surfaces a `Change key` action once Step 2 opens so a
  mistyped App Key never traps the form; the 5-step Dropbox App Console guide
  sits inside a collapsed `<details>` disclosure; `Disconnect` and `Overwrite
  cloud data` are gated by danger `ConfirmModal`s. Right rail (`LOCAL-FIRST
  ARCHITECTURE`) summarizes Automerge CRDT local storage, OS Keychain token
  isolation, and the 15-minute background sync cadence.
- **AI & MCP** (RFC 0008): states are factual. The badge reports the bundled
  stdio proxy, the heading what Rust says (`Listening on …` / `Local MCP server
  stopped`), and activity is only `Waiting for a request` or a last-request
  timestamp. It never labels an old request as `Connected` and never claims a
  client is configured.
  - **Switches**, in this order: `Run local MCP server`, `Allow AI reads`,
    `Allow AI edits (write bridge)`, `Allow AI to delete items`. They show what
    the running server enforces, or the saved choice for its next start. Only a
    click changes a saved permission. After a failed action the switch shows
    what is really in effect, with the reason in an alert; a server that cannot
    start at launch is off, and stays off until it is turned on again. Delete is
    usable only while the write bridge runs, and resets to off on every bridge
    start or app launch. The port can change only while the server is stopped.
    Until the start at launch is done, the controls show the saved choices and
    are disabled. An open tab re-reads the status from Rust every 2 seconds.
  - **Client setup** has two modes, `HTTP URL (recommended)` and `Stdio proxy
    (Claude Desktop)`, and six presets: Google Antigravity, Cursor, Claude Code,
    Codex CLI, Claude Desktop (switches to stdio) and Generic MCP JSON. HTTP
    previews show `<YOUR_TOKEN>`, and only copying inserts the real token; the
    stdio config holds none. `Copy config` is the tab's one solid primary CTA,
    and nothing here ever writes another app's files. Claude Desktop's config
    location differs per platform, so it is not shown until that is known.
  - **Access token** stays hidden until `Reveal`. `Rotate token` works with the
    server on or off, asks first in a non-danger `ConfirmModal`, and says
    `Token rotated` only when it was. It fails if the keychain does not let myOKR
    look, or holds a token and does not take the new one. If the new one could be
    saved nowhere, the neutral warning banner says that it counts for the current
    session only.
  - **Sub-views, tool availability footer & API-directory catalog**: A compact
    `.mcp-subview-bar` toggles between `Setup` (default) and `Tools & prompts`
    via a connected `.mcp-segmented-bar` alongside one quiet live status line.
    `Setup` pairs `Local MCP server` (left) with `Access token` and `How access
    works` (right), followed by full-width `Client setup` below (zero dead rail
    void, single-line `Copy URL` + sole primary CTA `Copy config`). The flat
    hairline footer below the four switches shows factual counts across server
    phases (`checking`, `unknown`, `starting`, `stopping`, `running`, `stopped`,
    plus `deleteState === 'unknown'` and `statusStale`) with `View tools`
    switching straight to `Tools & prompts` at `scrollTop = 0` and focusing
    `#mcp-tools-heading`. `Tools & prompts` renders a top-anchored 3-column
    API-directory (`title + plain monospace ID`, `summary`, plain semantic
    `Read`/`Write`/`Delete` label + live status text) using connected underline
    filter tabs and IME-safe cross-cutting prompt search, eliminating scroll
    snap and pill clutter. `McpToolsCatalog` unmounts when on `Setup` and
    `refreshMcpBridgeStatus()` skips no-op polls to prevent idle 2s churn;
    `src/lib/mcp-tool-catalog.ts` stays pure ES2020 with precomputed domain
    groups and lowercase search cache (keeping `@modelcontextprotocol/sdk` and
    `zod` strictly lazy-loaded). Zero raw hex, zero amber, stepped foreground
    tokens for WCAG AA contrast `>= 4.5:1` (no row `opacity`). `Test connection`
    reads `Connection OK. 30 tools listed (X ms).`.
  - Guarded by `tests/mcp-setup.spec.ts`, `tests/mcp-setup-config.spec.ts`,
    `tests/mcp-inapp-engine.spec.ts`, and `mcp-server/test/tools-parity.test.ts`.
- Guarded by `tests/settings-revamp.spec.ts` as well.

## Help & tour screen — per-screen rules

Decided in the Help & tour revamp (2026-11-28); desktop only (zero CRDT schema
changes, `mobile/` untouched).

### Shell & navigation

- **Sidebar stays frozen**: `Help & tour` remains a single entry in
  `.sidebar-bottom-section`. Inside `.app-main`, `HelpApp` adopts the shared
  group-shell architecture (`.pomodoro-container.help-shell >
  .help-shell-inner`, `max-width: 1280px`, `padding: 1.25rem`, `gap: 1.25rem` —
  exact cross-group padding parity with Focus, Plan, Progress, and Settings).
- **Header & tab strip**: mono eyebrow `HELP & TOUR` above a dynamic `h1`
  (`OKR guide` · `About myOKR`), `.plan-tab-strip.help-tabs` underline tabs
  with module-level in-session tab memory, and static right meta
  `v{__APP_VERSION__} · Local-first` (hidden at `≤900px`).

### 2-column layout & in-place Walkthrough

- Both tabs use `.help-grid-body` (`minmax(0, 1.35fr) minmax(0, 1fr)`,
  re-stacking to `minmax(0, 1fr)` at `≤900px`), zero raw hex, `lucide-react`
  icons only, and strictly **one** solid `--color-primary` CTA per tab
  (`Launch product tour` on `OKR guide`; `GitHub repository` on `About`).
- **OKR guide**: left column pairs `THE MYOKR LOOP` (3 stages aligned with
  `CONTEXT.md` + inline quick-jump navigation buttons to Objectives, Day plan,
  and Weekly review) with `EFFECTIVE OKR PRACTICES` + external blog link; right
  rail pairs `INTERACTIVE PRODUCT TOUR` with `QUICK TIPS` (`⌘K`, local-first).
- **About**: left column shows `<LogoMark />`, version, author, platform/storage
  metadata, `GitHub repository` CTA, and an outlined `Configure cloud sync`
  deep-link to `Settings → Cloud sync`; right rail shows `PRIVACY &
  ARCHITECTURE`.
- **Walkthrough overlay (`Walkthrough.tsx`)**: launched in-place via React
  state from `App.tsx` (never `window.location.reload()`, so active timers keep
  running). Rendered as a native `<dialog class="walkthrough-overlay">` opened
  via `showModal()` (`overscroll-behavior: contain` on `:modal` and
  `::backdrop`, `display: flex` scoped to `[open]`), `<LogoMark />` replacing
  the legacy `🎯` emoji, solid `--color-primary` `.walkthrough-btn-start`,
  `Back` / `Next` desktop controls, and `×` / `Esc` dismissal that preserves
  persisted `'dismissed'` state when relaunched.
- Guarded by `tests/help-revamp.spec.ts` + `help-{darwin,linux}.png` baselines
  in `tests/visual-regression.spec.ts`.
