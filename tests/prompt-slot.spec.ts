import { test, expect } from '@playwright/test';
import {
  COLD_START_PROMPT,
  DRIFT_PROMPT,
  EMPTY_SLOT,
  REVIEW_PROMPT,
  parseSlot,
  pickSlotPrompt,
  pinnedPrompt,
  recordDismissed,
  recordHandled,
  recordRescued,
  recordShown,
  slotCandidates,
  type SlotState,
} from '../src/lib/prompt-slot';

// The Day plan prompt slot (RFC 0002 §3, arbiter from RFC 0003): one prompt per
// local day, chosen in priority order, pinned once shown.

const BOTH = [REVIEW_PROMPT, DRIFT_PROMPT] as const;

/** What the drift nudge sees of the slot on a day. */
function driftView(s: SlotState, day: string): 'open' | 'pinned' | 'closed' {
  if (pinnedPrompt(s, day)) return 'pinned';
  return slotCandidates(s, day, [DRIFT_PROMPT]).length > 0 ? 'open' : 'closed';
}

/** Three drift dismissals in a row from Jun 10: the weekly backoff runs until Jun 19. */
function backedOff(): SlotState {
  let s = EMPTY_SLOT;
  for (const day of ['2026-06-10', '2026-06-11', '2026-06-12']) {
    s = recordDismissed(recordShown(s, day, DRIFT_PROMPT, 'kr-a'), day, DRIFT_PROMPT);
  }
  return s;
}

test.describe('the arbiter', () => {
  test('an open day offers every prompt in priority order; a pinned day only the pinned one; a used day none', () => {
    expect(slotCandidates(EMPTY_SLOT, '2026-06-10', BOTH)).toEqual([REVIEW_PROMPT, DRIFT_PROMPT]);
    const shown = recordShown(EMPTY_SLOT, '2026-06-10', DRIFT_PROMPT, 'kr-essays');
    expect(slotCandidates(shown, '2026-06-10', BOTH)).toEqual([DRIFT_PROMPT]);
    expect(slotCandidates(recordDismissed(shown, '2026-06-10', DRIFT_PROMPT), '2026-06-10', BOTH)).toEqual([]);
    expect(slotCandidates(recordDismissed(shown, '2026-06-10', DRIFT_PROMPT), '2026-06-11', BOTH)).toEqual(BOTH);
  });

  test('the slot goes to the highest prompt with something to offer', () => {
    expect(pickSlotPrompt(BOTH, { [REVIEW_PROMPT]: { variant: 'due' }, [DRIFT_PROMPT]: { krId: 'kr-a' } })).toBe(REVIEW_PROMPT);
    expect(pickSlotPrompt(BOTH, { [REVIEW_PROMPT]: null, [DRIFT_PROMPT]: { krId: 'kr-a' } })).toBe(DRIFT_PROMPT);
    expect(pickSlotPrompt([DRIFT_PROMPT], { [REVIEW_PROMPT]: { variant: 'due' }, [DRIFT_PROMPT]: null })).toBeNull();
  });

  test('a prompt pinned by a build that knows more prompts leaves the slot empty for the day', () => {
    const future: SlotState = { ...EMPTY_SLOT, date: '2026-06-10', promptId: 'cold-start', outcome: 'shown' };
    expect(slotCandidates(future, '2026-06-10', BOTH)).toEqual([]);
    expect(slotCandidates(future, '2026-06-11', BOTH)).toEqual(BOTH);
  });

  test('the weekly backoff holds back only the drift nudge', () => {
    const s = backedOff();
    expect(slotCandidates(s, '2026-06-13', [DRIFT_PROMPT])).toEqual([]);
    expect(slotCandidates(s, '2026-06-13', BOTH)).toEqual([REVIEW_PROMPT]);
    expect(slotCandidates(s, '2026-06-19', BOTH)).toEqual(BOTH);
  });
});

