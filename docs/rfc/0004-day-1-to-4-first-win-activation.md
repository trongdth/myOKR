# RFC 0004: Day 1–4 First-Win Activation & Cycle Cold-Start

## 1. Status & goal

**Status:** Draft (Desktop-only; `mobile/` is out of scope; shares the `Day plan` prompt slot with [RFC 0002](./0002-drift-nudge-and-quick-rescue.md) and [RFC 0003](./0003-weekly-review-nudge-and-recovery.md))

This RFC guides new solo users and fresh monthly cycles to move their first key result above `0%` within days 1 to 4, before early drop-off sets in. It replaces passive empty states with a short setup loop that links one objective directly to today's first focus session or habit tick.

## 2. Why

Solo OKR workspaces suffer a sharp early drop-off: when a user's first key result stays at `0%`, most stop adding goals within 4 days. Three gaps in `myOKR` reinforce that cold-start cliff today:

- **Passive walkthrough + empty dead end:** First launch shows three static schematic slides (`src/components/Walkthrough.tsx`) and drops the user onto `Day plan`, where `displayed.length === 0` (`DayPlanBody.tsx`, lines 315–323) collapses the entire screen into a generic `"No tasks in your daily plan"` box that hides both `Habits` and `Current cycle`.
- **Manual default hides `myOKR`'s core advantage:** `NewObjectiveForm.tsx` (line 32) defaults every first key result to `'manual'`. Solo users rarely remember to update manual sliders by hand, whereas derived modes (`focus_pomodoros`, `completed_tasks`, `habit`) advance automatically from daily work.
- **Month-2 cold start on `Cycle Cloning`:** Every new month starts at `0%`. In `OKRApp.tsx` (`handleCloneCycle`), cloning a cycle copies objectives and key results cleanly, but leaves the new month with zero starter tasks queued for Day 1.

## 3. How it works

Activation focuses on one measurable milestone: **move one key result from `0%` to `>0%` on Day 1** using a derived action, and protect Days 1–4 of every new cycle from staying stuck at `0%`.

```mermaid
flowchart LR
  Entry["Fresh app or<br/>new cycle at 0%"] --> HasObj{"Active cycle has<br/>any objective?"}
  HasObj -->|No| Setup["2-step First-Win Setup<br/>1. 1 Objective + 1 Derived KR<br/>2. 1 Starter Task or Habit"]
  Setup --> Ready["Day plan opens with<br/>NOW task or Habit ready"]
  HasObj -->|Yes, 0 tasks| Empty["Day plan keeps Cycle + Habits<br/>NOW slot offers starter task"]
  HasObj -->|Yes, Days 1-4 all 0%| Cold["Shared prompt slot:<br/>Pick 1 short session to start"]
  Ready --> Action["Complete 1 Pomodoro,<br/>finish 1 task, or tick 1 habit"]
  Empty --> Action
  Cold --> Action
  Action --> Win["KR moves 0% -> >0%<br/>Single-shot First-Move note"]
```

### Flow & module boundaries

1. **Preserve `Day plan` context when tasks are empty (`src/components/DayPlanBody.tsx`):**
   - Stop replacing the whole dashboard with a blank `EmptyState` when `displayed.length === 0`.
   - Keep the `Today` ring, `Focus streak`, `Habits`, and `Current cycle` panels visible.
   - Inside the `NOW` area:
     - If the active cycle has **0 objectives**: render a focused **First-Win Setup card** (`Set one goal for this month` -> opens the 2-step inline setup).
     - If objectives exist but **0 open tasks** exist: render a compact starter card (`Add one 25-minute task for <first KR>` -> quick-creates a linked task via `appendTask` from RFC 0002 and promotes it to `NOW task`). Per RFC 0002's slot contract, this card renders inside the shared prompt slot, so an empty plan never shows two starter buttons.
