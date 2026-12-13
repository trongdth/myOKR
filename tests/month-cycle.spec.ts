import { test, expect } from '@playwright/test';
import { pickMonthCycle, resolveTodayCycle, todayCycleMonth } from '../src/lib/month-cycle';

// RFC 0004: which cycle is "this month". A cycle is one calendar month, but two
// devices can each create the cycle for a month before they sync, so a month can
// hold twins; one rule picks among them everywhere (pickMonthCycle). Day plan's
// "this month" is the cycle that holds today's week, not the calendar month
// (todayCycleMonth), because a month's span closes on its last Sunday.

const cycle = (id: string, month: number, year: number, createdAt = '2026-01-01T00:00:00.000Z') => ({ id, month, year, createdAt });
const goal = (cycleId: string) => ({ cycleId });

test.describe('pickMonthCycle', () => {
  test('is null when no cycle has that month', () => {
    expect(pickMonthCycle([cycle('a', 4, 2026)], 5, 2026)).toBeNull();
    expect(pickMonthCycle([], 5, 2026)).toBeNull();
  });

  test('matches month and year', () => {
    const cycles = [cycle('may-2025', 4, 2025), cycle('may-2026', 4, 2026)];
    expect(pickMonthCycle(cycles, 4, 2026)?.id).toBe('may-2026');
  });

  test('January is month 0, not "no month"', () => {
    expect(pickMonthCycle([cycle('jan', 0, 2027)], 0, 2027)?.id).toBe('jan');
  });

  test('of twins, the one that has goals wins, even when it is newer', () => {
    const twins = [cycle('old-empty', 4, 2026, '2026-05-01T00:00:00.000Z'), cycle('new-goals', 4, 2026, '2026-05-09T00:00:00.000Z')];
    expect(pickMonthCycle(twins, 4, 2026, [goal('new-goals')])?.id).toBe('new-goals');
  });

  test('else the oldest', () => {
    const twins = [cycle('newer', 4, 2026, '2026-05-09T00:00:00.000Z'), cycle('older', 4, 2026, '2026-05-01T00:00:00.000Z')];
    expect(pickMonthCycle(twins, 4, 2026)?.id).toBe('older');
  });

  test('else the lowest id, whatever the list order', () => {
    const same = '2026-05-01T00:00:00.000Z';
    expect(pickMonthCycle([cycle('b', 4, 2026, same), cycle('a', 4, 2026, same)], 4, 2026)?.id).toBe('a');
    expect(pickMonthCycle([cycle('a', 4, 2026, same), cycle('b', 4, 2026, same)], 4, 2026)?.id).toBe('a');
  });

  test('a cycle with no createdAt loses to one that has it, and does not throw', () => {
    const noDate = { id: 'no-date', month: 4, year: 2026 };
    expect(pickMonthCycle([noDate, cycle('dated', 4, 2026)], 4, 2026)?.id).toBe('no-date');
  });

  test('goals of another cycle do not count', () => {
    const twins = [cycle('a', 4, 2026, '2026-05-09T00:00:00.000Z'), cycle('b', 4, 2026, '2026-05-01T00:00:00.000Z')];
    expect(pickMonthCycle(twins, 4, 2026, [goal('elsewhere')])?.id).toBe('b');
  });
});

test.describe('todayCycleMonth: the cycle that holds today\'s week', () => {
  // A week is Monday to Sunday and belongs to the month of its Sunday.
  test('a month-end Sunday still belongs to its own month', () => {
    // Dec 2026 closes on Sunday the 27th.
    expect(todayCycleMonth('2026-12-27')).toEqual({ month: 11, year: 2026 });
  });

  test('the Monday after it opens the next month, though the 1st is days away', () => {
    expect(todayCycleMonth('2026-12-28')).toEqual({ month: 0, year: 2027 });
    expect(todayCycleMonth('2026-12-31')).toEqual({ month: 0, year: 2027 });
  });

  test('the 1st itself, mid-week, is already in the new month', () => {
    expect(todayCycleMonth('2027-01-01')).toEqual({ month: 0, year: 2027 });
    expect(todayCycleMonth('2027-01-03')).toEqual({ month: 0, year: 2027 });
  });

  test('a month that ends on a Sunday has no spill-over', () => {
    // Jan 2027 closes on Sunday the 31st; Monday Feb 1st is its own week.
    expect(todayCycleMonth('2027-01-31')).toEqual({ month: 0, year: 2027 });
    expect(todayCycleMonth('2027-02-01')).toEqual({ month: 1, year: 2027 });
  });

  test('a mid-month day is that month', () => {
    expect(todayCycleMonth('2026-12-13')).toEqual({ month: 11, year: 2026 });
  });

  test('the last days of March 2027 already belong to April', () => {
    expect(todayCycleMonth('2027-03-28')).toEqual({ month: 2, year: 2027 });
    expect(todayCycleMonth('2027-03-29')).toEqual({ month: 3, year: 2027 });
  });
});

test.describe('resolveTodayCycle', () => {
  const cycles = [cycle('dec', 11, 2026), cycle('jan', 0, 2027)];

  test('is the cycle of the week, so Dec 29 shows January', () => {
    expect(resolveTodayCycle(cycles, [], '2026-12-29')?.id).toBe('jan');
    expect(resolveTodayCycle(cycles, [], '2026-12-27')?.id).toBe('dec');
  });

  test('is null when that month has no cycle, instead of falling back to an older one', () => {
    expect(resolveTodayCycle([cycle('dec', 11, 2026)], [], '2027-02-10')).toBeNull();
    expect(resolveTodayCycle([], [], '2027-02-10')).toBeNull();
  });

  test('twins of the month: the one with goals', () => {
    const twins = [cycle('a', 0, 2027, '2027-01-01T00:00:00.000Z'), cycle('b', 0, 2027, '2027-01-02T00:00:00.000Z')];
    expect(resolveTodayCycle(twins, [goal('b')], '2027-01-10')?.id).toBe('b');
  });
});
