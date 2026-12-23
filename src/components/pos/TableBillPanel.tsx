// The selected table's bill.
//
// The bill shown here is the SERVER's, re-read from `pos_orders`. The cart is
// never displayed as the bill, and every figure on screen comes from the server.
//
// Level 2D added the last action: Pay. Its gate is NOT computed here - the panel
// receives the one `payTableGate` result that the bottom bar and F4 also render
// from, so there is a single answer to "can this bill be settled". The button
// opens the payment dialog; it never settles anything by itself.

import { Badge, Button, EmptyState, GatedButton, PanelTitle, Skeleton, type Gate } from "@/components/ui";
import { Glyph } from "@/components/Glyph";
import { formatMoney } from "@/lib/currency";
import { linesByBatch, billItemCount, billCollected, billDue, unpaidBillView, billStatusLabel } from "@/lib/pos/tableBill";
import { lineTotals } from "@/lib/pos/modifiers";
import { sentRoundLabel } from "@/lib/pos/tableRounds";
import type { TableBill, TableSummary } from "@/types/tables";

export type TableBillPanelProps = {
  table: TableSummary | null;
  bill: TableBill | null;
  loading: boolean;
  error: string | null;
  openGate: Gate;
  /** Level 2B: entering Add Items mode for this table. */
  addItemsGate: Gate;
  onAddItems: () => void;
  onOpenTable: () => void;
  onOpenShift: () => void;
  shiftOpen: boolean;
  /** Level 2C table operations. Each opens a confirmation - none acts directly. */
  moveGate: Gate;
  closeGate: Gate;
  clearGate: Gate;
  /** 1.0.31 — fold other occupied tables' bills into this one. Opens a confirmation. */
  mergeGate: Gate;
  onMove: () => void;
  onClose: () => void;
  onClear: () => void;
  onMerge: () => void;
  /** Level 2D. The SHARED `payTableGate` result - never recomputed in this panel. */
  payGate: Gate;
  /** Opens the payment dialog. Settling happens there, behind the same gate. */
  onPay: () => void;
  /** Phase E — item/quantity Split Bill. Gated on pos.split_bill (separate from pay). */
  splitGate: Gate;
  onSplit: () => void;
  /**
   * Print the table's CURRENT bill BEFORE payment (guest asked for the bill).
   * Manual preview of the server's bill; it takes no payment, closes no table,
   * and mutates nothing. Enabled only while there is an open bill to print.
   */
  onPrintBill: () => void;
  printBusy?: boolean;
  /** 1.0.44 (FEATURE-01) - mark / unmark the table "Check Bill" (orange). A service marker only: it takes no
   *  payment, submits no round, prints nothing and closes nothing. */
  checkBill?: { on: boolean; gate: Gate; onToggle: () => void };
  /** 1.0.44 (FEATURE-02) - print one round's slip again, on purpose. The automatic one never repeats. */
  onPrintRound?: (batch: number) => void;
  /** The round whose slip is on its way, so a second tap waits. */
  printingRound?: number | null;
  /** 1.0.39 (L4/1) — offline orders for this table the server refused before any of them applied. They are
   *  never part of the bill shown here; the operator reviews them in the Sync Center. */
  refusedOfflineOrders?: number;
  /** 1.0.40 (BUG 04, F6) — the floor shows this table occupied from this device's offline work (local
   *  projection / a parked offline settle) while Breadee's bill for it is empty: that work is held for review. */
  offlineWorkHeld?: boolean;
  /** 1.0.40 (F6) — open the Sync Center focused on this table. */
  onOpenSyncCenter?: () => void;
};

/** 1.0.40 (F6) — the empty-bill text for a table occupied only by offline work held for review. */
export const OFFLINE_WORK_HELD_MESSAGE = "This table has offline work held for review in the Sync Center.";

