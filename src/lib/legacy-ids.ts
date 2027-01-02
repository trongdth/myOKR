/**
 * The ids the mobile app gives records it finds without a usable one. The
 * derivation is `mobile/rust/src/legacy_ids.rs`, and both are pinned to
 * `mobile/rust/tests/fixtures/legacy_id_vectors.json`. The desktop shows such a
 * record under the same id, and stores it the first time it writes to tasks.
 */
import { hashHex64 } from './hash';

type Loose = Record<string, unknown>;

const isRecord = (x: unknown): x is Loose => !!x && typeof x === 'object' && !Array.isArray(x);

const PREFIX = 'legacy-';

/** The placeholders `normalizers.ts` puts on records with no id. */
const PLACEHOLDER = /^missing-(?:cycle|objective|kr|task|habit|review|todo|comment)-[0-9]+$/;

/** Whether `id` can identify a record as it stands. */
const isUsableId = (id: unknown): id is string =>
  typeof id === 'string' && id.trim() !== '' && !PLACEHOLDER.test(id.trim());

/** Whether `id` is made from what a record held, as the ids given here are. */
export const isDerivedId = (id: string): boolean => id.startsWith(PREFIX);

/**
 * The text an id is derived from: JSON with no `id` and no null member at any
 * depth, keys in UTF-16 order. (`contentKey` in `foreign-merge.ts` compares
 * whole records instead.)
 */
function contentOf(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(contentOf).join(',')}]`;
  if (isRecord(value)) {
    const members = Object.keys(value)
      .filter((key) => key !== 'id' && value[key] !== null && value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${contentOf(value[key])}`);
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * The id each record of one list goes by: its own, or the one mobile gives it.
 * `undefined` for an entry that is not a record.
 */
export function idsInList(list: readonly unknown[]): Array<string | undefined> {
  const taken = new Set<string>();
  // Every id that stays is taken before any is derived.
  const keeps = list.map((x) => {
    if (!isRecord(x) || !isUsableId(x.id) || taken.has(x.id)) return false;
    taken.add(x.id);
    return true;
  });
  return list.map((x, i) => {
    if (!isRecord(x)) return undefined;
    if (keeps[i]) return x.id as string;
    const base = `${PREFIX}${hashHex64(contentOf(x))}`;
    let id = base;
    for (let n = 1; taken.has(id); n++) id = `${base}-${n}`;
    taken.add(id);
    return id;
  });
}

/** Puts on `at(i)` the id that record `i` of `list` goes by, where `list` lacks it. */
function underIds(list: readonly unknown[], at: (i: number) => Loose): Array<string | undefined> {
  const ids = idsInList(list);
  ids.forEach((id, i) => {
    const record = list[i];
    if (isRecord(record) && record.id !== id) at(i).id = id;
  });
  return ids;
}

/** `underIds` for every task, and for the subtasks and comments of each. */
function tasksUnderIds(tasks: readonly unknown[], at: (i: number) => Loose): Array<string | undefined> {
  const ids = underIds(tasks, at);
  tasks.forEach((task, i) => {
    if (!isRecord(task)) return;
    for (const key of ['todos', 'comments']) {
      const part = task[key];
      if (Array.isArray(part)) underIds(part, (j) => (at(i)[key] as Loose[])[j]);
    }
  });
  return ids;
}

/** A doc's strings may be objects, as mobile writes them: JSON makes them strings. */
const plainCopy = (list: readonly unknown[]): unknown[] => JSON.parse(JSON.stringify(list));

/**
 * A plain copy of a task list with every task, subtask and comment under the id
 * it goes by. Whatever shows tasks, or matches them with history by id, reads
 * the list through this.
 */
export function withShownIds(tasks: readonly unknown[]): unknown[] {
  const plain = plainCopy(tasks);
  tasksUnderIds(plain, (i) => plain[i] as Loose);
  return plain;
}

/**
 * Stores on the draft's tasks, subtasks and comments the ids they are shown
 * under, and returns the task ids by position. Every write to tasks starts here:
 * a derived id is made from what a record holds, so changing the record would
 * change its id, and removing one of two alike would change the other's.
 * `before` is the list as it was before the change: plain data, which reads far
 * faster than a draft.
 */
export function storeShownIds(draft: unknown, before: unknown): Array<string | undefined> {
  if (!Array.isArray(before)) return [];
  return tasksUnderIds(plainCopy(before), (i) => (draft as Loose[])[i]);
}
