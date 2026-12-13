import { test, expect } from '@playwright/test';
import {
  DRIFT_PROMPT,
  EMPTY_SLOT,
  parseSlot,
  recordDismissed,
  recordHandled,
  recordRescued,
  recordShown,
  slotCandidates,
  slotStatus,
} from '../src/lib/prompt-slot';

// The Day plan prompt slot (RFC 0002 §3, arbiter from RFC 0003): one prompt per
// local day, chosen in priority order, pinned once shown.

const REVIEW = 'weekly-review';

test.describe('slot candidates', () => {
  test('an open day offers every prompt in priority order; a pinned day only the pinned one; a used day none', () => {
    expect(slotCandidates(EMPTY_SLOT, '2026-06-10', [REVIEW, DRIFT_PROMPT])).toEqual([REVIEW, DRIFT_PROMPT]);
    const shown = recordShown(EMPTY_SLOT, '2026-06-10', DRIFT_PROMPT, 'kr-essays');
    expect(slotCandidates(shown, '2026-06-10', [REVIEW, DRIFT_PROMPT])).toEqual([DRIFT_PROMPT]);
    expect(slotCandidates(recordDismissed(shown, '2026-06-10'), '2026-06-10', [REVIEW, DRIFT_PROMPT])).toEqual([]);
    expect(slotCandidates(recordDismissed(shown, '2026-06-10'), '2026-06-11', [REVIEW, DRIFT_PROMPT]))
      .toEqual([REVIEW, DRIFT_PROMPT]);
  });

  test('the weekly backoff holds back only the drift nudge', () => {
    let s = EMPTY_SLOT;
    for (const day of ['2026-06-10', '2026-06-11', '2026-06-12']) {
      s = recordDismissed(recordShown(s, day, DRIFT_PROMPT, 'kr-essays'), day);
    }
    expect(slotCandidates(s, '2026-06-13', [DRIFT_PROMPT])).toEqual([]);
    expect(slotCandidates(s, '2026-06-13', [REVIEW, DRIFT_PROMPT])).toEqual([REVIEW]);
    expect(slotCandidates(s, '2026-06-19', [REVIEW, DRIFT_PROMPT])).toEqual([REVIEW, DRIFT_PROMPT]);
  });
});

test.describe('prompt slot day record', () => {
  test('the slot pins its prompt for the day and closes after a rescue or a dismissal until tomorrow', () => {
    expect(slotStatus(EMPTY_SLOT, '2026-06-10')).toEqual({ kind: 'open' });
    const shown = recordShown(EMPTY_SLOT, '2026-06-10', 'drift', 'kr-essays');
    expect(slotStatus(shown, '2026-06-10')).toEqual({ kind: 'pinned', promptId: 'drift', krId: 'kr-essays' });
    expect(slotStatus(recordRescued(shown, '2026-06-10'), '2026-06-10')).toEqual({ kind: 'closed' });
    expect(slotStatus(recordDismissed(shown, '2026-06-10'), '2026-06-10')).toEqual({ kind: 'closed' });
    expect(slotStatus(recordDismissed(shown, '2026-06-10'), '2026-06-11')).toEqual({ kind: 'open' });
  });

  test('three dismissals in a row back the slot off to once a week; a rescue ends the backoff', () => {
    let s = EMPTY_SLOT;
    for (const day of ['2026-06-10', '2026-06-11', '2026-06-12']) {
      s = recordDismissed(recordShown(s, day, 'drift', 'kr-essays'), day);
    }
    expect(slotStatus(s, '2026-06-13')).toEqual({ kind: 'closed' });
    expect(slotStatus(s, '2026-06-18')).toEqual({ kind: 'closed' });
    expect(slotStatus(s, '2026-06-19')).toEqual({ kind: 'open' });
    // Dismissed again: another week off. A rescue resets everything.
    s = recordDismissed(recordShown(s, '2026-06-19', 'drift', 'kr-essays'), '2026-06-19');
    expect(slotStatus(s, '2026-06-25')).toEqual({ kind: 'closed' });
    s = recordRescued(recordShown(s, '2026-06-26', 'drift', 'kr-essays'), '2026-06-26');
    expect(slotStatus(s, '2026-06-27')).toEqual({ kind: 'open' });
    expect(s.dismissStreak).toBe(0);
  });

  test('a day the prompt was shown but ignored breaks the dismissal streak', () => {
    let s = EMPTY_SLOT;
    s = recordDismissed(recordShown(s, '2026-06-10', 'drift', 'kr-a'), '2026-06-10');
    s = recordDismissed(recordShown(s, '2026-06-11', 'drift', 'kr-a'), '2026-06-11');
    s = recordShown(s, '2026-06-12', 'drift', 'kr-a'); // shown, no action
    s = recordDismissed(recordShown(s, '2026-06-13', 'drift', 'kr-a'), '2026-06-13');
    expect(s.dismissStreak).toBe(1);
    expect(slotStatus(s, '2026-06-14')).toEqual({ kind: 'open' });
  });

  test('in the weekly backoff, a prompt that is shown and ignored still waits a week', () => {
    let s = EMPTY_SLOT;
    for (const day of ['2026-06-10', '2026-06-11', '2026-06-12']) {
      s = recordDismissed(recordShown(s, day, 'drift', 'kr-a'), day);
    }
    s = recordShown(s, '2026-06-19', 'drift', 'kr-a'); // the weekly showing, ignored
    expect(slotStatus(s, '2026-06-20')).toEqual({ kind: 'closed' });
    expect(slotStatus(s, '2026-06-25')).toEqual({ kind: 'closed' });
    expect(slotStatus(s, '2026-06-26')).toEqual({ kind: 'open' });
  });

  test('a pinned key result handled elsewhere closes the slot for the rest of the day', () => {
    const s = recordHandled(recordShown(EMPTY_SLOT, '2026-06-11', 'drift', 'kr-a'), '2026-06-11');
    expect(slotStatus(s, '2026-06-11')).toEqual({ kind: 'closed' });
    expect(slotStatus(s, '2026-06-12')).toEqual({ kind: 'open' });
    expect(parseSlot(JSON.stringify(s))).toEqual(s);
  });

  test('a handled day also breaks the dismissal streak, and in the backoff a handled showing still waits a week', () => {
    let s = EMPTY_SLOT;
    s = recordDismissed(recordShown(s, '2026-06-10', 'drift', 'kr-a'), '2026-06-10');
    s = recordHandled(recordShown(s, '2026-06-11', 'drift', 'kr-a'), '2026-06-11');
    s = recordShown(s, '2026-06-12', 'drift', 'kr-a');
    expect(s.dismissStreak).toBe(0);

    let b = EMPTY_SLOT;
    for (const day of ['2026-06-10', '2026-06-11', '2026-06-12']) {
      b = recordDismissed(recordShown(b, day, 'drift', 'kr-a'), day);
    }
    b = recordHandled(recordShown(b, '2026-06-19', 'drift', 'kr-a'), '2026-06-19');
    expect(slotStatus(b, '2026-06-25')).toEqual({ kind: 'closed' });
    expect(slotStatus(b, '2026-06-26')).toEqual({ kind: 'open' });
  });

  test('a malformed slot record reads as empty', () => {
    expect(parseSlot(null)).toEqual(EMPTY_SLOT);
    expect(parseSlot('{')).toEqual(EMPTY_SLOT);
    expect(parseSlot(JSON.stringify({ v: 9 }))).toEqual(EMPTY_SLOT);
  });
});

