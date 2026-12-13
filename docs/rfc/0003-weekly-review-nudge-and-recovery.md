# RFC 0003: Weekly Review Nudge, `One change` Loop & No-Shame Recovery

## 1. Status & goal

**Status:** Draft (Desktop-only; `mobile/` is out of scope; shares the `Day plan` prompt slot with [RFC 0002](./0002-drift-nudge-and-quick-rescue.md))

This RFC replaces the hardcoded `"Weekly review due Sunday"` footer on `Day plan` with a state-aware `Weekly review` prompt and a guilt-free restart flow when weeks are skipped. It also brings last week's `One change` commitment onto `Day plan` so weekly reflection feeds directly back into daily focus.

## 2. Why

Weekly check-ins are the main retention anchor for personal OKRs, yet `DayPlanBody.tsx` currently renders a static line (`Weekly review due Sunday`, line 544) that ignores reality:

- **Wrong timing and stale text:** On Monday morning, when a `Finished week` actually becomes reviewable (a week whose Sunday has passed), the text still says `"due Sunday"`. After the user finishes the review, it still says `"due Sunday"`.
- **Shame spiral after missed weeks:** If a solo user gets busy and misses 2 or 3 weeks, facing a backlog of unreviewed weeks feels like debt. Many users stop opening `Weekly review` altogether instead of starting clean with last week.
- **`One change` stops at the review screen:** Users answer `"One change for next week?"` in `Reflect`, and it shows up inside next week's `Week at a glance`, but it is not surfaced on `Day plan` (`CONTEXT.md`). By Tuesday, the commitment is forgotten.

## 3. How it works

A pure selector inspects the active cycle's exclusive weeks (`src/lib/cycle-windows.ts`) and saved `reviews` (`src/lib/okr-storage.ts`) to compute the exact review state for today.

```mermaid
stateDiagram-v2
  [*] --> none_due: No unreviewed Finished week
  none_due --> one_due: Monday after a Finished week
  one_due --> draft_in_progress: User starts review (autosaved Draft review)
  draft_in_progress --> none_due: User finishes review
  one_due --> backlog_gap: 2+ consecutive unreviewed Finished weeks
  backlog_gap --> one_due: User clicks "Skip older weeks" (local ack)
  backlog_gap --> draft_in_progress: User clicks "Review last week"
  one_due --> none_due: User finishes review
```

### Flow & module boundaries

1. **Pure cadence selector (`src/lib/review-nudge.ts`):**
   - Uses `getExclusiveCycleMondays` (`src/lib/cycle-windows.ts`), `findReviewForWeek`, and `isDraftReview` (`src/lib/okr-storage.ts`) to list all `Finished weeks` (`sunday < todayISO`) in the active cycle (and the immediately preceding cycle during the first week of a new month, when that closing week just ended).
   - Filters out older weeks that the user already acknowledged via `Skip older weeks` (`acknowledgedBeforeWeekStart` in `localStorage`), **without ever mutating or hiding them inside the `Cycle picker`**.
   - Returns one of four states:
     - `none_due`: Nothing pending. Footer inside the `Current cycle` card stays quiet (for example, `Weekly review opens Monday` or `Last week reviewed`).
     - `draft_in_progress`: Latest target `Finished week` has a `Draft review`. Prompt copy: `Your weekly review draft is ready to finish.` CTA: `Continue review`.
     - `one_due`: Exactly one recent `Finished week` is unreviewed (and not snoozed for today). Prompt copy: `Last week is ready to review. Takes about 2 minutes.` CTA: `Start review`.
     - `backlog_gap`: Two or more unreviewed `Finished weeks` have accumulated. No red overdue count. Prompt copy: `Missed a few weeks? Start fresh with last week.` Primary CTA: `Review last week`, secondary button: `Skip older weeks`.
2. **Deep-link to the target week (`src/lib/navigation.ts` + `src/components/ReviewApp.tsx`):**
   - Add session-scoped helpers `requestReviewWeek(weekStart: string)` and `consumePendingReviewWeek(): string | null` in `src/lib/navigation.ts`, mirroring the existing `requestSettingsTab` pattern.
   - Clicking the prompt sets the target week and navigates via `navigateToSection('weekly-review')`. `ReviewApp.tsx` reads the pending week on mount/event and opens directly on that `Finished week`.
3. **Wire `One change` into `Day plan` (`src/lib/review-nudge.ts` + `src/components/DayPlanBody.tsx`):**
   - Helper `getActiveOneChange(reviews, todayISO)` finds the completed review for the immediately preceding week (`weekEnd` within the last 7 days) and reads its non-empty `one_change` prompt answer.
   - Renders as a quiet, single-line commitment row on `Day plan` (dismissible for the current week) such as `This week's focus: Block 09:00 before opening Slack.`
   - Kept visually subtle (`--text-secondary`, hairline border, no loud accent) so it does not compete with the `NOW` card or the shared prompt slot.
