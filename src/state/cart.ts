// Cart state for one logical order.
//
// The `clientOpId` lives here, and its lifecycle IS the duplicate-order
// protection working together with m224:
//
//   * minted once when a cart becomes non-empty,
//   * reused for every retry of that same submission,
//   * cleared ONLY when the order is definitively settled (paid) or the cashier
//     explicitly starts a new order.
//
// `savedOrder` is the other half: once `pos_submit_order` has returned an order,
// a failed payment must retry PAYMENT for that order - never create a second one.

import { create } from "zustand";
import type { CartLine, SelectedModifier, SubmitOrderResult } from "@/types/pos";
import { lineTotals } from "@/lib/pos/modifiers";
import { newClientOpId } from "@/lib/pos/orders";
import { sameRemovals } from "@/lib/pos/itemOptions";

export type RemovedLine = { line: CartLine; index: number };

/**
 * Which context the buffer currently belongs to.
 *
 * Level 2B reuses this ONE cart as the dine-in round buffer - there is
 * deliberately no second cart store. That makes ownership load-bearing: without
 * it, half-built takeaway lines would appear inside a table's round (and vice
 * versa), and the cashier would send someone else's food to a table. Recording
 * the owner makes that state unrepresentable rather than merely unlikely.
 *
 * LEVEL 3B: delivery ownership carries the CUSTOMER, not just the kind.
 *
 * A delivery cart is only meaningful for the person it was built for. If the
 * owner were `{ kind: "delivery" }` alone, then building a basket for customer A,
 * switching to customer B and pressing Send would submit A's food against B's
 * name and B's address - the customer-facing equivalent of sending one table's
 * order to another. The customer id is therefore part of the identity, and
 * `claim` refuses on any mismatch.
 *
 * The ADDRESS is deliberately NOT part of ownership: a caller may legitimately
 * change their mind about where the same basket should go, and forcing them to
 * rebuild it would be hostile. The address is re-validated against the customer
 * at submit time instead (see `lib/pos/deliveryOrder.ts`).
 */
export type CartOwner =
  | { kind: "takeaway" }
  | { kind: "table"; tableId: string }
  | { kind: "delivery"; customerId: string };

/**
 * Do two owners denote the same work?
 *
 * Written as an exhaustive switch on purpose. The previous form ended in
 *
 *   a.kind === "takeaway" || b.kind === "takeaway" || a.tableId === b.tableId
 *
 * which was correct for the two kinds that existed, but silently wrong the
 * moment a third arrived: for two DELIVERY owners neither disjunct matches and
 * the comparison fell through to `a.tableId === b.tableId`, i.e.
 * `undefined === undefined`, i.e. **true for every pair of customers**. That is
 * precisely the wrong-customer submission this level has to make impossible, so
 * the shape that allowed it is gone rather than patched.
 */
export function sameOwner(a: CartOwner | null, b: CartOwner | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "takeaway":
      return true;
    case "table":
      return a.tableId === (b as { kind: "table"; tableId: string }).tableId;
    case "delivery":
      return a.customerId === (b as { kind: "delivery"; customerId: string }).customerId;
  }
}