2. **2-step Interactive First-Win Setup (`src/components/today/FirstWinSetup.tsx`):**
   - **Step 1 (One goal, auto-tracked):** Inputs for **1 Objective title** and **1 Key Result** with a derived `CompletionMode` selector pre-selected to `focus_pomodoros` (or `completed_tasks` / `habit`, with `manual` still selectable). Default small, reachable monthly target (`DEFAULT_KR_TARGET`).
   - **Step 2 (One immediate action):**
     - For `focus_pomodoros` / `completed_tasks` / `focus_hours`: pre-filled starter task input (`1` or `2` pomos, `bucket: 'today'`, `category: 'do'`, linked to the new KR). Saving writes the objective, KR, and task via `updateAutomergeDoc`, stages the task as `NOW task` in `TodayPlan`, and offers `Start first focus session`.
     - For `habit`: creates and links the habit (`habitId` on the KR) so the user can tick Day 1 directly in the `Habits` panel.
   - **Walkthrough cleanup:** Keep `Walkthrough.tsx` intact for `Help & tour` (`relaunchMode: true`). Remove the `Math.random() < 0.15` random re-show in `shouldShowWalkthrough` (`src/lib/okr-storage.ts`, line 803) so `seen` behaves predictably without surprise popups.
3. **Day 1–4 Cold-Start Guardrail (`src/lib/first-win.ts` + `DayPlanBody.tsx`):**
   - Pure selector checks whether the active cycle is inside its opening window (`elapsedDays <= 4`), has at least one objective/KR, and **every KR in the cycle is still at `0%`**. Count `elapsedDays` from the 1st of the cycle month, not from `CycleSpan.start`: a span can start up to 6 days before the 1st, while the cycle only becomes active on the 1st (see RFC 0002 §3).
   - Renders in `DayPlanBody`'s shared single-prompt slot (priority #1, taking precedence during Days 1–4 before RFC 0002's 25% drift gate opens): `No progress logged yet this cycle. Run one short session to move your first key result.` with a direct `Start focus` or `Add starter task` CTA and a `Dismiss` button. RFC 0002's weekly backoff does not apply to this prompt (it is drift-only since [RFC 0003](./0003-weekly-review-nudge-and-recovery.md)); its own cap is one dismissal per cycle (`coldStartDismissedCycleId`).
4. **Single-shot First-Move Confirmation (`0% -> >0%`):**
   - When `myokr-data-synced` fires (after a Pomodoro finishes in `SessionView`, a task completes, or a habit ticks) and the active cycle transitions from all-zero to having its first KR `>0%`, show one calm, non-blocking inline notice (`First key result is moving: <KR title> is now N%.`) — once per cycle, auto-dismissing or dismissible, with zero confetti or badge gamification.
5. **`Cycle Cloning` continuity (`src/components/OKRApp.tsx`):**
   - After `handleCloneCycle` creates the next month's cloned objectives and KRs, show a lightweight inline follow-up bar on the new cycle: note how many `habit` KRs already stay wired automatically, and offer `Add a starter task` for the first non-habit KR so Day 1 of the next month is ready to run.

### Screen sketch (Day plan with 0 tasks, 0 objectives)

```text
+--------------------------------------------------+  +------------------+
| Start this month with one measurable goal        |  | Today       0/8  |
|                                                  |  | Focus streak  0d |
| Step 1 of 2: Objective & key result              |  +------------------+
| Objective:  [ Ship v2 retention loop          ]  |
| Key result: [ Finish 20 focus pomodoros       ]  |  +------------------+
| Track by:   [ Pomodoros v ]   Target: [ 20 ]     |  | Habits      0/0  |
|                                                  |  | December     0%  |
|              [ Next: add first action ]  [Skip]  |  +------------------+
+--------------------------------------------------+
```

## 4. Data

- **Automerge CRDT (`AppState`):** Zero schema changes.
  - Existing `walkthroughState` (`'not_seen' | 'seen' | 'dismissed'`) keeps its exact type so `mobile/` and existing tests (`tests/walkthrough.spec.ts`, `src/mocks/store.ts`) stay valid.
  - First-Win setup creates standard `Objective`, `KeyResult`, `PomodoroTask`, and/or `Habit` entries inside a single serialized `updateAutomergeDoc` call using `sanitizeForAutomerge`.
