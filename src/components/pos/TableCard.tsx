// One table on the map.
//
// Every state carries an icon, a text label AND a colour treatment - never
// colour alone. The card only shows what `pos_table_map` actually returned: an
// absent total stays absent rather than being rendered as a confident 0.00.

import type { ReactNode } from "react";
import { cn } from "@/components/ui";
import { Glyph, type GlyphName } from "@/components/Glyph";
import { formatMoney } from "@/lib/currency";
import { elapsedMinutes, formatElapsed, tableCardState } from "@/lib/pos/tables";
import { tableCardAmount } from "@/lib/pos/tableBill";
import type { TableCardState, TableSummary } from "@/types/tables";

/** Minimum practical card size - comfortably above the 44px touch floor. */
export const TABLE_CARD_MIN_WIDTH = 150;
export const TABLE_CARD_MIN_HEIGHT = 110;

/**
 * State treatments.
 *
 * NEVER COLOUR ALONE. Each state carries a glyph, a word AND a treatment, so a
 * table's state survives a monochrome screen, a colour-blind operator and a
 * theme whose palette is nothing like Classic Green's.
 *
 * 1.0.44 (owner decision) - GREEN Free, RED Occupied, ORANGE Check Bill, from the
 * fixed `floor` tokens, so the List, the Floor Map and Open Tables agree on every
 * theme. A mixed-currency table keeps its own word and warning.
 */
const STATE_STYLE: Record<TableCardState, { label: string; icon: GlyphName; ring: string; badge: string }> = {
  available: { label: "Free", icon: "seats", ring: "border-floor-free-border bg-floor-free/50", badge: "bg-floor-free text-floor-free-ink" },
  occupied: { label: "Occupied", icon: "user", ring: "border-floor-occupied-border bg-floor-occupied/50", badge: "bg-floor-occupied text-floor-occupied-ink" },
  active_bill: { label: "Occupied", icon: "pay", ring: "border-floor-occupied-border bg-floor-occupied/50", badge: "bg-floor-occupied text-floor-occupied-ink" },
  check_bill: { label: "Check Bill", icon: "print", ring: "border-floor-check-border bg-floor-check/60", badge: "bg-floor-check text-floor-check-ink" },
  mixed_currency: { label: "Mixed currency", icon: "info", ring: "border-red-300 bg-red-50/70", badge: "bg-red-100 text-red-800" },
  reserved: { label: "Reserved", icon: "clock", ring: "border-sky-200 bg-sky-50/40", badge: "bg-sky-100 text-sky-800" },
  unknown: { label: "Unknown", icon: "info", ring: "border-line bg-white", badge: "bg-slate-100 text-slate-600" },
};

/** The state pill the other table surfaces show, so a state has one word and one colour everywhere. */
export function TableStateBadge({ state, children }: { state: TableCardState; children?: ReactNode }) {
  const style = STATE_STYLE[state];
  return (
    <span className={cn("inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold", style.badge)}>
      <Glyph name={style.icon} size={12} />
      {children ?? style.label}
    </span>
  );
}

export function TableCard({
  table,
  selected,
  focused,
  stale,
  now,
  onSelect,
}: {
  table: TableSummary;
  selected: boolean;
  focused: boolean;
  stale: boolean;
  now: number;
  onSelect: () => void;
}) {
  const state = tableCardState(table);
  const style = STATE_STYLE[state];
  const elapsed = formatElapsed(elapsedMinutes(table.opened_at, now));
  // 1.0.40 (BUG 01) — a part-paid bill shows what is still DUE, never the gross total.
  const shown = tableCardAmount(table);

  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      data-table-id={table.id}
      style={{ minWidth: TABLE_CARD_MIN_WIDTH, minHeight: TABLE_CARD_MIN_HEIGHT }}
      className={cn(
        "flex flex-col justify-between rounded-xl border-2 p-3 text-left transition",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
        style.ring,
        selected && "ring-2 ring-brand ring-offset-1 shadow-sm",
        focused && !selected && "ring-2 ring-brand/40",
        stale && "opacity-60",
      )}
    >
      <span className="flex items-start justify-between gap-2">
        {/* The tenant's own label, verbatim - never prefixed or re-derived. */}
        <span className="truncate text-sm font-extrabold text-ink">{table.name}</span>
        {table.seats != null && (
          <span
            className="flex shrink-0 items-center gap-1 text-[11px] font-semibold text-sub"
            title={`${table.seats} seats`}
          >
            <Glyph name="seats" size={13} />
            {table.seats}
          </span>
        )}
      </span>

      <span className="flex flex-col gap-1">
        {table.order_number && (
          <span className="truncate text-[11px] font-semibold text-sub">#{table.order_number}</span>
        )}
        <span className="flex items-center justify-between gap-2">
          <span className={cn("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold", style.badge)}>
            <Glyph name={style.icon} size={12} />
            {style.label}
          </span>
          {/* A total the server declined to sum is shown as a warning, not a number. */}
          {shown.amount != null && table.currency ? (
            <span className="text-sm font-extrabold tabular-nums text-ink" title={shown.partPaid ? "Part paid by split - amount still due" : undefined}>
              {shown.partPaid && <span className="mr-1 text-[11px] font-bold text-sub">Due</span>}
              {formatMoney(shown.amount, table.currency)}
            </span>
          ) : table.mixed_currency ? (
            <span className="text-[11px] font-bold text-red-700">Settle separately</span>
          ) : null}
        </span>
        {(elapsed || table.orders > 1) && (
          <span className="flex items-center justify-between text-[11px] text-sub">
            <span>{elapsed ? `Open ${elapsed}` : ""}</span>
            {table.orders > 1 && <span>{table.orders} orders</span>}
          </span>
        )}
      </span>
    </button>
  );
}
