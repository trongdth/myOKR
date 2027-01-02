# RFC 0004: First-Win Activation & Cycle Cold-Start

## 1. Status & goal

**Status:** Built (Desktop-only; `mobile/` is out of scope; shares the `Day plan` prompt slot with [RFC 0002](./0002-drift-nudge-and-quick-rescue.md) and [RFC 0003](./0003-weekly-review-nudge-and-recovery.md), and amends both: see §6). Settled on 2026-12-13 in a four-round grilling session and four adversarial design reviews; built on 2026-12-14. The design now lives in `docs/design-system.md` (Today screen).

This RFC helps a new solo user, and a user starting a new month, move their first key result above `0%` in the first days, with a short setup loop that ends in one real action. It replaces the dead-end empty `Day plan` with a setup the user can finish in one minute and a calm prompt for the first week.

## 2. Why

The working hypothesis is that a solo user whose first key result stays at `0%` stops adding goals within the first days. The app ships with zero telemetry, so this is a design assumption, not a measurement. Four gaps make that cliff steeper today:

- **A passive walkthrough and a dead end:** first launch shows three static slides, then `Day plan` with no tasks replaces its whole body with `No tasks in your daily plan`, which hides `Habits` and `Current cycle`.
- **The core advantage is hidden:** a new objective form defaults every key result to `manual`, which only moves when the user updates it by hand. Key results counted from focus sessions, finished tasks or habit ticks move by themselves.
- **A new month starts empty and silent:** a user with last month's goals sees `No active objectives in current cycle.` and nothing else. Cycles are seeded one month ahead and `Day plan` falls back to the newest cycle, so a missing month is invisible.
- **The last days of a month are a trap:** a cycle's span closes on its last Sunday (December 2026 closes on the 27th), and values are read only up to that day. A goal made on the 29th, in the calendar month, can never move.

## 3. How it works

```mermaid
flowchart TD
  Open["Day plan opens"] --> Which["Today's cycle: the cycle that<br/>holds today's week"]
  Which --> HasGoals{"Does it have goals?"}
  HasGoals -->|No| Brand{"No objectives and no tasks at all,<br/>setup not skipped?"}
  Brand -->|Yes| Setup["First-Win setup opens in the NOW area"]
  Brand -->|No| Panel["Current cycle panel:<br/>Copy last goals / Set a goal"]
  HasGoals -->|Yes| Zero{"Every tracked key result at zero,<br/>in the 7-day window?"}
  Zero -->|Yes| Cold["Cold-start prompt<br/>(slot priority 1)"]
  Zero -->|No| Normal["Normal Day plan"]
  Cold --> Act["One task, one session or one tick"]
  Setup --> Act
  Normal --> Act
  Act --> Move["First progress line, once per cycle"]
```

### Flow & module boundaries

1. **Which cycle is "this month" (`src/lib/month-cycle.ts`):** `Day plan`, `PlanDayModal` and the Focus tab label use the cycle that holds **today's week**. A week belongs to the month of its Sunday, so on Monday 28 December 2026 the cycle is January 2027. When that month has no cycle, the screen shows the `Current cycle` card of item 5 and the drift and cold-start prompts see no cycle. `Plan` and `Progress` keep `resolveCurrentCycle`. A month can hold twin cycles (two devices each made it before syncing); one rule, `pickMonthCycle`, picks among them for `Day plan`, `Plan` and `Progress`'s current cycle and for Copy: the cycle that has goals, then the oldest (a cycle with no `createdAt` counts as the oldest), then the lowest id. The weekly review's own lookups still take the first twin.
2. **`Day plan` keeps its panels (`DayPlanBody.tsx`):** the `Today` ring, `Focus streak`, `Habits`, `Current cycle` and the footer stay when no task is queued. The `NOW` area shows `Nothing queued for today.` with an inline starter form (`First step for <key result>`, `Add task`) and `Go to Tasks`. The form targets the first key result, in panel order, that a task can move, skipping one that is finished or snoozed and preferring one not acted on today; when every one was acted on today (the first task of a new install, just finished) it is the first of them, so an empty plan is never a dead end. It is not a prompt: it steps aside only while the slot shows a prompt that offers a task rescue, and never while it holds text or focus.
3. **First-Win setup (`src/components/today/FirstWinSetup.tsx`):** a card in the `NOW` grid area, two steps, each written when it finishes.
   - **Step 1, one goal that tracks itself:** an objective, one key result and a target (`DEFAULT_KR_TARGET`). The mode defaults to `focus_pomodoros` here only; `NewObjectiveForm` keeps `manual`. `Next` writes the cycle (when the month has none), the objective and the key result in one write. For a habit key result the step also asks for the habit's name (prefilled from the title) and writes the habit and its link in the same write, and there is no step 2.
   - **Step 2, one action now:** for focus and completed-task key results, one task (required title, 1 pomodoro, `do`, `today`, linked). `Start focus` stores the task and starts the session; `Save for later` adds it to the end of `Up next`. A manual key result has no step 2. While a session runs or is paused, only `Save for later` is offered.
   - It opens by itself only when there are no objectives and no tasks at all and it was not started or skipped on this device (submitting step 1 counts as started: a half-finished setup never reopens by itself, and the cold-start prompt is quiet for the rest of that day, as when the setup finishes). `Set a goal` on the `Current cycle` panel opens it any time; on a non-empty plan it covers the `NOW` card until saved or cancelled. `Skip` closes it in one click. Closing the first-launch walkthrough moves focus into it.
