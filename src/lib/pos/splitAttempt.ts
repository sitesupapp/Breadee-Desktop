// 1.0.44 (BUG-02) - one operation id per split payment ATTEMPT, kept until the server's answer is known.
//
// `pos_split_settle` replays a repeated client_op_id instead of charging again. Through 1.0.43 every press minted
// a new id, so a retry after a lost response relied only on the order version check. The id is now stored before
// the request leaves, under the exact attempt it belongs to: pressing Pay again for the SAME split of the SAME
// order version sends the SAME id, also after a restart. Anything different (other items, method, currency or a
// newer order version) is a different payment and gets its own id. A confirmed success forgets it.

export type SplitAttempt = {
  orderId: string;
  expectedVersion: number;
  method: string;
  currency: string;
  allocations: { order_item_id: string; quantity: number | string }[];
};

export type SplitAttemptScope = { tenantId: string | null; branchId: string | null };

type Stored = { fp: string; id: string };
type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;

const PREFIX = "breadee.pos.split_attempt.v1";

/** Same payment = same fingerprint: allocations are ordered and their quantities normalised. */
export function splitAttemptFingerprint(a: SplitAttempt): string {
  const lines = a.allocations
    .map((x) => ({ id: x.order_item_id, q: Number(x.quantity) || 0 }))
    .filter((x) => x.q > 0)
    .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : x.q - y.q))
    .map((x) => `${x.id}:${x.q}`)
    .join(",");
  return [a.orderId, a.expectedVersion, a.method, a.currency, lines].join("|");
}

function store(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

const memory = new Map<string, Stored>();
const keyOf = (scope: SplitAttemptScope, orderId: string) => `${PREFIX}|${scope.tenantId ?? ""}|${scope.branchId ?? ""}|${orderId}`;

function read(key: string, s: Storage | null): Stored | null {
  const held = memory.get(key);
  if (held) return held;
  try {
    const v = JSON.parse(s?.getItem(key) ?? "null") as Partial<Stored> | null;
    return v && typeof v.fp === "string" && typeof v.id === "string" ? { fp: v.fp, id: v.id } : null;
  } catch {
    return null;
  }
}

/** The id to send for this attempt: the stored one when it is a retry, else a new one, stored BEFORE sending. */
export function splitAttemptOpId(
  scope: SplitAttemptScope,
  attempt: SplitAttempt,
  deps: { storage?: Storage | null; newId?: () => string } = {},
): string {
  const s = deps.storage === undefined ? store() : deps.storage;
  const key = keyOf(scope, attempt.orderId);
  const fp = splitAttemptFingerprint(attempt);
  const held = read(key, s);
  if (held?.fp === fp) return held.id;
  const next = { fp, id: (deps.newId ?? (() => crypto.randomUUID()))() };
  memory.set(key, next);
  try {
    s?.setItem(key, JSON.stringify(next));
  } catch {
    /* a full or blocked store still has the in-memory id for this run */
  }
  return next.id;
}

/**
 * True while a split of this order was sent online and its answer is not confirmed. It may have been charged, and a
 * device offline cannot know: an offline leg for this order would be a second, independent payment, so none is taken.
 */
export function hasSplitAttempt(scope: SplitAttemptScope, orderId: string, deps: { storage?: Storage | null } = {}): boolean {
  const s = deps.storage === undefined ? store() : deps.storage;
  return read(keyOf(scope, orderId), s) !== null;
}

export const SPLIT_UNANSWERED_REASON =
  "A split payment for this bill was sent but no answer came back, so it may already be paid. Reconnect and check what is still open before taking another payment.";

/** The server confirmed this order's split: the next one is a new payment. */
export function clearSplitAttempt(scope: SplitAttemptScope, orderId: string, deps: { storage?: Storage | null } = {}): void {
  const s = deps.storage === undefined ? store() : deps.storage;
  const key = keyOf(scope, orderId);
  memory.delete(key);
  try {
    s?.removeItem(key);
  } catch {
    /* a stale id only ever matches the identical, already settled attempt */
  }
}

/** Test seam: forget the in-memory copy, as a restart does. */
export function forgetSplitAttemptMemory(): void {
  memory.clear();
}
