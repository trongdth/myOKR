# RFC 0002: Drift Nudge & 1-Click Rescue

## 1. Status & goal

**Status:** Built (Desktop-only; `mobile/` is out of scope; depends on [RFC 0001](./0001-pace-aware-day-plan.md)). Settled on 2026-12-12 in a grilling session and four adversarial design reviews; built on 2026-12-13 and hardened through three rounds of adversarial code review.

This RFC adds a calm, once-a-day prompt on `Day plan` that names one key result falling behind its `Pace marker` and offers one click to act on it today. It also builds the shared `Day plan` prompt slot that RFC 0003 and RFC 0004 plug into.

## 2. Why

Even with pace bars visible (RFC 0001), noticing a lagging key result and doing something about it are two different steps. Solo users stall on a key result for two reasons:

- **Out of sight, out of action:** a key result slips behind pace mid-month because no open task for it sits in today's `Day plan`, or no task exists for it at all.
- **High friction to fix:** the `Diagnostic callout` explains why an objective is behind, but the user still has to jump to `Plan -> Tasks`, create or find a linked task, come back to `Day plan`, and re-plan the day. Most users close the app instead.

## 3. How it works

A pure selector picks **at most one** key result per local day. The shared prompt slot shows it at the top of `Day plan`, above everything else, including the empty plan.

> **Amended by [RFC 0004](./0004-day-1-to-4-first-win-activation.md):** the empty plan's own starter form is a card in the `NOW` area, not a slot prompt, and the `Habits`, `Today` and `Current cycle` panels stay on an empty plan, so `Show habit` highlights the row in the `Habits` panel instead of opening the `Habits` screen. The rule that a rescue never replaces the `NOW` task is amended for the cold-start prompt and First-Win only: their tasks become `NOW` (right after a running or paused session). The drift nudge still queues at the end of `Up next`.

```mermaid
flowchart TD
  Start["Day plan renders"] --> Used{"Slot already used today,<br/>or in weekly backoff?"}
  Used -->|Yes| Hide["Show nothing"]
  Used -->|No| Gate{"Pace marker >= 25%, cycle open,<br/>7+ days since the 1st of the month?"}
  Gate -->|No| Hide
  Gate -->|Yes| Cands["Candidates: Behind pace or At risk in krPaceMap,<br/>1+ whole unit behind, KR 7+ days old"]
  Cands --> Drop["Drop: manual KRs, habit KRs without a habit,<br/>On track in a review from the last 14 days,<br/>snoozed KRs, KRs acted on today"]
  Drop --> Final{"Last 7 days of the span?"}
  Final -->|No| Worst["Rank by lowest projected landing"]
  Final -->|Yes| Near["Drop 0% KRs, rank by smallest remaining gap"]
  Worst --> Pin["Pin today's KR"]
  Near --> Pin
  Pin --> Act{"Rescue for that KR"}
  Act -->|"Habit KR"| A1["Show habit"]
  Act -->|"Open linked task not in today's plan"| A2["Add task to today"]
  Act -->|"Open task on the same KR last cycle"| A3["Move to this cycle"]
  Act -->|"Otherwise"| A4["Add starter task"]
```

### Flow & module boundaries

1. **Shared Day plan prompt slot (built here, `DayPlanBody.tsx`):**
   - Renders above the `displayed.length === 0` empty state, so it shows even when today's plan is empty.
   - Priority: RFC 0004 cold-start prompt, then RFC 0003 weekly review prompt, then this RFC's drift nudge. RFC 0004's empty-plan starter card belongs in the slot too.
   - **One prompt per local day.** The prompt and its key result are chosen once and kept for the day. Any rescue or dismissal empties the slot until tomorrow; it never hands over to a lower-priority prompt the same day. If the pinned key result gets acted on elsewhere, stops qualifying, or is deleted, the slot empties for the day, and stays empty even if that later reverses (a habit unticked).
   - The selector reads only fresh data: today's rebuilt plan (never yesterday's after midnight) and a loaded `Session`. While the starter form is open the strip keeps the nudge it opened with.
   - **Weekly backoff:** after 3 dismissals in a row (counted over days the slot was shown, so a shown day without a dismissal breaks the streak), the slot shows at most once a week until the user takes a rescue action. During the backoff every showing waits a week, whether it is dismissed or ignored. Amended by [RFC 0003](./0003-weekly-review-nudge-and-recovery.md): the backoff counts and blocks only the drift nudge; the other prompts in the slot keep their own caps.
