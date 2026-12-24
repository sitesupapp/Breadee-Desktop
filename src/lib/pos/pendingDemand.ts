// 1.0.44 (BUG-01) - more of an item that was ALREADY SENT is new demand, and new demand waits for Submit round.
//
// Through 1.0.43 pressing + on a sent line went straight out: online `pos_edit_order_line` inserted the extra
// as a new kitchen batch, offline the desktop sent a new round by itself. The cashier never pressed Submit, yet
// the kitchen received Round 2. The extra now goes into the table's round buffer (the same cart Add Items uses)
// as an ordinary unsent line. Nothing here talks to a server, prints, or touches the sent line: the only way out
// of the buffer is Submit round.
//
// Reductions, removals and option changes of the sent quantity keep their audited edit path unchanged.

import { additionalRoundLineFor } from "@/lib/offline/dineinOffline";
import { PosRpcError } from "@/lib/pos/rpc";
import type { SelectedModifier } from "@/types/pos";
import type { BillLine } from "@/types/tables";

/** What `useCart().addLine` takes. */
export type PendingDemand = {
  menuItemId: string;
  name: string;
  basePrice: number;
  quantity: number;
  modifiers: SelectedModifier[];
  note: string | null;
  removedIngredients: string[];
};

/**
 * The unsent line that `extra` more of a sent line amounts to: same item, price snapshot, note, removed
 * ingredients, and either the sent line's options or the ones just chosen. Null when it cannot be re-ordered
 * (a summary line carries no menu item) or when `extra` is not a positive whole number.
 */
export function pendingDemandFor(
  line: Pick<BillLine, "menu_item_id" | "name" | "base_price" | "kitchen_note" | "modifiers" | "removed_ingredients">,
  extra: number,
  options: {
    modifiers?: SelectedModifier[];
    /** The locally sent line, when this device sent it: it holds the structured ingredient removals. */
    sentDraftLine?: Parameters<typeof additionalRoundLineFor>[2];
  } = {},
): PendingDemand | null {
  const draft = additionalRoundLineFor({ ...line, modifiers: options.modifiers ?? line.modifiers }, extra, options.sentDraftLine);
  if (!draft?.menu_item_id) return null;
  const local = (draft.customization_json as { removed_menu_ingredients?: unknown } | null | undefined)?.removed_menu_ingredients;
  const removed = Array.isArray(local) ? local.filter((r): r is string => typeof r === "string") : (line.removed_ingredients ?? []);
  return {
    menuItemId: draft.menu_item_id,
    name: draft.name,
    basePrice: draft.base_price,
    quantity: draft.quantity,
    modifiers: draft.modifiers as SelectedModifier[],
    note: draft.kitchen_note ?? null,
    removedIngredients: [...removed],
  };
}

/** Same options in the same amounts, whatever order they were picked in. */
export function sameModifierSelection(
  a: Pick<SelectedModifier, "option_id" | "name" | "quantity">[],
  b: Pick<SelectedModifier, "option_id" | "name" | "quantity">[],
): boolean {
  const key = (list: typeof a) => list.map((m) => `${m.option_id ?? m.name}x${m.quantity ?? 1}`).sort().join("|");
  return a.length === b.length && key(a) === key(b);
}

export type SentLineChange =
  /** Options changed: edit the sent line at `quantity` (never above what was sent), then queue `extra`. */
  | { kind: "options"; quantity: number; extra: number }
  /** Same options, more of them: nothing to edit, only new demand. */
  | { kind: "extra"; extra: number }
  /** Same options, fewer of them: the audited reduction. */
  | { kind: "reduce"; quantity: number }
  | { kind: "none" };

/** Split what the options dialog returned into the edit of what was SENT and the demand that is NEW. */
export function planSentLineChange(
  line: Pick<BillLine, "quantity" | "modifiers">,
  chosen: { quantity: number; modifiers: SelectedModifier[] },
): SentLineChange {
  const extra = Math.max(0, chosen.quantity - line.quantity);
  if (!sameModifierSelection(line.modifiers, chosen.modifiers)) {
    return { kind: "options", quantity: Math.min(chosen.quantity, line.quantity), extra };
  }
  if (extra > 0) return { kind: "extra", extra };
  if (chosen.quantity < line.quantity) return { kind: "reduce", quantity: chosen.quantity };
  return { kind: "none" };
}

/** Why Pay, Split and Check Bill wait: an unsent round is not on the bill, so it would be left out of it. */
export const UNSENT_ROUND_REASON = "Submit or discard the unsent round first.";

/**
 * Breadee answered and turned the round down, so nothing was kept under its operation id. A timeout, a dropped
 * connection, a server fault or an expired sign-in proves nothing: the round may be on the bill already.
 */
export function roundWasRefused(e: unknown): boolean {
  // 404/405 can be passing states of the service itself (a schema reload, a read-only failover): not a refusal.
  return e instanceof PosRpcError && e.status !== null && e.status >= 400 && e.status < 500 && ![401, 403, 404, 405, 408, 429].includes(e.status);
}
