// 1.0.44 (FEATURE-01) - which occupied tables have asked for the bill (shown orange).
//
// A SERVICE MARKER, NOT A FINANCIAL STATE. It registers no payment, submits no round and closes nothing: it is a note
// about a table's CURRENT bill, saved per tenant + branch so it survives navigation and a restart, online or offline.
//
// This store only holds the notes and what the other terminals have not been told yet (`outbox`, the last wish per
// bill). `lib/pos/checkBillSync` tells them and brings theirs back; without it the notes still work here alone.
//
// A mark belongs to one bill, never to the table: every loaded floor is reconciled against it and it is dropped
// when the table is free, holds a different bill, has more on the bill than when the check was asked for, or when
// it cannot be shown to be the same bill. Losing an orange mark costs one tap; keeping a wrong one misleads.

import { create } from "zustand";
import type { TableSummary } from "@/types/tables";

export type CheckBillMark = {
  /** The bill the check was asked for. Null while the bill exists only on this device. */
  orderNumber: string | null;
  openedAt: string | null;
  /** Bill total when asked (or since reduced). More than this = something was added. */
  total: number | null;
  /** When it was asked for, while the bill has no number yet and so cannot be named to the other terminals. */
  askedAt?: number;
};

/** What this terminal still has to tell the others about one bill. */
export type CheckBillAsk = {
  orderNumber: string;
  openedAt: string;
  total: number | null;
  on: boolean;
  at: number;
  /** This terminal had unsent work on the bill then, so items the server dates later may be its own. */
  own: boolean;
};
export type CheckBillOutbox = Record<string, CheckBillAsk>;
/** A bill the server says is marked right now. */
export type SharedCheckBill = { table_id: string; order_number: string; opened_at: string | null; total: number | null };

export type CheckBillMarks = Record<string, CheckBillMark>;
export type CheckBillScope = { tenantId: string | null; branchId: string | null };
type Row = Pick<TableSummary, "id" | "orders" | "order_number" | "opened_at" | "total" | "mixed_currency">;

const PREFIX = "breadee.pos.check_bill.v1";
const outboxKey = (key: string) => `${key}|outbox`;
/** A wish nobody could be told about for a day is about a bill that is long gone. */
export const CHECK_BILL_ASK_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const keyOf = (s: CheckBillScope) => (s.tenantId && s.branchId ? `${PREFIX}|${s.tenantId}|${s.branchId}` : null);

const strOrNull = (v: unknown) => (typeof v === "string" ? v : null);

function load(key: string): CheckBillMarks {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? "{}") as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: CheckBillMarks = {};
    for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!v || typeof v !== "object") continue;
      const m = v as Record<string, unknown>;
      out[id] = {
        orderNumber: strOrNull(m.orderNumber),
        openedAt: strOrNull(m.openedAt),
        total: typeof m.total === "number" ? m.total : null,
        ...(typeof m.askedAt === "number" ? { askedAt: m.askedAt } : {}),
      };
    }
    return out;
  } catch {
    return {};
  }
}

function loadOutbox(key: string): CheckBillOutbox {
  try {
    const out: CheckBillOutbox = {};
    for (const a of Object.values(JSON.parse(localStorage.getItem(outboxKey(key)) ?? "{}") as Record<string, CheckBillAsk>)) {
      if (!a || !strOrNull(a.orderNumber) || !strOrNull(a.openedAt) || typeof a.on !== "boolean" || typeof a.at !== "number") continue;
      if (Date.now() - a.at > CHECK_BILL_ASK_MAX_AGE_MS) continue;
      out[a.orderNumber] = { orderNumber: a.orderNumber, openedAt: a.openedAt, total: typeof a.total === "number" ? a.total : null, on: a.on, at: a.at, own: a.own === true };
    }
    return out;
  } catch {
    return {};
  }
}