4. **Cold-start prompt (`src/lib/first-win.ts`, slot priority 1):** the first prompt in the shared slot, ahead of the weekly review prompt and the drift nudge, and outside the drift weekly backoff.
   - **When:** at least one tracked key result exists and every tracked one is still at zero. Tracked means focus and completed-task key results, and habit key results whose habit exists. Manual key results neither trigger nor block it.
   - **Window:** days 1 to 7, counted from the later of the 1st of the cycle month and the earliest local creation date among the tracked key results. A user who installs on the 20th gets their own week, and the drift nudge takes over right after.
   - **Cap:** at most 3 days per cycle, counting only days it was shown. `Not this cycle` ends it for the cycle. It is quiet while First-Win is open, and on the day setup was finished or skipped.
   - **Actions:** RFC 0002's rescue ladder for the first qualifying tracked key result in panel order (`Show habit`, `Add to today`, `Move to this cycle`, `Add starter task`), skipping a key result already acted on today. Once the Pomodoro budget is used up, only habit key results are offered. The task a rescue adds becomes the `NOW` task; while a focus session runs or is paused (started today) it goes right after `NOW`. A running break does not count: with auto-start a break follows every pomodoro.
5. **`Current cycle` panel with no goals:** `<Month> has no goals yet.` with `Copy <Prev>'s goals` and `Set a goal`. Copy takes the goals of the most recent earlier cycle that has any into this month, creating the cycle when missing and reusing an empty one. It refuses a month that already has goals. While First-Win is open the card shows text only.
6. **First-progress line:** one quiet line under the slot, the day the first tracked key result leaves zero, once per cycle, with a hide button. It is detected from the data, not from an event, and only for a cycle this device saw at zero first, so a user who already had progress never gets it. It names the day the progress happened: progress found on a later day (the app can start on `Session`, so `Day plan` may stay closed for days) is consumed without a line rather than shown as "first" on a day it did not happen.
7. **Walkthrough:** the three-slide modal still shows on a first launch. The 15% random re-show is gone, and with it the `Don't show again` checkbox, because a seen tour never returns by itself. `Help & tour` opens it on demand.

| Surface | Copy |
|---|---|
| Cold-start strip | `<key result>` with a grey `Not started` label; `No progress yet this cycle.` then `One focus session gets it moving.` / `Finishing one task gets it moving.` / `One tick of <habit> gets it moving.`, then the rescue question; `Not this cycle`, then `No start reminder this cycle.` |
| First-Win | `Start <Month> with one measurable goal` (the month `Day plan` is on, so January in the last days of December), `Step 1 of 2: Objective & key result`, `Next: add first action`, `Skip` (`Cancel` when the user opened it), then `Step 2 of 2: One first step for <key result>`, `Start focus`, `Save for later` |
| Empty plan | `Nothing queued for today.`, placeholder `First step for <key result>`, `Add task`, `Go to Tasks` |
| No goals | `<Month> has no goals yet.`, `Copy <Prev>'s goals`, `Set a goal` |
| First progress | `First progress this cycle: <key result>, 1 of 20 pomodoros.` |