- **`localStorage`:** One new device-local key, wrapped in `try/catch` (Persistence Rule 8):
  - `myokr_first_win_state`:
    ```json
    {
      "dismissedSetup": false,
      "coldStartDismissedCycleId": "cycle-2026-12",
      "celebratedCycleId": "cycle-2026-12"
    }
    ```
- **Mobile (`mobile/`):** Out of scope. No Automerge schema changes are introduced.

## 5. Safety

- **Persistence Rule 3 (UI never blocks on persistence):** Every `Skip`, `Dismiss`, or step transition updates UI state immediately and persists asynchronously with `.catch(console.error)`. This avoids repeating the historical walkthrough incident where a storage error locked the overlay open.
- **Persistence Rule 1, 7 & 11:** Creating the starter objective/KR/task appends to `d.objectives`, `d.keyResults`, and `d.tasks` inside one `updateAutomergeDoc` callback with `sanitizeForAutomerge` (never overwriting root arrays with stale component state).
- **Zero forced onboarding lock-in:** Users can skip First-Win setup in one click and land on the standard `Day plan` immediately. Returning users with existing data never see First-Win setup.
- **Test harness compatibility:** Existing Playwright suites seed `walkthroughState: 'dismissed'` (`src/mocks/store.ts`) and seeded tasks; First-Win setup only triggers when `objectives.length === 0 && tasks.length === 0` (and not dismissed), so existing tests are not hijacked.
- **Anti-bloat & Design-system compliance:** No confetti, no badges, no modal chains, no prose em-dashes in UI copy, sentence case everywhere, semantic tokens only, and no new keyboard shortcuts (ADR-0011).

## 6. Open questions

1. **`NewObjectiveForm.tsx` default mode:** Should `NewObjectiveForm.tsx` (line 32) also change its default KR mode from `'manual'` to `'focus_pomodoros'` (or `'completed_tasks'`) for all new objectives, or keep `'manual'` in `Plan -> Objectives` and only default to a derived mode inside First-Win setup?
2. **Walkthrough relationship:** On a true brand-new install (`walkthroughState === 'not_seen'`), should we still show the 3-slide `Walkthrough.tsx` modal first and then land on the inline First-Win card on `Day plan`, or replace the first-launch modal entirely with the inline First-Win card while keeping `Walkthrough.tsx` in `Help & tour`?
3. **Cold-start day count:** Is `elapsedDays <= 4` (Days 1–4 of the cycle, matching the median Day-4 drop-off telemetry) the right window, or should it run through all of Week 1 (`elapsedDays <= 6`) until any KR moves above `0%`?

## 7. Build steps

1. **Add pure activation & first-move helpers (`src/lib/first-win.ts`):** Implement cold-start window detection, first-move (`0% -> >0%`) transition detection, and `localStorage` flag helpers with pure-Node unit tests.
2. **Refactor `DayPlanBody.tsx` empty state:** Preserve `Today`, `Focus streak`, `Habits`, and `Current cycle` panels when `displayed.length === 0`; plug the Day 1–4 cold-start prompt into the shared prompt slot built by RFC 0002 (priority #1).
3. **Build `FirstWinSetup.tsx` & atomic starter creation:** Implement the 2-step inline setup creating 1 Objective + 1 derived KR + 1 starter task/habit in one Rule-11 `updateAutomergeDoc` mutation, plus non-blocking `Skip` (Rule 3).
4. **Add single-shot First-Move confirmation & `shouldShowWalkthrough` cleanup:** Show the once-per-cycle `0% -> >0%` notice on `Day plan` / `Session` and remove the 15% random re-show in `src/lib/okr-storage.ts`.
5. **Add `Cycle Cloning` starter prompt (`src/components/OKRApp.tsx`) & Playwright tests:** Offer 1-click starter task creation after cloning a cycle, and add Playwright coverage for fresh-user First-Win, Rule-3 non-blocking dismiss, cold-start guardrail, and cycle-clone continuity.