type CartState = {
  lines: CartLine[];
  selectedKey: string | null;
  clientOpId: string | null;
  /** The order created for this cart, if a submit already succeeded. */
  savedOrder: SubmitOrderResult | null;
  /** Last removed line, for a single-level undo. */
  lastRemoved: RemovedLine | null;
  /** Null while the buffer is empty and unclaimed. */
  owner: CartOwner | null;
  /**
   * rc.10 — the buffer's lines are DURABLY saved elsewhere (an offline Send wrote them to the local
   * order store, resumable from the offline queue). Like `savedOrder`, such a buffer is not exclusive
   * work any more: another context may reclaim it (the lock lifetime ends at durable capture, never at
   * network success). Cleared by any edit of the lines.
   */
  durable: boolean;
  /**
   * 1.0.44 - what was sent under `clientOpId` while no answer has come back. Breadee answers a repeated operation
   * id with its FIRST result, so a retry has to be that same round: anything added since waits as the next one.
   * Ends with the round: it never outlives an emptied buffer that somebody claims.
   */
  attempt: { opId: string; lines: CartLine[] } | null;

  addLine: (input: { menuItemId: string; name: string; basePrice: number; quantity?: number; modifiers?: SelectedModifier[]; note?: string | null; removedIngredients?: string[] }) => string;
  setQuantity: (key: string, quantity: number) => void;
  adjustQuantity: (key: string, delta: number) => void;
  setNote: (key: string, note: string | null) => void;
  removeLine: (key: string) => void;
  undoRemove: () => void;
  select: (key: string | null) => void;
  moveSelection: (delta: number) => void;
  /**
   * Claim the buffer for a context. Succeeds when the buffer is empty or already
   * belongs to that context; returns false when someone else's work is in it, so
   * the caller can refuse rather than silently mixing two orders together.
   */
  claim: (owner: CartOwner) => boolean;
  /** Ensure an operation id exists for the current cart; returns it. */
  ensureOpId: () => string;
  setSavedOrder: (order: SubmitOrderResult | null) => void;
  /** The lines to send now under `opId`: the round that is still unanswered, exactly as first sent, or everything buffered. */
  beginRound: (opId: string) => CartLine[];
  /** True when a line of the unanswered round was reduced, removed or changed since: a retry will not carry that. */
  roundChanged: () => boolean;
  /** Breadee refused the round outright, so nothing was kept under its id and it may change freely. */
  roundRefused: () => void;
  /** `onBill` is on the bill. What is buffered beyond it stays as a new round; its line count is returned. */
  completeRound: (onBill: CartLine[]) => number;
  /** rc.10 — the current lines were durably captured (offline Send). */
  markDurable: () => void;
  /** rc.10 — release the buffer ONLY if it belongs to `owner` (a settled/closed context's leftovers). */
  releaseIfOwner: (owner: CartOwner) => boolean;
  /**
   * 1.0.44 - the bill of one of `fromTableIds` now lives on `toTableId` (move or merge): an unsent round
   * buffered for it follows, lines and operation id untouched. False when no such round is held.
   */
  rehomeTable: (fromTableIds: string[], toTableId: string) => boolean;
  /** Cart edited after a submit: the saved order no longer matches, start fresh. */
  invalidateSavedOrder: () => void;
  /** Definitive completion (paid) or an explicit new order. */
  reset: () => void;

  /**
   * Lift the whole buffer out, verbatim.
   *
   * Exists for the takeaway order slots (`state/takeawayOrders.ts`), which park
   * one order while the cashier serves another. It copies EVERY field the
   * duplicate-order protection depends on - `clientOpId` and `savedOrder`
   * included - because a parked order that came back without its op id would be
   * submitted a second time as a new order, which is the exact failure m224 and
   * this store exist to prevent.
   */
  snapshot: () => CartSnapshot;
  /**
   * Put a previously lifted buffer back, replacing whatever is here.
   *
   * The caller is responsible for having snapshotted what it is overwriting;
   * this is deliberately a plain assignment rather than a merge, because a merge
   * of two orders is precisely the mixing that `claim` exists to make
   * impossible.
   */
  restore: (snapshot: CartSnapshot) => void;
};

/**
 * A parked order.
 *
 * `lastRemoved` is deliberately NOT part of it: undo is a gesture about what the
 * cashier just did on screen, and offering "undo" for a line removed from a
 * different order ten minutes ago would restore it into whichever order happens
 * to be open now.
 */
export type CartSnapshot = {
  lines: CartLine[];
  selectedKey: string | null;
  clientOpId: string | null;
  savedOrder: SubmitOrderResult | null;
  owner: CartOwner | null;
};

export const EMPTY_CART_SNAPSHOT: CartSnapshot = {
  lines: [],
  selectedKey: null,
  clientOpId: null,
  savedOrder: null,
  owner: null,
};

let keySeq = 0;
const nextKey = () => `line-${++keySeq}`;

/**
 * Two lines merge only when the item, its price snapshot AND its modifier selection are identical.
 *
 * 1.0.44 - price and modifier amounts count too: the extra of a sent line keeps the price it was sent at, so it
 * must not fold into a line added at today's menu price (or the other way round).
 */
function sameConfiguration(a: CartLine, menuItemId: string, basePrice: number, modifiers: SelectedModifier[], note: string | null, removed: string[]): boolean {
  if (a.menu_item_id !== menuItemId || a.base_price !== basePrice) return false;
  if ((a.kitchen_note ?? "") !== (note ?? "")) return false;
  if (!sameRemovals(a.removed_ingredients, removed)) return false;
  if (a.modifiers.length !== modifiers.length) return false;
  const key = (m: SelectedModifier) => `${m.option_id ?? m.name}x${m.quantity ?? 1}@${m.price_delta}`;
  const mine = a.modifiers.map(key).sort();
  const theirs = modifiers.map(key).sort();
  return mine.every((id, i) => id === theirs[i]);
}