### Screen sketch (`Day plan`, new user, step 1)

```text
+--------------------------------------------------+  +------------------+
| Start December with one measurable goal          |  | Today       0/8  |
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

- **Automerge CRDT (`AppState`):** zero schema changes. `walkthroughState` keeps its type (`'not_seen' | 'seen' | 'dismissed'`). Every create is an in-place write inside one `updateAutomergeDoc` (`src/lib/okr-storage.ts`):
  - `createGoal`: an objective and its first key result (and a habit with its link) into a cycle by id, or into a month's cycle, found or created;
  - `appendKeyResult`, `ensureCycleForMonth`, `appendClonedCycle`, `copyGoalsToMonth`;
  - `ensureCyclesExist` now pushes the defaults into an existing empty list.

  Each helper decides from the doc, not from the caller's state; aborts when something it was told about is gone; skips an id that is already stored, so a retry adds nothing; passes every pushed element through `sanitizeForAutomerge`; and returns the lists it stored. The `Objectives` screen's create paths (new objective, new blank cycle, add key result, clone) use them too.
- **`localStorage`:** one new device-local key, wrapped in `try/catch` with an in-memory fallback (Rule 8): `myokr_first_win_state`, `{ v: 1, setupDone, handledOn, coldStart: { month, shownOn, dismissed }, zeroSeen: { month, date }, firstMove: { month, krId, value, date, hidden } }`. Months are `YYYY-MM` keys of the cycle month. Each field is read on its own, and anything unreadable reads as empty (which can never fire the first-progress line, since that needs a zero sighting first).
- **Mobile (`mobile/`):** out of scope, and no schema changes. Historically tracked as a known risk (follow-up 07 of RFC 0002) because legacy mobile saves replaced whole lists, which could orphan an in-place desktop write. For this RFC the visible symptoms were a key result vanishing while its objective survived, a copied month disappearing, or mobile's `createNextCycle` dropping a month the desktop just made. *(Resolved by RFC 0009: mobile now writes in place via `mobile/rust/src/api/automerge_ops.rs` and folds foreign histories via `mobile/rust/src/foreign_merge.rs`.)* RFC 0006's write tools must go through the same in-place helpers and the one-cycle-per-month rule.

## 5. Safety

- **Rule 3 (UI never blocks on persistence):** `Skip`, `Cancel` and `Not this cycle` act first and persist after, and `Skip` and `Cancel` stay available while a save is in flight: a save that finishes after the user left still lands, but moves nothing (no step 2, no Session, no focus). Step 2 opens only after step 1 is confirmed stored, because its task links to that key result; the buttons that wait on a save say `aria-disabled` and the form says `aria-busy`.
- **Rules 1, 7 and 11:** creates push in place and never assign over a root list; every pushed element is sanitized; ids are chosen once per step, with a ref guard and a busy state on every button, so a double click adds nothing.
- **Fatigue budget:** one prompt per day (the slot contract is unchanged); the cold-start prompt shows on at most 3 days per cycle and ends with one dismissal; the first-progress line shows once per cycle; First-Win does not reopen by itself after a skip.
- **Honesty:** the cold-start copy never claims a lapse, a hint names what actually moves the key result, the first-progress line is derived from the data, and a key result that falls back to zero takes its line back.
- **No forced onboarding:** every step skips in one click; a returning user with goals or tasks never sees First-Win by itself.
- **Failure modes:** a write that finds its cycle, objective or source gone writes nothing and the screen reloads from the doc. A disk write that fails after the change reached the live doc counts as done (the doc saves it with the next write): the goal, task or copy is shown, nothing is offered twice, and a retry says so if it still cannot save. A month that already has goals refuses a copy. A form left open past midnight re-checks its target month when saved.
- **Days at the edge of a month:** a habit tick counts only inside its cycle's calendar month (`pace.ts`), while `Day plan`'s cycle is already next month from the Monday after the last Sunday. A habit goal made on 28 to 31 December therefore says that ticks count from 1 January instead of inviting one that would count for nothing (counting habit ticks over the cycle's span is the separate follow-up to RFC 0002's habit pace mismatch). On a closing Sunday itself `Day plan` still shows the closing cycle (D23: that Sunday belongs to it), so First-Win and Copy make goals for it and `Day plan` offers to copy them into the new month the next morning.
- **Test harness:** the mock environment seeds `myokr_first_win_state` as done for the seeded month, so default-seed specs and baselines do not show the new surfaces.
- **Design system:** semantic tokens only, sentence case, no em-dashes in copy, no new keyboard shortcuts (ADR-0011), ghost buttons except First-Win's own step buttons (one primary per step: `Next`, `Create goal` or `Start focus`), and still one primary action per screen. A primary that is not ready is `aria-disabled`, not `disabled`: it stays reachable, and pressing it (or Enter in a field) says what is missing and goes there.

## 6. Settled decisions and amendments

**Settled on 2026-12-13:**

1. "This month" is the cycle that holds today's week, for `Day plan`, `PlanDayModal` and the Focus tab label; `Plan` and `Progress` keep `resolveCurrentCycle`.
2. A month with no goals shows the `Current cycle` card (Copy, Set a goal). The clone follow-up bar of the Draft is dropped.
3. The empty plan keeps every panel; the starter form is not a prompt.
4. First-Win setup: two steps, written step by step, `focus_pomodoros` by default inside setup only, a habit created in step 1, opens by itself only for a user with no objectives and no tasks.
5. The walkthrough modal stays for a first launch; the random re-show and the checkbox go.
6. The cold-start window is 7 days from the later of the 1st and the first tracked key result; at most 3 shown days; manual key results are ignored.
7. Cold-start rescues and First-Win's `Start focus` task become the `NOW` task.
8. The first-progress line is on `Day plan` only, once per cycle, from data.
9. Cycle creates are in-place writes with one rule for twin months; edits and deletes in `OKRApp` stay as they are.
10. Desktop only.

**Amendments to built RFCs:**

- **RFC 0002 §3.1 and §3.3.1:** the empty-plan starter card is not a slot prompt, and `Show habit` on an empty plan highlights the row in the `Habits` panel, which now stays. RFC 0002's rule that a rescue never replaces the `NOW` task is amended for the cold-start prompt and for First-Win only.
- **RFC 0003 §3.4 and §6:** the footer shows on the empty plan. The cold-start prompt has its own cap: 3 shown days and one dismissal per cycle.
- **RFC 0005:** the `Day plan` current cycle in its read model follows item 1.
- **ADR-0021:** `DayPlanBody` and `PlanDayModal` still share `loadPaceInputs`, which now resolves today's cycle for both.

**Deferred:**

- Syncing before a copy or a first goal, to avoid two devices making the same month (components have no sync trigger; the twin rule covers what remains).
- Showing background sync failures in Settings.
- Cloning into the first empty or missing month, and deleting an empty twin cycle.
- Moving `OKRApp`'s edits and deletes onto in-place writes.
- Mobile's first sync, which historically plain-merged a doc that had its own history. *(Resolved by RFC 0009: `mobile/rust/src/foreign_merge.rs` now folds foreign histories.)*
- Counting habit ticks over the cycle's span, and what First-Win and Copy do on a closing Sunday (they make goals for the closing cycle).

## 7. Build steps

1. **Walkthrough cleanup:** remove the random re-show and the checkbox.
2. **In-place writers:** `createGoal` and its siblings, `ensureCyclesExist`, the twin rule in `month-cycle.ts`, and the `Objectives` screen's create paths on them; red-first tests, two-device merge tests.
3. **Rescue ladder:** move it from `drift-nudge.ts` into `kr-rescue.ts` so both prompts share it; no behavior change.
4. **Pure rules (`first-win.ts`):** window, cold-start selection, starter target, copy source, first-progress detection and the state, with pure-Node tests on fixed dates; `COLD_START_PROMPT` in `prompt-slot.ts`; the store adapters.
5. **Components:** `FirstWinSetup`, `NothingQueuedCard`, `CycleEmptyState`, `FirstMoveLine`, the cold-start variant of the strip, `kr-draft.css`.
6. **`Day plan` wiring:** the panels always render; the slot order; today's cycle for `loadPaceInputs` and the Focus label; Playwright E2E with a pinned clock; updated empty-plan assertions; regenerated darwin and linux baselines.
7. **Docs:** `docs/design-system.md`, the persistence rules key table, and the amendment notes above; status Built.