test.describe('prompt slot day record', () => {
  test('the slot pins its prompt for the day and closes after a rescue or a dismissal until tomorrow', () => {
    expect(driftView(EMPTY_SLOT, '2026-06-10')).toBe('open');
    const shown = recordShown(EMPTY_SLOT, '2026-06-10', DRIFT_PROMPT, 'kr-essays');
    expect(pinnedPrompt(shown, '2026-06-10')).toEqual({ promptId: DRIFT_PROMPT, krId: 'kr-essays' });
    expect(driftView(recordRescued(shown, '2026-06-10', DRIFT_PROMPT), '2026-06-10')).toBe('closed');
    expect(driftView(recordDismissed(shown, '2026-06-10', DRIFT_PROMPT), '2026-06-10')).toBe('closed');
    expect(driftView(recordDismissed(shown, '2026-06-10', DRIFT_PROMPT), '2026-06-11')).toBe('open');
  });

  test('three dismissals in a row back the slot off to once a week; a rescue ends the backoff', () => {
    let s = backedOff();
    expect(driftView(s, '2026-06-13')).toBe('closed');
    expect(driftView(s, '2026-06-18')).toBe('closed');
    expect(driftView(s, '2026-06-19')).toBe('open');
    // Dismissed again: another week off. A rescue resets everything.
    s = recordDismissed(recordShown(s, '2026-06-19', DRIFT_PROMPT, 'kr-essays'), '2026-06-19', DRIFT_PROMPT);
    expect(driftView(s, '2026-06-25')).toBe('closed');
    s = recordRescued(recordShown(s, '2026-06-26', DRIFT_PROMPT, 'kr-essays'), '2026-06-26', DRIFT_PROMPT);
    expect(driftView(s, '2026-06-27')).toBe('open');
    expect(s.dismissStreak).toBe(0);
  });

  test('a day the prompt was shown but ignored breaks the dismissal streak', () => {
    let s = EMPTY_SLOT;
    s = recordDismissed(recordShown(s, '2026-06-10', DRIFT_PROMPT, 'kr-a'), '2026-06-10', DRIFT_PROMPT);
    s = recordDismissed(recordShown(s, '2026-06-11', DRIFT_PROMPT, 'kr-a'), '2026-06-11', DRIFT_PROMPT);
    s = recordShown(s, '2026-06-12', DRIFT_PROMPT, 'kr-a'); // shown, no action
    s = recordDismissed(recordShown(s, '2026-06-13', DRIFT_PROMPT, 'kr-a'), '2026-06-13', DRIFT_PROMPT);
    expect(s.dismissStreak).toBe(1);
    expect(driftView(s, '2026-06-14')).toBe('open');
  });

  test('in the weekly backoff, a prompt that is shown and ignored still waits a week', () => {
    const s = recordShown(backedOff(), '2026-06-19', DRIFT_PROMPT, 'kr-a'); // the weekly showing, ignored
    expect(driftView(s, '2026-06-20')).toBe('closed');
    expect(driftView(s, '2026-06-25')).toBe('closed');
    expect(driftView(s, '2026-06-26')).toBe('open');
  });

  test('a pinned key result handled elsewhere closes the slot for the rest of the day', () => {
    const s = recordHandled(recordShown(EMPTY_SLOT, '2026-06-11', DRIFT_PROMPT, 'kr-a'), '2026-06-11');
    expect(driftView(s, '2026-06-11')).toBe('closed');
    expect(driftView(s, '2026-06-12')).toBe('open');
    expect(parseSlot(JSON.stringify(s))).toEqual(s);
  });

  test('a handled day also breaks the dismissal streak, and in the backoff a handled showing still waits a week', () => {
    let s = EMPTY_SLOT;
    s = recordDismissed(recordShown(s, '2026-06-10', DRIFT_PROMPT, 'kr-a'), '2026-06-10', DRIFT_PROMPT);
    s = recordHandled(recordShown(s, '2026-06-11', DRIFT_PROMPT, 'kr-a'), '2026-06-11');
    s = recordShown(s, '2026-06-12', DRIFT_PROMPT, 'kr-a');
    expect(s.dismissStreak).toBe(0);

    const b = recordHandled(recordShown(backedOff(), '2026-06-19', DRIFT_PROMPT, 'kr-a'), '2026-06-19');
    expect(driftView(b, '2026-06-25')).toBe('closed');
    expect(driftView(b, '2026-06-26')).toBe('open');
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
    s = recordDismissed(recordShown(s, '2026-06-08', DRIFT_PROMPT, 'kr-a'), '2026-06-08', DRIFT_PROMPT);
    s = recordDismissed(recordShown(s, '2026-06-09', REVIEW_PROMPT, null), '2026-06-09', REVIEW_PROMPT);
    s = recordDismissed(recordShown(s, '2026-06-10', DRIFT_PROMPT, 'kr-a'), '2026-06-10', DRIFT_PROMPT);
    expect(s.dismissStreak).toBe(2);
    expect(s.weeklyUntil).toBeNull();
    s = recordDismissed(recordShown(s, '2026-06-11', DRIFT_PROMPT, 'kr-a'), '2026-06-11', DRIFT_PROMPT);
    expect(s.weeklyUntil).toBe('2026-06-18');
  });

  test('an ignored review day is neutral too; an ignored drift day still breaks the streak across it', () => {
    let s = EMPTY_SLOT;
    s = recordDismissed(recordShown(s, '2026-06-08', DRIFT_PROMPT, 'kr-a'), '2026-06-08', DRIFT_PROMPT);
    s = recordDismissed(recordShown(s, '2026-06-09', DRIFT_PROMPT, 'kr-a'), '2026-06-09', DRIFT_PROMPT);
    s = recordShown(s, '2026-06-10', REVIEW_PROMPT, null); // shown, ignored
    s = recordDismissed(recordShown(s, '2026-06-11', DRIFT_PROMPT, 'kr-a'), '2026-06-11', DRIFT_PROMPT);
    expect(s.weeklyUntil).toBe('2026-06-18');

    let b = EMPTY_SLOT;
    b = recordDismissed(recordShown(b, '2026-06-08', DRIFT_PROMPT, 'kr-a'), '2026-06-08', DRIFT_PROMPT);
    b = recordShown(b, '2026-06-09', DRIFT_PROMPT, 'kr-a'); // ignored
    b = recordShown(b, '2026-06-10', REVIEW_PROMPT, null);
    b = recordDismissed(recordShown(b, '2026-06-11', DRIFT_PROMPT, 'kr-a'), '2026-06-11', DRIFT_PROMPT);
    expect(b.dismissStreak).toBe(1);
  });

  test('a review shown or acted on during the backoff neither extends nor ends it', () => {
    const s = recordRescued(recordShown(backedOff(), '2026-06-15', REVIEW_PROMPT, null), '2026-06-15', REVIEW_PROMPT);
    expect(s.weeklyUntil).toBe('2026-06-19');
    expect(s.dismissStreak).toBe(3);
    expect(slotCandidates(s, '2026-06-16', BOTH)).toEqual([REVIEW_PROMPT]);
  });
});

