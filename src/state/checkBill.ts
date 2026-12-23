// 1.0.44 (FEATURE-01) - which occupied tables have asked for the bill (shown orange).
//
// A SERVICE MARKER, NOT A FINANCIAL STATE. It registers no payment, submits no round, closes nothing and sends
// nothing to a server: it is a note this terminal keeps about a table's CURRENT bill, saved per tenant + branch so
// it survives navigation and a restart, online or offline. `pos_table_map` has no field for it, so it is not
// shared with other terminals.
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
};

export type CheckBillMarks = Record<string, CheckBillMark>;
export type CheckBillScope = { tenantId: string | null; branchId: string | null };
type Row = Pick<TableSummary, "id" | "orders" | "order_number" | "opened_at" | "total" | "mixed_currency">;

const PREFIX = "breadee.pos.check_bill.v1";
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
      };
    }
    return out;
  } catch {
    return {};
  }
}

function save(key: string, marks: CheckBillMarks): void {
  try {
    if (Object.keys(marks).length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(marks));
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
    };
    const same = at === id && merged.orderNumber === mark.orderNumber && merged.openedAt === mark.openedAt && merged.total === mark.total;
    if (!same) changed = true;
    next[at] = same ? mark : merged;
  }
  return changed ? next : marks;
}

/** The floor with its check-bill flags. A table with an unsent round is never orange: something is being added. */
export function withCheckBill(tables: TableSummary[], marks: CheckBillMarks, pendingTableId: string | null): TableSummary[] {
  if (Object.keys(marks).length === 0) return tables;
  return tables.map((t) => (marks[t.id] && t.id !== pendingTableId && canCheckBill(t) ? { ...t, check_bill: true } : t));
}

type CheckBillState = {
  key: string | null;
  marks: CheckBillMarks;
  /** Load the marks of this tenant + branch (no-op when already loaded). */
  use: (scope: CheckBillScope) => void;
  mark: (table: Row) => void;
  clear: (tableId: string) => void;
  /** An offline move: the bill, still known only to this device there, is now on another table. */
  move: (fromTableId: string, toTableId: string) => void;
  reconcile: (rows: Row[]) => void;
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
  const without = (id: string) => {
    const { [id]: _gone, ...rest } = get().marks;
    return rest;
  };
  return {
    key: null,
    marks: {},
    use: (scope) => {
      const key = keyOf(scope);
      if (key === get().key) return;
      watched.clear();
      set({ key, marks: key ? load(key) : {} });
    },
    mark: (t) => {
      if (!get().key || !canCheckBill(t)) return;
      watched.add(t.id);
      put({ ...get().marks, [t.id]: { orderNumber: t.order_number, openedAt: t.opened_at, total: t.total } });
    },
    clear: (id) => {
      watched.delete(id);
      if (get().marks[id]) put(without(id));
    },
    move: (from, to) => {
      const mark = get().marks[from];
      if (!mark) return;
      watched.delete(from);
      watched.add(to);
      // The destination row carries no number until the move syncs, so the bill is unnumbered there for now.
      put({ ...without(from), [to]: { orderNumber: null, openedAt: null, total: mark.total } });
    },
    reconcile: (rows) => {
      const next = reconcileCheckBill(get().marks, rows, watched);
      watched.clear();
      for (const id of Object.keys(next)) watched.add(id);
      put(next);
    },
  };
});