2. **Pure drift selector (`src/lib/drift-nudge.ts`, `selectDriftNudge`):** no storage imports, so it runs in pure-Node tests.
   - **Gate:** `markerPct >= 25`, the cycle is not `closed`, and at least 7 days have passed since the 1st of the cycle month. A span can start up to 6 days before the 1st (the February 2026 span starts Jan 26), while the cycle only becomes active on the 1st.
   - **Candidates:** key results in `krPaceMap` (which already excludes `targetValue <= 0`) whose `Pace status` is `behind_pace` or `at_risk`, that are at least one whole unit behind (`target × markerPct / 100 − value >= 1`), and that were created at least 7 days ago.
   - **Never nudged:**
     - `manual` key results. Their value changes only at reviews, so the weekly review (RFC 0003) owns them.
     - `habit` key results whose habit is missing or deleted.
     - Key results scored `On track` in the latest completed weekly review from the last 14 days. Manual `Confidence` wins over derived pace (ADR-0021).
     - Snoozed key results.
     - Key results **acted on today**. Any of these counts:
       - a linked task is in today's plan, open or completed today;
       - a focus session ran today on a linked task;
       - its habit was ticked today;
       - a linked task, or a rolled-over task from an earlier cycle, was skipped today (the strip never undoes a skip);
       - a linked task is being focused in `Session`: running now, or paused after being started today (a pause left from an earlier day, or a selection that never started, does not count).
   - **Habit key results** qualify only when they are behind on the days that can count in the cycle month **and** have no tick yesterday or the day before.
   - **Budget:** once today's Pomodoro budget is used up, only habit nudges show.
   - **Ranking:** lowest projected landing first (`pickWorst` over `getProjectedLanding`, both in `pace.ts`; habit key results project against their countable-days marker). In the last 7 days of the span, 0% key results are dropped and the smallest remaining gap ranks first, so a nearly done key result gets the nudge.
3. **Rescue actions (`src/components/today/DriftNudgeStrip.tsx`), in this order of precedence:**
   1. **Habit key result: `Show habit`.** Scrolls to, highlights and focuses the habit's row in the Day plan `Habits` panel. It writes nothing; the user ticks the habit themselves. An empty plan has no `Habits` panel, so there it opens the Habits screen instead.
   2. **Open linked task in this cycle, not in today's plan: `Add to today`.** The task must not be completed, skipped today, or categorized `delete` or `delegate`. It goes at the end of `Up next`, even past the daily budget, and never replaces the `NOW` task. When the plan is empty it becomes the `NOW` task. The confirmation says when the task goes over today's budget.
   3. **Open task linked to the same-titled key result (under a same-titled objective) in an earlier cycle: `Move to this cycle`.** Earlier cycles are searched newest first, and Day plan rank breaks ties within a cycle; Delete and Delegate tasks and tasks skipped today are never offered. A task that already has focus work stays where it is whenever either key result (the earlier one or this one) counts focus: focus values count a linked task's whole session history, so moving it would carry that work over and lower the closed cycle's result. Otherwise it can move. The copy says the task "still counts for an earlier cycle". This relinks the task in place with `assignTaskKeyResults`, so its work counts for this cycle's key result from now on. Nothing else changes.
   4. **Otherwise: `Add starter task`.** A single-row inline form: a required, trimmed title (placeholder `First step for <key result>`), 1 pomodoro, `category: 'do'`, `bucket: 'today'`, linked to the key result. The form pins its key result while it is open, re-checks that the key result still exists on submit, and handles Enter and Escape on the input only (ADR-0011).
   - After any rescue, a short confirmation shows, then the slot stays empty for the day.
4. **Not today:** empties the slot for the day **and** snoozes that key result for 1 day, then 3 days, then 7 days for the third and every later snooze. The count is per cycle.
5. **Copy & visual tone (`docs/design-system.md`):**
   - Forward-looking copy in the key result's own units, built from the remaining units and the weeks left, counted the way `computeWhyRows` counts them. Example: `Write four essays: 4 essays to go, 3 weeks left. Add a starter task for today?`
   - `Pace status` shows as a small text label (`Behind pace` or `At risk`) in its semantic token; a 0% key result shows the label in neutral grey (ADR-0020). No colored left edge: it would collide with the `Up next` category edges.
   - Ghost buttons only. `Start focus` stays the single primary action on the screen.
   - Flat hairline surface (`--bg-card` + `--border-subtle`), sentence case, zero prose em-dashes, never `--color-streak`.
   - A persistent polite live region in `DayPlanBody` announces confirmations. When the strip closes, focus moves to the `NOW` card's `Start focus` (after `Show habit`, to the habit's row).

### Screen sketch

```text
+--------------------------------------------------------------------------+
| Write four essays  At risk                                               |
| 4 essays to go, 3 weeks left. Add a starter task for today?              |
|                                  [ Add starter task ]   [ Not today ]    |
+--------------------------------------------------------------------------+
```