4. **Shared prompt slot & optional desktop notification:**
   - The `one_due` / `draft_in_progress` / `backlog_gap` prompt renders in `DayPlanBody`'s shared single-prompt slot (priority #2: below Day 1–4 cold-start in RFC 0004, above Calendar-Pace drift in RFC 0002).
   - The slot is built by RFC 0002 and its contract applies here: one prompt per local day, chosen once; any action or dismissal empties the slot until tomorrow without handing over to a lower-priority prompt; after 3 dismissals in a row the slot backs off to at most once a week (see [RFC 0002 §3](./0002-drift-nudge-and-quick-rescue.md)).
   - Optional desktop nudge: When the app opens on or after Monday morning with `one_due` and OS notifications are already granted, send **at most one** desktop notification for that `weekStart` (deduped in `localStorage`). Never re-prompt for notification permission here.

### Screen sketch (Day plan top slot + quiet Current cycle footer)

```text
+------------------------------------------------------------------------+
| Missed a few weeks? Start fresh with last week.                        |
|                        [ Review last week ]   [ Skip older weeks ]     |
+------------------------------------------------------------------------+

This week's focus: Start my first focus block before checking email.  [x]
```

## 4. Data

- **Automerge CRDT (`AppState`):** Zero schema changes. All review state derives from existing `reviews` and `cycles`. `Late review` remains fully available in `Cycle picker`.
- **`localStorage`:** One new device-local key, wrapped in `try/catch` (Persistence Rule 8):
  - `myokr_review_nudge_state`:
    ```json
    {
      "acknowledgedBeforeWeekStart": "2026-12-07",
      "snoozedUntil": "2026-12-11",
      "notifiedWeekStart": "2026-12-07",
      "dismissedOneChangeWeek": "2026-12-07"
    }
    ```
- **Mobile (`mobile/`):** Out of scope. No CRDT fields are touched, so Dropbox sync with Flutter stays untouched.

## 5. Safety

- **No data deletion on recovery:** `Skip older weeks` only advances `acknowledgedBeforeWeekStart` in `localStorage` so the prompt stops nudging for older missed weeks. Nothing in Automerge `reviews` is deleted or fabricated; the user can still complete any past week as a `Late review` inside `Weekly review`.
- **Anti-shaming & fatigue cap:** Never display red overdue counters (`3 overdue reviews`). Cap desktop notifications at 1 per finished week. Cap `DayPlanBody` at 1 visible top prompt across RFCs 0002–0004.
- **Persistence Rule 3 & Rule 8:** Dismissing `One change` or clicking `Skip older weeks` updates React state immediately and writes `localStorage` inside `try/catch`; a failed storage write never blocks navigation.
- **Draft safety (ADR-0019):** A `Draft review` still does not count as completed and never supplies `One change` until finished.
- **Design-system compliance:** Sentence case everywhere, zero prose em-dashes in UI copy, flat hairline surfaces, and no new keyboard shortcuts (ADR-0011).

## 6. Open questions

1. **Cross-month boundary week:** On the first Monday of a new month (when the prior cycle's final week just finished on Sunday), should `one_due` nudge the user to close out that prior cycle's final week right away, or only nudge for weeks inside the active cycle?
2. **Desktop notification default:** Should the single Monday morning OS notification be enabled whenever OS notification permission is already granted (matching Pomodoro session notifications), or gated behind a separate toggle in `Settings`?
3. **`One change` placement:** Should the 1-line `One change` reminder sit as a quiet footer strip inside the `NOW` / `Day plan` header area (always visible during the week until dismissed), or only appear when no higher-priority top prompt is showing?

## 7. Build steps

1. **Add pure review-cadence helpers (`src/lib/review-nudge.ts`):** Implement `computeReviewNudgeState`, `getActiveOneChange`, and `localStorage` state helpers; add pure-Node unit tests covering `none_due`, `draft_in_progress`, `one_due`, `backlog_gap`, `Skip older weeks`, and month boundaries.
2. **Add week deep-link in `src/lib/navigation.ts` and `src/components/ReviewApp.tsx`:** Support `requestReviewWeek` / `consumePendingReviewWeek` so clicking the prompt lands directly on the target `Finished week`.
3. **Update `DayPlanBody.tsx`:** Replace the static `"Weekly review due Sunday"` string with live footer status, wire the review prompt into the shared single-prompt slot, and render the dismissible `One change` focus line.
4. **Add 1-shot Monday desktop notification & Playwright tests:** Dedupe notification by `notifiedWeekStart`, and verify all four states, `Skip older weeks` non-destructive recovery, deep-link selection, and `One change` dismissal in Playwright.