/** What `now` holds beyond `sent`. */
function beyond(sent: CartLine[], now: CartLine[]): CartLine[] {
  return now.flatMap((l) => {
    const more = l.quantity - (sent.find((s) => s.key === l.key)?.quantity ?? 0);
    return more > 0 ? [{ ...l, quantity: more }] : [];
  });
}

/** True when nothing already sent was reduced, removed or changed: `now` only adds to it. */
function onlyAdds(sent: CartLine[], now: CartLine[]): boolean {
  const same = (a: CartLine, b: CartLine) =>
    (a.kitchen_note ?? "") === (b.kitchen_note ?? "") && JSON.stringify(a.modifiers) === JSON.stringify(b.modifiers) && sameRemovals(a.removed_ingredients, b.removed_ingredients);
  return sent.every((s) => {
    const n = now.find((l) => l.key === s.key);
    return n !== undefined && n.quantity >= s.quantity && same(s, n);
  });
}

export const useCart = create<CartState>((set, get) => ({
  lines: [],
  selectedKey: null,
  clientOpId: null,
  savedOrder: null,
  lastRemoved: null,
  owner: null,
  durable: false,
  attempt: null,

  claim: (owner) => {
    const state = get();
    if (state.lines.length === 0) {
      // 1.0.44 - an emptied buffer may still hold the operation id of a round nobody answered. Whoever starts here
      // starts a NEW round: under the old id Breadee would answer with the old one and these items would never reach
      // a bill. With the id goes the undo, which would bring that round's line back.
      // The same goes for the id a takeaway or delivery order left behind.
      const leftover = state.attempt !== null || (state.owner !== null && !sameOwner(state.owner, owner));
      set(leftover ? { owner, clientOpId: null, attempt: null, lastRemoved: null } : { owner });
      return true;
    }
    if (sameOwner(state.owner, owner)) return true;
    // rc.10 — a buffer whose lines are durably saved (submitted, or captured by an offline Send) holds
    // no unsaved work: reclaiming it loses nothing (the order is in the shift / offline queue), so the
    // lock ends here instead of showing "The cart is in use" over an apparently empty panel.
    if (state.savedOrder || state.durable) {
      set({ lines: [], selectedKey: null, clientOpId: null, savedOrder: null, lastRemoved: null, durable: false, attempt: null, owner });
      return true;
    }
    return false;
  },

  addLine: ({ menuItemId, name, basePrice, quantity = 1, modifiers = [], note = null, removedIngredients = [] }) => {
    const state = get();
    const existing = state.lines.find((l) => sameConfiguration(l, menuItemId, basePrice, modifiers, note, removedIngredients));
    if (existing) {
      set({
        lines: state.lines.map((l) => (l.key === existing.key ? { ...l, quantity: l.quantity + quantity } : l)),
        selectedKey: existing.key,
        savedOrder: null,
        durable: false,
      });
      return existing.key;
    }
    const key = nextKey();
    const line: CartLine = {
      key,
      menu_item_id: menuItemId,
      name,
      base_price: basePrice,
      quantity,
      kitchen_note: note,
      modifiers,
      // Absent rather than an empty array when nothing was removed, so a line
      // built the old way is shaped exactly as it was.
      ...(removedIngredients.length > 0 ? { removed_ingredients: removedIngredients } : {}),
    };
    set({
      lines: [...state.lines, line],
      selectedKey: key,
      savedOrder: null,
      durable: false,
      clientOpId: state.clientOpId ?? newClientOpId(),
    });
    return key;
  },

  setQuantity: (key, quantity) =>
    set((s) => {
      if (quantity <= 0) return s; // removal is an explicit, undoable action
      return { lines: s.lines.map((l) => (l.key === key ? { ...l, quantity } : l)), savedOrder: null, durable: false };
    }),

  adjustQuantity: (key, delta) =>
    set((s) => ({
      lines: s.lines.map((l) => (l.key === key ? { ...l, quantity: Math.max(1, l.quantity + delta) } : l)),
      savedOrder: null,
      durable: false,
    })),

  setNote: (key, note) =>
    set((s) => ({
      lines: s.lines.map((l) => (l.key === key ? { ...l, kitchen_note: note } : l)),
      savedOrder: null,
      durable: false,
    })),

  removeLine: (key) =>
    set((s) => {
      const index = s.lines.findIndex((l) => l.key === key);
      if (index < 0) return s;
      const line = s.lines[index];
      const lines = s.lines.filter((l) => l.key !== key);
      const selectedKey = s.selectedKey === key ? (lines[Math.min(index, lines.length - 1)]?.key ?? null) : s.selectedKey;
      return { lines, selectedKey, lastRemoved: { line, index }, savedOrder: null, durable: false };
    }),

  undoRemove: () =>
    set((s) => {
      if (!s.lastRemoved) return s;
      const lines = [...s.lines];
      lines.splice(Math.min(s.lastRemoved.index, lines.length), 0, s.lastRemoved.line);
      return { lines, selectedKey: s.lastRemoved.line.key, lastRemoved: null, savedOrder: null, durable: false };
    }),

  select: (key) => set({ selectedKey: key }),

  moveSelection: (delta) =>
    set((s) => {
      if (s.lines.length === 0) return s;
      const current = s.lines.findIndex((l) => l.key === s.selectedKey);
      const next = current < 0 ? 0 : Math.min(s.lines.length - 1, Math.max(0, current + delta));
      return { selectedKey: s.lines[next].key };
    }),

  ensureOpId: () => {
    const existing = get().clientOpId;
    if (existing) return existing;
    const id = newClientOpId();
    set({ clientOpId: id });
    return id;
  },

  setSavedOrder: (order) => set({ savedOrder: order }),

  invalidateSavedOrder: () => set({ savedOrder: null }),

  markDurable: () => set((s) => (s.lines.length > 0 ? { durable: true } : s)),

  releaseIfOwner: (owner) => {
    const s = get();
    if (s.lines.length === 0 || !sameOwner(s.owner, owner)) return false;
    set({ lines: [], selectedKey: null, clientOpId: null, savedOrder: null, lastRemoved: null, owner: null, durable: false, attempt: null });
    return true;
  },

  rehomeTable: (fromTableIds, toTableId) => {
    const s = get();
    if (s.lines.length === 0 || s.owner?.kind !== "table" || !fromTableIds.includes(s.owner.tableId)) return false;
    set({ owner: { kind: "table", tableId: toTableId } });
    return true;
  },

  beginRound: (opId) => {
    const { attempt, lines } = get();
    if (attempt?.opId === opId) return attempt.lines;
    // Each line gets its id in this round now, so the same ids go out on every retry and, if the round is then
    // captured offline, become its offline line ids too (`CartLine.round_line_id`).
    const sent = lines.map((l) => ({ ...l, round_line_id: newClientOpId() }));
    set({ attempt: { opId, lines: sent } });
    return sent;
  },

  roundChanged: () => {
    const { attempt, lines } = get();
    return attempt !== null && !onlyAdds(attempt.lines, lines);
  },

  roundRefused: () => set({ attempt: null }),

  completeRound: (onBill) => {
    const s = get();
    const rest = beyond(onBill, s.lines);
    if (rest.length === 0) s.reset();
    else set({ lines: rest, selectedKey: rest[0].key, clientOpId: newClientOpId(), savedOrder: null, lastRemoved: null, durable: false, attempt: null });
    return rest.length;
  },

  reset: () =>
    set({ lines: [], selectedKey: null, clientOpId: null, savedOrder: null, lastRemoved: null, owner: null, durable: false, attempt: null }),

  snapshot: () => {
    const s = get();
    return {
      lines: s.lines,
      selectedKey: s.selectedKey,
      clientOpId: s.clientOpId,
      savedOrder: s.savedOrder,
      owner: s.owner,
    };
  },

  restore: (snapshot) =>
    set({
      lines: snapshot.lines,
      selectedKey: snapshot.selectedKey,
      clientOpId: snapshot.clientOpId,
      savedOrder: snapshot.savedOrder,
      owner: snapshot.owner,
      // Cleared rather than carried: see `CartSnapshot`.
      lastRemoved: null,
      durable: false,
      attempt: null,
    }),
}));

/** Subtotal as the server computes it. Exported for components and tests. */
export function selectSubtotal(lines: CartLine[]): number {
  return lines.reduce((sum, l) => sum + lineTotals(l.base_price, l.modifiers, l.quantity).lineTotal, 0);
}

export function selectItemCount(lines: CartLine[]): number {
  return lines.reduce((sum, l) => sum + l.quantity, 0);
}
