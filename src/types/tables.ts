// Dine-In table domain types.
//
// Every field here maps to something the staging server actually returns.
// Nothing is invented: `pos_table_map` (m256) is the authority for the map, and
// the bill is read from `pos_orders` + `pos_order_items` because the SERVER owns
// the bill - the desktop never reconstructs one.

import type { CurrencyCode } from "@/lib/currency";
import type { SelectedModifier } from "@/types/pos";

/** Raw `pos_tables.status` values the map can emit. */
export type TableStatus = "available" | "occupied" | "reserved" | "inactive";

/**
 * One row of `pos_table_map`.
 *
 * `name` is the tenant's own label and is used VERBATIM - since m256 a
 * configured table may legitimately be called "5", "Table 5", "Terrace" or
 * "VIP 2", and the server recognises it by `is_configured`, not by its name.
 * Re-deriving or prefixing it client-side would both contradict the tenant and
 * re-create the old "Table Table 5" defect.
 */
export type TableSummary = {
  id: string;
  name: string;
  seats: number | null;
  /** True when the table row is not available OR carries an open bill. */
  occupied: boolean;
  status: TableStatus;
  /** Server's canonical flag (mirrors `is_configured` in the m256 payload). */
  canonical: boolean;
  configured: boolean;
  sort_order: number | null;
  /** Count of open unpaid dine-in orders on this table. */
  orders: number;
  /** First order number of the open bill, when there is one. */
  order_number: string | null;
  opened_at: string | null;
  /** Bill total. NULL when the server refuses to sum mixed currencies. */
  total: number | null;
  /** 1.0.36 (migration r3_table_map_collected_outstanding) — amount already collected on this table's
   *  open bill via PAID split settlements (partially-paid bills), and the remaining outstanding
   *  (total − collected). Both NULL when the server refuses to sum mixed currencies. collected is 0 for
   *  an ordinary fully-unpaid bill. Surfaced in the Merge dialog so a part-paid source shows what has
   *  been paid and what is still owed, and the merge summary totals the outstanding correctly. */
  collected: number | null;
  outstanding: number | null;
  /** 1.0.40 (BUG 01, table card) — DISPLAY ONLY: what PAID split settlements already hold against this
   *  table's open bill, derived on the desktop (`readMapPaidBySplit`) when the server's map reports no
   *  `collected` (production). Never read by a money path — those use `collected` / the bill's own read. */
  paid_by_split?: number | null;
  currency: CurrencyCode | null;
  /** True when the table's open orders span more than one currency snapshot. */
  mixed_currency: boolean;
  /** 1.0.31 — source table names folded into this table's open bill by a merge,
   *  from the pos_table_merges provenance. Empty/absent when not a merge primary.
   *  Optional so geometry-only previews need not supply it; the pos_table_map
   *  parser always sets it, and consumers default it to []. */
  merged_sources?: string[];
  /** 1.0.36 (migration 20261013200551) — the table's optimistic-concurrency token,
   *  returned on every pos_table_map row. Used to build the `expected` version map
   *  sent to pos_merge_tables_v3 so a stale merge dialog is refused with
   *  VERSION_CONFLICT. Defaults to 0 when an older server omits it (the parser
   *  falls back to 0, and 0 is treated as "unknown" and never asserted). */
  pos_entity_version: number;
  /** 1.0.42 (P0 2026-11-17) — FALSE when the server row carried NO version (Production's pos_table_map
   *  never got migration 20261013200551), so `pos_entity_version` is the parser's placeholder 0 and must
   *  never be sent as a CAS token. Undefined (fixtures / older callers) means the version is real. */
  pos_entity_version_known?: boolean;
  /** 1.0.44 (FEATURE-01) — DISPLAY ONLY: the table's open bill is marked "Check Bill"
   *  (`state/checkBill`). Added on the desktop, never part of `pos_table_map`, never read by a money path. */
  check_bill?: boolean;
};

/** The full `pos_table_map` response, including its aggregate counters. */
export type TableMap = {
  tables: TableSummary[];
  total: number;
  occupied: number;
  available: number;
  configured: number;
  /** Free legacy (non-configured) tables the server deliberately hides. */
  legacy_hidden: number;
};

export const EMPTY_TABLE_MAP: TableMap = {
  tables: [],
  total: 0,
  occupied: 0,
  available: 0,
  configured: 0,
  legacy_hidden: 0,
};