function save(key: string, value: CheckBillMarks | CheckBillOutbox): void {
  try {
    if (Object.keys(value).length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable: the mark still holds for this run */
  }
}

/** Can this table be marked at all? One open bill in one currency. */
export function canCheckBill(t: Pick<Row, "orders" | "mixed_currency"> | null): boolean {
  return t != null && t.orders > 0 && !t.mixed_currency;
}

function sameBill(mark: CheckBillMark, row: Row, watched: boolean): boolean {
  if (mark.orderNumber && row.order_number) return mark.orderNumber === row.order_number;
  // The bill lives on this device only: nobody else can have replaced it, and settling it here frees the table.
  if (!mark.orderNumber && !row.order_number) {
    return mark.openedAt === null || row.opened_at === null || mark.openedAt === row.opened_at;
  }
  // Numbered on one side only (it has just synced): the same bill only if this run saw it all along.
  return watched;
}

/**
 * The marks that still hold on a freshly loaded floor. `watched` = tables whose mark this run has already checked
 * or created. Returns the SAME object when nothing changed.
 */
export function reconcileCheckBill(marks: CheckBillMarks, rows: Row[], watched: ReadonlySet<string>): CheckBillMarks {
  if (Object.keys(marks).length === 0) return marks;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const next: CheckBillMarks = {};
  let changed = false;
  for (const [id, mark] of Object.entries(marks)) {
    let row = byId.get(id);
    let at = id;
    // The bill moved to another table, here or on another terminal: its number says where it is now.
    if (mark.orderNumber && row?.order_number !== mark.orderNumber) {
      const now = rows.find((r) => r.orders > 0 && r.order_number === mark.orderNumber);
      if (now) {
        row = now;
        at = now.id;
      }
    }
    if (!row || !canCheckBill(row) || !sameBill(mark, row, watched.has(id))) {
      changed = true;
      continue;
    }
    if (mark.total !== null && row.total !== null && row.total > mark.total + 0.004) {
      changed = true; // something was added to the bill since the check was asked for
      continue;
    }
    const merged: CheckBillMark = {
      orderNumber: row.order_number ?? mark.orderNumber,
      openedAt: row.opened_at ?? mark.openedAt,
      total: row.total ?? mark.total,
      ...(mark.askedAt !== undefined && !row.order_number ? { askedAt: mark.askedAt } : {}),
    };
    const same = at === id && merged.orderNumber === mark.orderNumber && merged.openedAt === mark.openedAt && merged.total === mark.total;
    if (!same) changed = true;
    next[at] = same ? mark : merged;
  }
  return changed ? next : marks;
}

/**
 * The marks after hearing which bills are marked everywhere. A bill in the outbox keeps this terminal's own, newer
 * wish. A bill the server no longer names was settled, added to or un-marked by somebody (`gone`). `elsewhere` = the
 * floor on screen has a marked bill on another table, or not at all. Either way it is worth reading again.
 */
export function foldSharedCheckBills(
  marks: CheckBillMarks, outbox: CheckBillOutbox, shared: SharedCheckBill[], rows: Row[],
): { marks: CheckBillMarks; gone: boolean; elsewhere: boolean } {
  const named = new Set(shared.map((s) => s.order_number));
  const next: CheckBillMarks = {};
  let changed = false;
  let gone = false;
  let elsewhere = false;
  for (const [id, mark] of Object.entries(marks)) {
    if (mark.orderNumber && !outbox[mark.orderNumber] && !named.has(mark.orderNumber)) {
      changed = true;
      gone = true;
    } else next[id] = mark;
  }
  for (const s of shared) {
    if (outbox[s.order_number]) continue;
    const row = rows.find((r) => r.orders > 0 && r.order_number === s.order_number);
    if (!row || row.id !== s.table_id) elsewhere = true;
    if (!row || !canCheckBill(row)) continue;
    // More on the bill here than when it was asked for: this terminal's own unsent round. It is red here already.
    if (s.total !== null && row.total !== null && row.total > s.total + 0.004) continue;
    if (next[row.id]?.orderNumber === s.order_number) continue;
    next[row.id] = { orderNumber: s.order_number, openedAt: s.opened_at, total: s.total };
    changed = true;
  }
  return { marks: changed ? next : marks, gone, elsewhere };
}

/** The floor with its check-bill flags. A table with an unsent round is never orange: something is being added. */
export function withCheckBill(tables: TableSummary[], marks: CheckBillMarks, pendingTableId: string | null): TableSummary[] {
  if (Object.keys(marks).length === 0) return tables;
  return tables.map((t) => (marks[t.id] && t.id !== pendingTableId && canCheckBill(t) ? { ...t, check_bill: true } : t));
}

type CheckBillState = {
  key: string | null;
  marks: CheckBillMarks;
  outbox: CheckBillOutbox;
  /** Load the marks of this tenant + branch (no-op when already loaded). */
  use: (scope: CheckBillScope) => void;
  /** `own` = this terminal has unsent work on the bill. */
  mark: (table: Row, own?: boolean) => void;
  clear: (tableId: string) => void;
  /** An offline move: the bill, still known only to this device there, is now on another table. */
  move: (fromTableId: string, toTableId: string) => void;
  reconcile: (rows: Row[]) => void;
  /** Take in what the server says; tells how the floor on screen is behind it. */
  fold: (shared: SharedCheckBill[], rows: Row[]) => { gone: boolean; elsewhere: boolean };
  /** The others know (or it no longer matters), unless the wish changed meanwhile. */
  told: (ask: CheckBillAsk) => void;
  /** An ask waits for this terminal's own unsent work. */
  waits: (ask: CheckBillAsk) => void;
};

/** Marks this run has checked against a loaded floor (or created). Never persisted: a restart starts unsure. */
const watched = new Set<string>();

export const useCheckBill = create<CheckBillState>((set, get) => {
  const put = (marks: CheckBillMarks) => {
    const { key, marks: before } = get();
    if (marks === before) return;
    if (key) save(key, marks);
    set({ marks });
  };
  const putOutbox = (outbox: CheckBillOutbox) => {
    const { key } = get();
    if (key) save(outboxKey(key), outbox);
    set({ outbox });
  };
  const tell = (m: CheckBillMark, on: boolean, at: number, own: boolean) => {
    if (!m.orderNumber || !m.openedAt) return;
    putOutbox({ ...get().outbox, [m.orderNumber]: { orderNumber: m.orderNumber, openedAt: m.openedAt, total: m.total, on, at, own } });
  };
  const without = (id: string) => {
    const { [id]: _gone, ...rest } = get().marks;
    return rest;
  };
  return {
    key: null,
    marks: {},
    outbox: {},
    use: (scope) => {
      const key = keyOf(scope);
      if (key === get().key) return;
      watched.clear();
      set({ key, marks: key ? load(key) : {}, outbox: key ? loadOutbox(key) : {} });
    },
    mark: (t, own = false) => {
      if (!get().key || !canCheckBill(t)) return;
      watched.add(t.id);
      const at = Date.now();
      const mark: CheckBillMark = { orderNumber: t.order_number, openedAt: t.opened_at, total: t.total, ...(t.order_number ? {} : { askedAt: at }) };
      put({ ...get().marks, [t.id]: mark });
      tell(mark, true, at, own);
    },
    clear: (id) => {
      watched.delete(id);
      const mark = get().marks[id];
      if (!mark) return;
      put(without(id));
      tell(mark, false, Date.now(), false);
    },
    move: (from, to) => {
      const mark = get().marks[from];
      if (!mark) return;
      watched.delete(from);
      watched.add(to);
      // The destination row carries no number until the move syncs, so the bill is unnumbered there for now.
      put({ ...without(from), [to]: { orderNumber: null, openedAt: null, total: mark.total, ...(mark.askedAt !== undefined ? { askedAt: mark.askedAt } : {}) } });
    },
    reconcile: (rows) => {
      const before = get().marks;
      const next = reconcileCheckBill(before, rows, watched);
      watched.clear();
      for (const id of Object.keys(next)) watched.add(id);
      put(next);
      // A bill that was only on this device has its number now: the others can be told.
      for (const [id, m] of Object.entries(next)) {
        const askedAt = before[id]?.askedAt;
        if (askedAt !== undefined && m.askedAt === undefined) tell(m, true, askedAt, true);
      }
    },
    fold: (shared, rows) => {
      const { marks, gone, elsewhere } = foldSharedCheckBills(get().marks, get().outbox, shared, rows);
      for (const id of Object.keys(marks)) if (!get().marks[id]) watched.add(id);
      put(marks);
      return { gone, elsewhere };
    },
    told: (ask) => {
      if (get().outbox[ask.orderNumber] !== ask) return;
      const { [ask.orderNumber]: _told, ...rest } = get().outbox;
      putOutbox(rest);
    },
    waits: (ask) => {
      if (ask.own || get().outbox[ask.orderNumber] !== ask) return;
      putOutbox({ ...get().outbox, [ask.orderNumber]: { ...ask, own: true } });
    },
  };
});