## 4. Data

- **Automerge CRDT (`AppState`):** zero new fields. Every write is an in-place update inside `updateAutomergeDoc`:
  - `appendTask(task)` (`src/lib/pomodoro-storage.ts`) pushes one sanitized task onto `d.tasks` and returns the updated task list.
  - `Move to this cycle` reuses `assignTaskKeyResults`.
  - The `Habits` panel and the Habits screen write through new field-level helpers (`addHabit`, `setHabitTick`, `setHabitStatus` in `src/lib/habit-storage.ts`) instead of overwriting the whole `habits` list.
- **`localStorage`:** two device-local keys, each wrapped in `try/catch` with an in-memory fallback (Rule 8):
  - `myokr_drift_nudge_dismissed`: `{ v: 1, entries: { "<cycleId>:<keyResultId>": { snoozeUntil: 'YYYY-MM-DD', count } } }`. `snoozeUntil` is the first local date the key result may show again. Entries are pruned only on write, only when the active cycle is known (other cycles' entries are dropped), and never because they expired, so the ladder keeps its count.
  - `myokr_day_plan_prompt`: `{ v: 1, date, promptId, krId, outcome, dismissStreak, weeklyUntil }`, the slot's record of today's prompt and the weekly backoff.
- **Mobile (`mobile/`):** out of scope. Known risk, tracked separately: mobile saves replace whole lists (`mobile/rust/src/api/simple.rs`), so a phone write made before it syncs erases desktop in-place writes to that list on merge. This affects every desktop in-place helper, including the starter task. Because "acted on today" is derived from the document, a lost rescue simply makes the key result eligible again.

## 5. Safety

- **Persistence Rule 11 (in-place updates):** helpers change single fields or push single items. They never replace a root list, and create one only when it is absent.
- **Starter task ordering:** `buildTodayList` drops plan ids it cannot find in `tasks`, so the order is fixed: await `appendTask`, add the stored task to `SessionProvider`'s tasks (`SessionProvider.addTask`, merged into state so concurrent optimistic edits survive), insert the id into `TodayPlan` only if absent, then fire `myokr-data-synced` once.
- **Persistence Rules 3 & 7:** act on the click first (collapse the strip, guard against a double submit), persist with `.catch(console.error)`, and pass created objects through `sanitizeForAutomerge`.
- **Stale after midnight:** the nudge carries its local date; handlers re-check it before writing, and `Day plan` recomputes at local midnight and when the window becomes visible again.
- **Fatigue budget:** one prompt per day; the weekly backoff; the per-key-result snooze ladder; no nudges in the first 7 days of a cycle or of a key result; a skip is never undone.
- **Honesty:** the habit rescue never writes a tick; `Add to today` says when it goes over budget; 0% stays neutral.
- **Pre-existing bugs fixed alongside:** the `Habits` panel and the Habits screen stop overwriting the whole `habits` list; cycle cloning keeps `habitId` (mobile's clone already did); a sync whose upload fails after a merge still fires `myokr-data-synced`, so the merged data shows.

## 6. Open questions

- **Settled decisions (2026-12-12):** the gate and the 7-day rules; the one-unit minimum gap; no manual key results; the habit lapse rule with a non-writing `Show habit` action; respecting `On track`; one prompt per day with weekly backoff; the 1/3/7-day snooze ladder; `Move to this cycle` for rolled-over tasks; final-week ranking; forward-looking copy with text labels; the starter task defaults; placement past the budget; the in-place write path.
- **Tracked separately:** mobile in-place list writes and sync-on-resume; the habit pace mismatch in `pace.ts` (the marker counts span days, while ticks count only within the calendar month), which also affects RFC 0001's surfaces.

## 7. Build steps

1. **Persistence fixes and helpers:** `appendTask`, `addHabit`, `setHabitTick`, `setHabitStatus`; move the `Habits` panel and Habits screen onto them; keep `habitId` on clone; fire the sync event when an upload fails after a merge. Each fix gets a regression test proven red on the old code.
2. **Pure selector and stores (`src/lib/drift-nudge.ts`):** `selectDriftNudge` and the pure snooze and slot store functions; thin `localStorage` adapters live in `src/lib/drift-nudge-store.ts`. Pure-Node unit tests pin every rule above with fixed dates.
3. **Slot and strip UI:** `DriftNudgeStrip`, `today.css`, and `SessionProvider.addTask`.
4. **Day plan wiring:** the slot above the empty state, the four rescues, `Not today`, the midnight recompute; Playwright E2E tests with a pinned clock; regenerated darwin and linux visual baselines.
5. **Docs:** a drift strip section in `docs/design-system.md` and `Drift nudge` in `CONTEXT.md`.