/** `pos_open_table` response. `name` is the STORED name and must be displayed. */
export type OpenTableResult = {
  table_id: string;
  name: string;
  created: boolean;
};

// --- The server-owned bill ---------------------------------------------------

export type BillLine = {
  id: string;
  /** Phase D: needed to re-open the item's modifier chooser when editing a sent line. */
  menu_item_id: string | null;
  name: string;
  quantity: number;
  base_price: number;
  modifiers_total: number;
  final_unit_price: number;
  line_total: number;
  kitchen_note: string | null;
  /** Server-assigned round number. Never computed here. */
  batch_no: number;
  modifiers: SelectedModifier[];
  /** 1.0.44 — menu ingredients removed on this line (`customization_json.removed_menu_ingredients`), so more of
   *  the same item is ordered with the same removals. Absent when none / not read. */
  removed_ingredients?: string[];
  /** 1.0.40 (BUG 01) — quantity of this line already settled by PAID split settlements (server allocations).
   *  Absent (= 0) on bills built without the settlement read (offline projections, hand-built tests). */
  paid_quantity?: number;
};

/** 1.0.40 (BUG 01 / guest-level split) — one PAID split settlement of a bill order, as the server stored it. */
export type BillSettlement = {
  id: string;
  order_id: string;
  split_no: number;
  /** `<order_number>-<split_no>`, the guest's own receipt number. */
  display_no: string;
  /** In the ORDER's currency (`amount_order_ccy`). */
  amount: number;
  method: string | null;
  currency: string | null;
  paid_at: string | null;
  payment_id: string | null;
  allocations: { order_item_id: string; quantity: number; amount: number }[];
};

export type BillOrder = {
  id: string;
  order_number: string;
  status: string;
  payment_status: string;
  /** Phase D: optimistic-concurrency token sent as expected_version on a sent-line edit. */
  pos_entity_version: number;
  shift_id: string | null;
  branch_id: string | null;
  tenant_id: string;
  subtotal: number;
  discount_amount: number;
  total_amount: number;
  currency: CurrencyCode;
  exchange_rate: number | null;
  created_at: string | null;
  lines: BillLine[];
  /** 1.0.40 (BUG 01) — sum of this order's PAID split settlements (order currency). Absent = not read. */
  collected?: number;
};

/** One table's open bill. `orders` is normally length 1 (m218 single-bill rule). */
export type TableBill = {
  tableId: string;
  orders: BillOrder[];
  /** Sum of order subtotals, only when every order shares one currency. */
  subtotal: number | null;
  total: number | null;
  currency: CurrencyCode | null;
  /** Orders span more than one currency snapshot - the server refuses to settle. */
  mixedCurrency: boolean;
  /** Orders span more than one shift - `pos_pay_table` refuses these. */
  splitShift: boolean;
  /** Distinct batch numbers present, ascending. */
  batches: number[];
  /**
   * 1.0.40 (BUG 01 / BUG 06) — what the server already holds against this bill through PAID split
   * settlements (order currency), derived by `loadTableBill` from `pos_split_settlements` (readable under
   * tenant RLS) because the production `pos_table_map` carries no `collected`. Null when no single figure
   * exists (mixed currencies) or the settlement read failed. Absent when the bill was built without that
   * read (offline projection, hand-built bills) — every consumer then behaves exactly as before.
   */
  collected?: number | null;
  /** False when the settlement read FAILED (collected unknown); true when it succeeded; absent = not read. */
  collectedKnown?: boolean;
  /** The PAID split settlements behind `collected`, oldest first. Absent = not read. */
  settlements?: BillSettlement[];
};

export const EMPTY_BILL = (tableId: string): TableBill => ({
  tableId,
  orders: [],
  subtotal: null,
  total: null,
  currency: null,
  mixedCurrency: false,
  splitShift: false,
  batches: [],
});

/**
 * The presentation state of a table card. Derived only from what the map can
 * actually support - no state here is invented. There is deliberately no
 * "sent to kitchen", "paid" or "needs clearing" state: `pos_table_map` reports
 * only UNPAID open bills, so those are not representable from what the server
 * says, and a state nothing can produce is a state that will one day lie.
 */
export type TableCardState =
  | "available"
  | "occupied"
  | "active_bill"
  /** 1.0.44 — an open bill the guests asked for; a marker of this terminal, see `check_bill`. */
  | "check_bill"
  | "mixed_currency"
  | "reserved"
  | "unknown";