test.describe('the weekly backoff is drift-only (RFC 0003)', () => {
  test("a review dismissal neither counts toward nor breaks the drift nudge's streak", () => {
    let s = EMPTY_SLOT;
    s = recordDismissed(recordShown(s, '2026-06-08', DRIFT_PROMPT, 'kr-a'), '2026-06-08');
    s = recordDismissed(recordShown(s, '2026-06-09', REVIEW, null), '2026-06-09', REVIEW);
    s = recordDismissed(recordShown(s, '2026-06-10', DRIFT_PROMPT, 'kr-a'), '2026-06-10');
    expect(s.dismissStreak).toBe(2);
    expect(s.weeklyUntil).toBeNull();
    s = recordDismissed(recordShown(s, '2026-06-11', DRIFT_PROMPT, 'kr-a'), '2026-06-11');
    expect(s.weeklyUntil).toBe('2026-06-18');
  });

  test('an ignored review day is neutral too; an ignored drift day still breaks the streak across it', () => {
    let s = EMPTY_SLOT;
    s = recordDismissed(recordShown(s, '2026-06-08', DRIFT_PROMPT, 'kr-a'), '2026-06-08');
    s = recordDismissed(recordShown(s, '2026-06-09', DRIFT_PROMPT, 'kr-a'), '2026-06-09');
    s = recordShown(s, '2026-06-10', REVIEW, null); // shown, ignored
    s = recordDismissed(recordShown(s, '2026-06-11', DRIFT_PROMPT, 'kr-a'), '2026-06-11');
    expect(s.weeklyUntil).toBe('2026-06-18');

    let b = EMPTY_SLOT;
    b = recordDismissed(recordShown(b, '2026-06-08', DRIFT_PROMPT, 'kr-a'), '2026-06-08');
    b = recordShown(b, '2026-06-09', DRIFT_PROMPT, 'kr-a'); // ignored
    b = recordShown(b, '2026-06-10', REVIEW, null);
    b = recordDismissed(recordShown(b, '2026-06-11', DRIFT_PROMPT, 'kr-a'), '2026-06-11');
    expect(b.dismissStreak).toBe(1);
  });

  test('a review shown or acted on during the backoff neither extends nor ends it', () => {
    let s = EMPTY_SLOT;
    for (const day of ['2026-06-10', '2026-06-11', '2026-06-12']) {
      s = recordDismissed(recordShown(s, day, DRIFT_PROMPT, 'kr-a'), day);
    }
    s = recordRescued(recordShown(s, '2026-06-15', REVIEW, null), '2026-06-15', REVIEW);
    expect(s.weeklyUntil).toBe('2026-06-19');
    expect(s.dismissStreak).toBe(3);
    expect(slotCandidates(s, '2026-06-16', [REVIEW, DRIFT_PROMPT])).toEqual([REVIEW]);
  });
});
