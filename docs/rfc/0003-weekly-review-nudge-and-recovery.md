# RFC 0003: Weekly Review Nudge, `One change` Loop & No-Shame Recovery

## 1. Status & goal

**Status:** Built (Desktop-only; `mobile/` is out of scope; depends on [RFC 0002](./0002-drift-nudge-and-quick-rescue.md), whose `Day plan` prompt slot it shares with [RFC 0004](./0004-day-1-to-4-first-win-activation.md); amends RFC 0002 §3's weekly backoff). Settled on 2026-12-13 in a three-round grilling session and built the same day; the design now lives in `docs/design-system.md` (Today screen) and `CONTEXT.md` (`Review nudge`).

This RFC replaces the hardcoded `"Weekly review due Sunday"` footer on `Day plan` with a live `Weekly review` status and a calm prompt that only ever asks about last week, so missed weeks never pile up as debt. It also brings last week's `One change` commitment onto `Day plan`, so weekly reflection feeds back into daily focus.

## 2. Why

Weekly check-ins are the main retention anchor for personal OKRs, yet the `Current cycle` card on `Day plan` (`DayPlanBody.tsx`) ends in a static `Weekly review due Sunday` line that ignores reality:

- **Wrong timing and stale text:** a week becomes reviewable on Monday, once its Sunday has passed (a `Finished week`); on Sunday it cannot be reviewed at all. After the user finishes the review, the line still says `due Sunday`.
- **Shame spiral after missed weeks:** a solo user who misses 2 or 3 weeks faces a backlog that feels like debt. Many stop opening `Weekly review` instead of starting clean with last week.
- **`One change` stops at the review screen:** users answer `One change for next week?` in `Reflect`, and it shows in next week's `Week at a glance`, but not on `Day plan`. By Tuesday, the commitment is forgotten.

## 3. How it works

A pure selector looks at one week only: **last week**, the Monday to Sunday that ended most recently. Older weeks are never a target; they only change the wording.

> **Amended by [RFC 0004](./0004-day-1-to-4-first-win-activation.md):** the cold-start prompt is first in the slot, ahead of this one, and has its own cap (3 shown days and one `Not this cycle` per cycle), outside the drift-only weekly backoff. The `Current cycle` footer and the `One change` line show on the empty plan too, which now keeps its panels. The first-progress line sits directly under the slot, above the `One change` line.

```mermaid
stateDiagram-v2
  [*] --> not_eligible
  not_eligible --> due: last week's cycle had a key result all week
  due --> draft: review autosaved, not finished
  due --> reviewed: review finished
  draft --> reviewed: review finished
  due --> quiet: Not this week, or shown on 2 days
  draft --> quiet: Not this week, or shown on 2 days
  quiet --> due: next Monday, a new last week
  reviewed --> due: next Monday, a new last week
```

### Flow & module boundaries

1. **Which week, and when it is due (`src/lib/review-nudge.ts`, pure, no storage imports):**
   - The target is always last week. It belongs to the cycle of its Sunday (the exclusive-week rule in `src/lib/cycle-windows.ts`). If that cycle does not exist, nothing is due.
   - **Eligibility floor:** last week is due only if its cycle has at least one key result whose local creation date (`toLocalDateKey`) is on or before that week's Monday. A user who starts mid-week gets the first prompt after their first full week, and a brand-new user never sees a backlog.
   - States: `reviewed` (a completed review exists), `not_eligible`, `draft` (only a `Draft review` exists, ADR-0019), or `due`.
   - **Backlog wording:** when last week is due and the week before it is also eligible and has no completed review, the prompt uses the backlog copy. It still asks for last week only; there is no counter and nothing to skip. Reviewing last week clears it.
   - Week status (finished, reviewed, draft) comes from one pure helper shared with the `Cycle picker`: `src/lib/review-weeks.ts`, which now owns `findReviewForWeek` and `isDraftReview` (`okr-storage.ts` re-exports them).
2. **Prompt in the shared slot (`src/lib/prompt-slot.ts` + `DayPlanBody.tsx`):**
   - The slot record moves out of `drift-nudge.ts` into `prompt-slot.ts`, with a pure arbiter: `slotCandidates` lists the prompts the slot may show today, in priority order (RFC 0004's cold-start prompt when it ships, then this weekly review prompt, then the RFC 0002 drift nudge), and `pickSlotPrompt` gives the slot to the first one with something to offer.
   - RFC 0002's contract still holds: one prompt per local day, chosen once and pinned; any action or dismissal empties the slot until tomorrow without handing over; a pinned prompt that stops qualifying (for example the review was finished in `Progress`) empties the slot for the day.
   - **Cadence:** `Not this week` silences the prompt for that target week. If ignored, it shows on at most 2 days per target week (the first two days it is shown), then yields the slot to the drift nudge. A day counts as shown only while the window is visible: closing myOKR hides it to the tray, where `Day plan` stays mounted, and a day spent there is not used. If last week's review state changes while the prompt is pinned (a draft started or the review finished elsewhere), the slot counts it as handled for the day; the next day a remaining draft shows the draft variant, which still counts toward the 2 days. A Late review of an older week only changes the wording (backlog to due).
   - **The weekly backoff is drift-only (amends RFC 0002 §3):** the backoff after 3 dismissals in a row counts and blocks only the drift nudge. A review dismissal neither counts nor breaks the streak, and the review prompt is never blocked by it. RFC 0004's cold-start prompt is likewise outside it (its own cap is one dismissal per cycle).
   - The prompt is chosen only once cycles, key results and reviews are loaded, so the drift nudge is never pinned before reviews arrive.
3. **Navigation:** `Start review`, `Continue review`, `Review last week` and the footer all call `navigateToSection('weekly-review')`. `ProgressApp` mounts fresh from `Day plan`, and `defaultReviewSelection` (`CycleWeekPicker.tsx`) opens the most recent finished week, which is always last week here. No deep-link helper is needed.
4. **Live footer (`Current cycle` card):** a `<button>` (was a clickable `div`), never a count, and still shown after `Not this week`:
   - due: `Last week is ready to review`
   - draft: `Finish last week's review`
   - reviewed: `Last week reviewed`
   - otherwise: `Weekly review`

   It is hidden on the empty plan with the rest of the dashboard until RFC 0004 keeps the panels there.
5. **`One change` on `Day plan`:**
   - Source: the `One change` answer of last week's *completed* review only (calendar adjacency). No review, a draft, or a blank answer shows nothing. The `Week at a glance` commitment line reads the same `commitmentForWeek` (`review-weeks.ts`), so both surfaces agree.
   - A quiet text line directly below the prompt slot, not a card: `This week's one change: <answer>`. One line with ellipsis and the full text in a tooltip, not clickable, with a hide button for the rest of the week (device-local). It shows on the empty plan too and is not a prompt.
6. **Copy & tone (`docs/design-system.md`):** a flat hairline strip like the drift nudge, ghost buttons only (`Start focus` stays the single primary action), sentence case, no em-dashes.

| Variant | Copy | Actions |
|---|---|---|
| due | `Last week is ready to review. It takes a few minutes.` | `Start review` · `Not this week` |
| draft | `Your weekly review draft is ready to finish.` | `Continue review` · `Not this week` |
| backlog | `Missed a few weeks? Start fresh with last week.` | `Review last week` · `Not this week` |

After `Not this week`, the strip is replaced for 5 seconds by `No review reminder this week.`, announced in the polite live region, and focus moves to `Start focus`.

### Screen sketch (Day plan top)

```text
+------------------------------------------------------------------------+
| Weekly review                                                          |
| Missed a few weeks? Start fresh with last week.                        |
|                              [ Review last week ]   [ Not this week ]  |
+------------------------------------------------------------------------+
This week's one change: Start my first focus block before email.     [x]
```

## 4. Data

- **Automerge CRDT (`AppState`):** zero schema changes and zero writes. Everything derives from `cycles`, `objectives`, `keyResults` and `reviews`. `Late review` stays fully available in the `Cycle picker`.
- **`localStorage`:** one new device-local key, read and written with an in-memory fallback (Persistence Rule 8):
  - `myokr_review_nudge_state`: `{ v: 1, weekStart, shownOn, shownVariant, dismissed, oneChangeHiddenWeek }`. `weekStart` is the target week; `shownOn` holds the (at most 2) local dates the prompt showed for it; `shownVariant` is the variant last shown, to spot last week being drafted or finished while pinned; `dismissed` is `Not this week`. A new target week resets everything but `oneChangeHiddenWeek`, which names the week whose `One change` line is hidden.
  - `myokr_day_plan_prompt` keeps its shape; only drift showings and dismissals touch `dismissStreak` and `weeklyUntil`.
  - The adapters for the three `Day plan` prompt keys live in `src/lib/prompt-store.ts` (was `drift-nudge-store.ts`).
- **Mobile (`mobile/`):** out of scope. No CRDT fields change, and `mobile/lib` has no review-due, `One change` or commitment logic to mirror.

## 5. Safety

- **Nothing is deleted or fabricated:** the prompt never writes to Automerge; older weeks stay unreviewed and completable as a `Late review`.
- **Anti-shame:** only last week is ever asked for; never a count of missed weeks, never a red overdue state.
- **Fatigue:** one prompt per day; at most 2 showings per target week; `Not this week`; the drift nudge's own backoff and snooze ladder are untouched.
- **Honesty:** `It takes a few minutes`, not a precise time the three-step review cannot promise.
- **Persistence Rules 3 & 8:** every click updates React state first; `localStorage` writes are wrapped and never block navigation.
- **Draft safety (ADR-0019):** a `Draft review` never counts as reviewed and never supplies `One change`.
- **Design-system compliance:** semantic tokens only, sentence case, zero prose em-dashes, no new keyboard shortcuts (ADR-0011).

## 6. Open questions

- **Settled decisions (2026-12-13):**
  1. The target is last week only; older weeks change only the wording; no cycle for last week means nothing is due.
  2. Eligibility floor: a key result in that week's cycle created on or before its Monday.
  3. Cadence: `Not this week` per target week; at most 2 showings per target week, then the slot yields to the drift nudge.
  4. The desktop notification is deferred to a later RFC; this RFC is in-app only.
  5. `One change` comes only from last week's completed review.
  6. `One change` is a quiet line below the prompt slot, hideable for the week, shown on the empty plan, not a prompt.
  7. The backlog is copy only; `Skip older weeks` and its acknowledgement marker are dropped.
  8. No deep link: `defaultReviewSelection` already opens last week.
  9. The weekly backoff is drift-only (amends RFC 0002 §3).
  10. A pinned review prompt whose week changes state elsewhere counts as handled for the day.
  11. Priority stays RFC 0004, then RFC 0003, then RFC 0002; the 2-day cap counts only days actually shown.
  12. Footer: a live button with four states, never a count.
  13. One commitment rule (calendar adjacency) shared by `Day plan` and `Week at a glance`.
  14. `One change` copy: `This week's one change: <answer>`.
  15. Strip copy as in the table above.
  16. Architecture: `prompt-slot.ts` (record and arbiter), `review-weeks.ts`, `review-nudge.ts`, one prompt store.
  17. Built before RFC 0004, in one PR, starting with a slot refactor that changes no behavior.
- **Deferred:** a once-a-week desktop notification. It needs a permission check that never prompts (`sendNotification()` in `pomodoro-storage.ts` asks for permission), an App-level trigger, and a plan for an app that sits in the tray across midnight.

## 7. Build steps

1. **Prompt slot refactor:** move the slot record into `src/lib/prompt-slot.ts`, add `slotCandidates`, rename the store adapter to `prompt-store.ts`. No behavior change: the existing drift tests stay green.
2. **Pure selector and stores:** `review-weeks.ts` (shared week status, the adjacency `commitmentForWeek`), `review-nudge.ts` (`selectReviewNudge`, last week's status, `One change`, state transitions), review-aware slot records. Pure-Node tests with fixed dates.
3. **Strip, footer and `One change` UI:** `ReviewNudgeStrip`, the footer button, the `One change` line, `today.css`.
4. **Day plan wiring:** the arbiter order, `Not this week`, the 2-day cap, handled-elsewhere, navigation; Playwright E2E with a pinned clock; regenerated darwin and linux visual baselines.
5. **Docs:** a section in `docs/design-system.md`, `CONTEXT.md` (`Prompt slot`, `One change`), the persistence rules key table; status Built.
