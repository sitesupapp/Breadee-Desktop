// 1.0.44 - a table whose round was sent ONLINE from this till and never answered.
//
// Breadee may already hold that round: it may have opened the table's bill, added to it and reached the kitchen
// screen. A device that is offline cannot know. Until it does, nothing for that table is captured offline: no
// round, no payment, no split leg, no open, move or merge. Captured on top of a bill this device cannot see, each
// of those could duplicate kitchen demand or take money against the wrong total.
//
// The mark is stored before the round leaves, so it survives a restart, a sign-out and a discarded round (the cart
// itself is memory only). It ends when Breadee answers the round (accepted or refused outright), or once a table
// map read that STARTED after the mark has succeeded while this till no longer holds the round for that table:
// online, the cashier then works on Breadee's own bill again.

export type UnansweredScope = { tenantId: string | null; branchId: string | null };

type Mark = { opId: string; at: number };
type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

const PREFIX = "breadee.pos.unanswered_round.v1";
const memory = new Map<string, Mark | null>();

function store(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

const scopeKey = (scope: UnansweredScope) => `${PREFIX}|${scope.tenantId ?? ""}|${scope.branchId ?? ""}|`;
const keyOf = (scope: UnansweredScope, tableId: string) => `${scopeKey(scope)}${tableId}`;

function read(key: string, s: Storage | null): Mark | null {
  if (memory.has(key)) return memory.get(key) ?? null;
  try {
    const v = JSON.parse(s?.getItem(key) ?? "null") as Partial<Mark> | null;
    return v && typeof v.opId === "string" && typeof v.at === "number" ? { opId: v.opId, at: v.at } : null;
  } catch {
    return null;
  }
}

/** Stored BEFORE the round is sent. */
export function markUnansweredRound(
  scope: UnansweredScope,
  tableId: string,
  opId: string,
  deps: { storage?: Storage | null; now?: () => number } = {},
): void {
  const s = deps.storage === undefined ? store() : deps.storage;
  const key = keyOf(scope, tableId);
  const mark = { opId, at: (deps.now ?? Date.now)() };
  memory.set(key, mark);
  try {
    s?.setItem(key, JSON.stringify(mark));
  } catch {
    /* a full or blocked store still holds the mark for this run */
  }
}

/** The mark for this table, if a round sent from this till is still unanswered. */
export function unansweredRoundFor(scope: UnansweredScope, tableId: string, deps: { storage?: Storage | null } = {}): Mark | null {
  const s = deps.storage === undefined ? store() : deps.storage;
  return read(keyOf(scope, tableId), s);
}

/** Breadee answered (accepted or refused outright). With `opId`, only that round's mark goes. */
export function clearUnansweredRound(scope: UnansweredScope, tableId: string, opId?: string, deps: { storage?: Storage | null } = {}): void {
  const s = deps.storage === undefined ? store() : deps.storage;
  const key = keyOf(scope, tableId);
  if (opId !== undefined && read(key, s)?.opId !== opId) return;
  memory.set(key, null);
  try {
    s?.removeItem(key);
  } catch {
    /* forgotten for this run */
  }
}

/**
 * A table map read that started at `readStartedAt` succeeded online: every mark set before it ends, except for
 * the table whose round this till still holds (that one ends only with Breadee's answer).
 */
export function clearSeenUnansweredRounds(
  scope: UnansweredScope,
  readStartedAt: number,
  heldTableId: string | null,
  deps: { storage?: Storage | null } = {},
): void {
  const s = deps.storage === undefined ? store() : deps.storage;
  const prefix = scopeKey(scope);
  const keys = new Set<string>([...memory.keys()].filter((k) => k.startsWith(prefix)));
  try {
    for (let i = 0; s && i < s.length; i++) {
      const k = s.key(i);
      if (k && k.startsWith(prefix)) keys.add(k);
    }
  } catch {
    /* memory only */
  }
  for (const k of keys) {
    const tableId = k.slice(prefix.length);
    const mark = read(k, s);
    if (mark && mark.at < readStartedAt && tableId !== heldTableId) clearUnansweredRound(scope, tableId, undefined, deps);
  }
}

export const UNANSWERED_ROUND_OFFLINE_REASON =
  "A round sent from this till for this table got no answer, so Breadee may already have it. Offline, nothing more can be done on this table until the connection is back and its bill has been checked.";

/** Test seam: forget the in-memory copy, as a restart does. */
export function forgetUnansweredRoundMemory(): void {
  memory.clear();
}