test.describe('the cold-start prompt (RFC 0004)', () => {
  const ALL = [COLD_START_PROMPT, REVIEW_PROMPT, DRIFT_PROMPT] as const;

  test('it comes first: an open day offers it ahead of the review prompt and the drift nudge', () => {
    expect(slotCandidates(EMPTY_SLOT, '2026-06-03', ALL)).toEqual([COLD_START_PROMPT, REVIEW_PROMPT, DRIFT_PROMPT]);
    expect(pickSlotPrompt(ALL, {
      [COLD_START_PROMPT]: { krId: 'kr-a' }, [REVIEW_PROMPT]: { variant: 'due' }, [DRIFT_PROMPT]: { krId: 'kr-b' },
    })).toBe(COLD_START_PROMPT);
    expect(pickSlotPrompt(ALL, { [COLD_START_PROMPT]: null, [REVIEW_PROMPT]: { variant: 'due' } })).toBe(REVIEW_PROMPT);
  });

  test('once it shows it is the only prompt that day, and nothing takes its place after an action', () => {
    const shown = recordShown(EMPTY_SLOT, '2026-06-03', COLD_START_PROMPT, 'kr-a');
    expect(pinnedPrompt(shown, '2026-06-03')).toEqual({ promptId: COLD_START_PROMPT, krId: 'kr-a' });
    expect(slotCandidates(shown, '2026-06-03', ALL)).toEqual([COLD_START_PROMPT]);
    expect(slotCandidates(recordDismissed(shown, '2026-06-03', COLD_START_PROMPT), '2026-06-03', ALL)).toEqual([]);
    expect(slotCandidates(recordRescued(shown, '2026-06-03', COLD_START_PROMPT), '2026-06-03', ALL)).toEqual([]);
    expect(slotCandidates(recordHandled(shown, '2026-06-03'), '2026-06-03', ALL)).toEqual([]);
    expect(slotCandidates(recordHandled(shown, '2026-06-03'), '2026-06-04', ALL)).toEqual(ALL);
  });

  test("the drift nudge's weekly backoff does not hold it back", () => {
    const s = backedOff(); // drift backed off until Jun 19
    expect(slotCandidates(s, '2026-06-13', ALL)).toEqual([COLD_START_PROMPT, REVIEW_PROMPT]);
    expect(slotCandidates(s, '2026-06-13', [COLD_START_PROMPT, DRIFT_PROMPT])).toEqual([COLD_START_PROMPT]);
  });

  test("its rescues and dismissals leave the drift nudge's streak and backoff alone (R10)", () => {
    const base = backedOff();
    const dismissed = recordDismissed(recordShown(base, '2026-06-13', COLD_START_PROMPT, 'kr-a'), '2026-06-13', COLD_START_PROMPT);
    expect(dismissed.dismissStreak).toBe(base.dismissStreak);
    expect(dismissed.weeklyUntil).toBe(base.weeklyUntil);

    const rescued = recordRescued(recordShown(base, '2026-06-13', COLD_START_PROMPT, 'kr-a'), '2026-06-13', COLD_START_PROMPT);
    expect(rescued.dismissStreak).toBe(base.dismissStreak);
    expect(rescued.weeklyUntil).toBe(base.weeklyUntil);
  });

  test("a cold-start day neither counts toward nor breaks the drift nudge's streak", () => {
    let s = EMPTY_SLOT;
    s = recordDismissed(recordShown(s, '2026-06-08', DRIFT_PROMPT, 'kr-a'), '2026-06-08', DRIFT_PROMPT);
    s = recordDismissed(recordShown(s, '2026-06-09', COLD_START_PROMPT, 'kr-b'), '2026-06-09', COLD_START_PROMPT);
    s = recordDismissed(recordShown(s, '2026-06-10', DRIFT_PROMPT, 'kr-a'), '2026-06-10', DRIFT_PROMPT);
    expect(s.dismissStreak).toBe(2);
    expect(s.weeklyUntil).toBeNull();
  });

  test('a record that names it round-trips through the store', () => {
    const shown = recordShown(EMPTY_SLOT, '2026-06-03', COLD_START_PROMPT, 'kr-a');
    expect(parseSlot(JSON.stringify(shown))).toEqual(shown);
  });
});