/** A submitted time, shown short. The server's timestamp, never a local clock. */
function submittedAt(iso: string | null): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function TableBillPanel(props: TableBillPanelProps) {
  const { table } = props;
  // 1.0.40 (BUG 01) — the live panel shows what is still OPEN: unpaid quantities only, lines settled by a
  // paid split hidden. A bill with nothing paid renders exactly as before (the view is the same object).
  const bill = props.bill ? unpaidBillView(props.bill) : null;
  const paidBySplit = billCollected(props.bill);
  const due = props.bill && paidBySplit > 0 ? billDue(props.bill) : null;
  // 1.0.38 (native Bug 7) — a selected table with NO open bill known (an empty bill, or none at all once
  // nothing is loading / failed) always shows the approved "No open bill" state with its Open table action
  // (or the open gate's reason). Through the first 1.0.38 build a null bill rendered neither.
  const noOpenBill = table != null && (bill ? bill.orders.length === 0 : !props.loading && !props.error);

  return (
    <section className="flex h-full min-h-0 flex-col border-l border-line bg-white" aria-label="Table bill">
      <div className="shrink-0 border-b border-line px-4 py-3">
        <PanelTitle right={table?.seats != null ? <Badge tone="slate">{table.seats} seats</Badge> : undefined}>
          {table ? table.name : "No table selected"}
        </PanelTitle>
        {bill && bill.orders.length > 0 && (
          <>
            <p className="mt-1 text-xs text-sub">
              {bill.orders.map((o) => `#${o.order_number}`).join(", ")} · {billItemCount(bill)} item
              {billItemCount(bill) === 1 ? "" : "s"} · {bill.batches.length} round
              {bill.batches.length === 1 ? "" : "s"}
            </p>
            {/* Server-reported lifecycle, read-only. Level 2B submits INTO the
                existing order/kitchen lifecycle; it does not model one locally. */}
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <Badge tone={bill.orders[0].status === "sent_to_kitchen" ? "blue" : "slate"}>
                {bill.orders[0].status.replace(/_/g, " ")}
              </Badge>
              {/* 1.0.64 — a bill part-paid by split (server-held or pending offline legs) reads "Partially Paid",
                  never the raw "unpaid" Breadee keeps until the final settle. Display only: the figures are unchanged. */}
              <Badge tone={bill.orders[0].payment_status === "paid" ? "slate" : "amber"}>
                {billStatusLabel(bill.orders[0].payment_status, paidBySplit)}
              </Badge>
              {bill.splitShift && <Badge tone="amber">multiple shifts</Badge>}
            </div>
          </>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3">
        {table && (props.refusedOfflineOrders ?? 0) > 0 && (
          <div role="note" className="mb-3 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900">
            {props.refusedOfflineOrders === 1 ? "An offline order" : `${props.refusedOfflineOrders} offline orders`} for this table
            {props.refusedOfflineOrders === 1 ? " was" : " were"} refused by Breadee and never added to any bill. If the items
            were served, add them to this table's bill, then review the refused order in the Sync Center.
            {props.onOpenSyncCenter && (
              <button type="button" onClick={props.onOpenSyncCenter} className="ml-1 underline">
                Open Sync Center
              </button>
            )}
          </div>
        )}
        {!table && (
          <EmptyState title="Pick a table" hint="Select a table on the map to see its bill, or open a free one." />
        )}

        {table && props.loading && (
          <div className="space-y-2">
            <Skeleton className="h-16" />
            <Skeleton className="h-16" />
          </div>
        )}

        {table && !props.loading && props.error && (
          <div className="rounded-xl border border-red-300 bg-red-50 px-3 py-2">
            <p className="text-xs font-bold text-red-800">The bill could not be loaded</p>
            <p className="mt-0.5 text-xs text-red-700">{props.error}</p>
          </div>
        )}

        {table && !props.loading && !props.error && noOpenBill && (
          <EmptyState
            title="No open bill"
            hint={
              table.occupied && props.offlineWorkHeld
                ? OFFLINE_WORK_HELD_MESSAGE
                : table.occupied
                  ? "This table is marked occupied but has no open dine-in order. Refresh the map."
                  : "This table is free. Open it to start serving."
            }
            action={
              table.occupied && props.offlineWorkHeld && props.onOpenSyncCenter ? (
                <Button variant="ghost" onClick={props.onOpenSyncCenter}>
                  Open Sync Center
                </Button>
              ) : props.openGate.allowed ? (
                <Button onClick={props.onOpenTable}>Open table</Button>
              ) : props.shiftOpen ? undefined : (
                <Button variant="ghost" onClick={props.onOpenShift}>
                  Open shift
                </Button>
              )
            }
          />
        )}

        {table && !props.loading && bill && bill.orders.length > 0 && (
          <div className="space-y-3">
            {bill.mixedCurrency && (
              <div className="rounded-xl border border-red-300 bg-red-50 px-3 py-2 text-xs font-semibold text-red-800">
                This table's orders were created under different currency settings. The server will refuse to settle
                them together.
              </div>
            )}
            {bill.splitShift && (
              <div className="rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900">
                This table has orders from more than one shift, so they cannot be settled together.
              </div>
            )}

            {/* Grouped by the SERVER's batch number - never a client-side guess. */}
            {linesByBatch(bill).map(({ batch, lines }) => (
              <div key={batch} className="rounded-xl border border-line">
                <div className="flex items-center justify-between border-b border-line px-3 py-1.5">
                  <span className="text-xs font-extrabold text-ink">{sentRoundLabel(batch)}</span>
                  <span className="flex items-center gap-2 text-[11px] text-sub">
                    {props.onPrintRound && batch > 0 && (
                      <button
                        type="button"
                        className="-my-1.5 min-h-[44px] rounded-lg px-2 text-xs font-bold text-brand disabled:opacity-50"
                        disabled={props.printingRound != null}
                        aria-label={`Print slip for round ${batch}`}
                        onClick={() => props.onPrintRound?.(batch)}
                      >
                        {props.printingRound === batch ? "Printing..." : "Print slip"}
                      </button>
                    )}
                    {lines.length} line{lines.length === 1 ? "" : "s"}
                    {submittedAt(bill.orders[0]?.created_at ?? null) && batch === bill.batches[0]
                      ? ` · ${submittedAt(bill.orders[0].created_at)}`
                      : ""}
                  </span>
                </div>
                <ul className="divide-y divide-line">
                  {lines.map((l) => (
                    <li key={l.id} className="px-3 py-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate text-sm font-semibold text-ink">
                            {l.quantity} x {l.name}
                          </p>
                          {l.modifiers.map((m) => (
                            <p key={`${l.id}-${m.option_id}`} className="truncate pl-3 text-xs text-sub">
                              + {m.name}
                              {m.price_delta !== 0 && bill.currency
                                ? ` (${formatMoney(m.price_delta, bill.currency)})`
                                : ""}
                            </p>
                          ))}
                          {l.kitchen_note && (
                            <p className="truncate pl-3 text-xs italic text-amber-700">{l.kitchen_note}</p>
                          )}
                        </div>
                        {bill.currency && (
                          <p className="shrink-0 text-sm font-bold tabular-nums text-ink">
                            {formatMoney(l.line_total || lineTotals(l.base_price, l.modifiers, l.quantity).lineTotal, bill.currency)}
                          </p>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="shrink-0 border-t border-line bg-white p-3">
        {bill && bill.orders.length > 0 && due == null && (
          <div className="mb-2 flex items-baseline justify-between">
            <span className="text-sm font-semibold text-sub">Bill total</span>
            <span className="text-xl font-extrabold tabular-nums text-ink">
              {bill.total != null && bill.currency ? formatMoney(bill.total, bill.currency) : "—"}
            </span>
          </div>
        )}
        {/* 1.0.40 (BUG 01) — part-paid by split: the original total, what the splits paid, and the Due —
            the exact figure Pay will charge (R = T − P). */}
        {bill && bill.orders.length > 0 && due != null && bill.currency && (
          <div className="mb-2 space-y-0.5" aria-label="Bill due">
            <div className="flex items-baseline justify-between text-xs text-sub">
              <span>Original total</span>
              <span className="tabular-nums">{bill.total != null ? formatMoney(bill.total, bill.currency) : "—"}</span>
            </div>
            <div className="flex items-baseline justify-between text-xs text-sub">
              <span>Paid by split</span>
              <span className="tabular-nums">−{formatMoney(paidBySplit, bill.currency)}</span>
            </div>
            <div className="flex items-baseline justify-between">
              <span className="text-sm font-semibold text-sub">Due</span>
              <span className="text-xl font-extrabold tabular-nums text-ink">{formatMoney(due, bill.currency)}</span>
            </div>
          </div>
        )}

        {noOpenBill && props.openGate.allowed && (
          <Button size="lg" className="mb-2 w-full" onClick={props.onOpenTable}>
            Open table
          </Button>
        )}
        {noOpenBill && !props.openGate.allowed && props.openGate.reason && (
          <p className="mb-2 rounded-lg bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900">
            {props.openGate.reason}
          </p>
        )}

        {/* Level 2D. The money action, at the TOP of the action stack and as far
            from Clear as the panel allows - Pay collects the bill, Clear voids
            it, and those two must never be adjacent on a touch screen. Kept the
            full-width, large primary so it stays the obvious control. */}
        {table && bill && bill.orders.length > 0 && (
          <GatedButton gate={props.payGate} size="lg" className="mb-2 w-full" onClick={props.onPay}>
            <Glyph name="pay" size={18} />
            Pay Full Bill
          </GatedButton>
        )}

        {/* Phase E — Split Bill. Shown right under Pay Full Bill, gated on pos.split_bill.
            Item/quantity settlement: some guests pay part of the bill now, the rest stays open. */}
        {table && bill && bill.orders.length > 0 && (
          <GatedButton gate={props.splitGate} variant="outline" size="lg" className="mb-2 w-full" onClick={props.onSplit}>
            <Glyph name="kitchen" size={18} />
            Split Bill
          </GatedButton>
        )}

        {table && bill && bill.orders.length > 0 && props.checkBill && (
          <div className="mb-2">
            <GatedButton
              gate={props.checkBill.gate}
              variant="outline"
              size="lg"
              className="w-full !border-floor-check-border !bg-floor-check !text-floor-check-ink"
              aria-pressed={props.checkBill.on}
              onClick={props.checkBill.onToggle}
            >
              <Glyph name={props.checkBill.on ? "check" : "print"} size={18} />
              {props.checkBill.on ? "Check Bill requested (tap to undo)" : "Check Bill"}
            </GatedButton>
            {!props.checkBill.gate.allowed && props.checkBill.gate.reason && (
              <p role="note" className="mt-1 text-[11px] font-semibold text-sub">{props.checkBill.gate.reason}</p>
            )}
          </div>
        )}

        {/* Secondary actions, paired to save height: Add items (which enters the
            round builder) and Print bill (the guest's copy, BEFORE payment).
            Both are non-destructive, so pairing them carries none of the mis-tap
            risk that keeps Clear on its own row below. */}
        {table && (
          <div className="mb-2 grid grid-cols-2 gap-2">
            <GatedButton
              gate={props.addItemsGate}
              variant="outline"
              size="md"
              className="w-full"
              disabled={!props.addItemsGate.allowed}
              onClick={props.onAddItems}
            >
              <Glyph name="kitchen" size={16} />
              Add items (A)
            </GatedButton>
            <Button
              variant="ghost"
              size="md"
              className="w-full"
              disabled={!bill || bill.orders.length === 0 || props.printBusy}
              onClick={props.onPrintBill}
            >
              <Glyph name="print" size={16} />
              {props.printBusy ? "Preparing..." : "Print bill"}
            </Button>
          </div>
        )}

        {/* Level 2C operations. Move and Close are paired - both are table
            operations, neither voids the bill - while Clear stays on its own row
            below because it VOIDS the bill and must never sit beside another
            control a thumb could reach by mistake. */}
        <div className="grid grid-cols-2 gap-2">
          <GatedButton gate={props.moveGate} variant="ghost" size="md" className="w-full" onClick={props.onMove}>
            <Glyph name="move" size={16} />
            Move table
          </GatedButton>
          <GatedButton gate={props.closeGate} variant="ghost" size="md" className="w-full" onClick={props.onClose}>
            <Glyph name="check" size={16} />
            Close table
          </GatedButton>
        </div>

        {/* 1.0.31 — Merge is a table operation that folds other occupied bills into
            this one. It does not void money, so it sits with Move/Close, not Clear. */}
        <div className="mt-2">
          <GatedButton gate={props.mergeGate} variant="ghost" size="md" className="w-full" onClick={props.onMerge}>
            <Glyph name="move" size={16} />
            Merge tables
          </GatedButton>
        </div>
        {/* rc.12 — Move / Merge are server-coordinated: offline the reason is SHOWN (a disabled button
            with only a hover title read as "Merge does nothing" on a touch POS). */}
        {(() => {
          const note = [props.moveGate, props.mergeGate].find((g) => !g.allowed && (g.reason ?? "").includes("needs a connection"))?.reason;
          return note ? (
            <p role="note" className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-[11px] font-semibold text-amber-900">
              {note}
            </p>
          ) : null;
        })()}

        <div className="mt-2 border-t border-dashed border-line pt-2">
          <GatedButton
            gate={props.clearGate}
            variant="danger"
            size="md"
            className="w-full"
            onClick={props.onClear}
          >
            <Glyph name="trash" size={16} />
            Clear bill (voids the bill)
          </GatedButton>
        </div>
      </div>
    </section>
  );
}
