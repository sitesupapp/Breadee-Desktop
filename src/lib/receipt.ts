// Receipt DATA model + builder. Pure and framework-agnostic.
//
// This drives the on-screen preview today. The shape is deliberately close to the
// web app's `ReceiptData` (items with modifiers and notes, subtotal/discount/total,
// tendered/change, staff, branch, payment status) so the web's template renderer
// can be ported onto it during the printing phase without changing callers.
//
// No printing here, no side effects. Every monetary figure is passed IN from the
// server response - nothing on a receipt is calculated by this module.

import { convertLbpToUsd, hasValidRate, type CurrencyCode } from "@/lib/currency";

/**
 * The order sources a receipt can be routed for.
 *
 * Deliberately the same three strings `resolve_print_route` accepts for
 * `p_order_source` (minus `e_menu`, which the desktop does not take orders
 * for). Declared here rather than imported from the routing module so the
 * receipt model stays free of the printing stack.
 */
export type ReceiptOrderSource = "takeaway" | "dine_in" | "delivery";

export type ReceiptModifier = {
  name: string;
  price_delta: number;
  quantity: number;
};

export type ReceiptLine = {
  name: string;
  qty: number;
  unitPrice: number;
  lineTotal: number;
  modifiers?: ReceiptModifier[];
  note?: string | null;
};

export type ReceiptData = {
  businessName: string;
  branchName: string;
  staffName: string | null;
  orderNumber: string;
  /**
   * What the receipt SAYS the order is - "Takeaway", "Dine-in", "Delivery".
   *
   * Presentation only. It is written in whatever case and wording each route
   * chose, so nothing may branch on it. See `orderSource` for the value that
   * decides where the paper goes.
   */
  orderType: string;
  /**
   * What the order actually IS, in the server's vocabulary.
   *
   * Separate from `orderType` because printing has to ask the routing resolver
   * "where does a `takeaway` receipt go", and a display string that one route
   * spells "Takeaway" and another spells "takeaway" is not an answer to that
   * question. Optional so a receipt built before this field existed still
   * renders; the print path refuses rather than guessing when it is absent.
   */
  orderSource?: ReceiptOrderSource;
  /** Human-readable time captured when the receipt was built. */
  at: string;
  paid: boolean;
  /**
   * Customer Receivables / On Account. All three are the SERVER's figures, and
   * all three are optional so every existing receipt (full-pay takeaway, dine-in,
   * delivery, reprints) is untouched: they stay undefined and the paid/balance
   * blocks render nothing.
   *
   *   paymentStatus - 'unpaid' (whole bill on account) or 'partial'. Absent on a
   *                   fully-paid receipt, whose `paid` flag already says so.
   *   paidAmount    - what the customer paid now, in `currency`. 0 on a full
   *                   receivable.
   *   balanceDue    - what is still owed, in `currency`. The one figure a
   *                   receivable receipt exists to carry.
   */
  paymentStatus?: "unpaid" | "partial";
  paidAmount?: number | null;
  balanceDue?: number | null;
  method: string | null;
  /** The order's selling currency. USD/LBP, the desktop's production currency pair. */
  currency: CurrencyCode;
  lines: ReceiptLine[];
  subtotal: number;
  discount: number;
  /**
   * Delivery orders only: the manually-entered delivery fee, already folded into
   * `total` by the server's finance engine. Carried on its own so the receipt can
   * show it as a line between Subtotal and Total. Absent/0 prints nothing, and it
   * never appears on takeaway/dine-in. Passed IN from the server response, never
   * computed here.
   */
  deliveryFee?: number | null;
  total: number;
  /** Cash handling, in the TENDER currency. Null when not a cash tender. */
  tenderCurrency?: CurrencyCode | null;
  tenderTotal?: number | null;
  tendered?: number | null;
  change?: number | null;
  exchangeRate?: number | null;
  /**
   * 1.0.44 (FEATURE-03) - the USD to LBP rate SAVED WITH this order, read only by the optional "Total in USD"
   * line. Kept apart from `exchangeRate`, which describes the tender and can be the rate of the moment.
   * Absent or invalid prints no USD line; no caller may fill it with today's rate.
   */
  savedRate?: number | null;
  /** Operational reference so a paper receipt can be tied back to a shift. */
  shiftRef?: string | null;
  /**
   * Dine-In identity. Absent on a takeaway receipt, which is why both are
   * optional rather than nullable-required: the takeaway path is untouched.
   * `tableName` is the tenant's own stored label, printed verbatim (m256).
   */
  tableName?: string | null;
  seats?: number | null;
  /**
   * Delivery identity (Level 3C). Optional for the same reason as the dine-in
   * pair: takeaway and dine-in receipts are untouched. The address is what makes
   * a delivery receipt useful to a driver, so it is printed as stored.
   */
  customerName?: string | null;
  customerPhone?: string | null;
  deliveryAddress?: string | null;
};

export type BuildReceiptInput = Omit<ReceiptData, "businessName" | "orderType"> & {
  businessName: string | null | undefined;
  orderType?: string;
};

export function buildReceipt(input: BuildReceiptInput): ReceiptData {
  return {
    ...input,
    businessName: input.businessName?.trim() || "Breadee",
    orderType: input.orderType ?? "Takeaway",
  };
}

/**
 * 1.0.44 (FEATURE-03) - an LBP receipt's final total in USD at the order's own saved rate, or null when there is
 * nothing to show: the receipt is already in USD, or no valid rate was saved. Whether the line is WANTED is the
 * template's `total_usd` block; this only answers what it would say.
 */
export function receiptUsdTotal(receipt: { currency: string; total: number; savedRate?: number | null }): number | null {
  if (receipt.currency !== "LBP" || !hasValidRate(receipt.savedRate) || !Number.isFinite(receipt.total)) return null;
  return convertLbpToUsd(receipt.total, receipt.savedRate);
}

/** A deterministic sample used by Settings -> Receipt design (no real data). */
export function sampleReceipt(
  businessName: string | null | undefined,
  currency: CurrencyCode,
  /** The business's rate: an LBP sample is priced with it. Without one the sample carries no USD line. */
  rate?: number | null,
): ReceiptData {
  const scale = currency === "LBP" && hasValidRate(rate) ? rate : 1;
  const base: ReceiptLine[] = [
    {
      name: "Chicken Sandwich",
      qty: 2,
      unitPrice: 5.0,
      lineTotal: 10.0,
      modifiers: [{ name: "Extra cheese", price_delta: 0.5, quantity: 1 }],
      note: "no pickles",
    },
    { name: "Fries", qty: 1, unitPrice: 2.5, lineTotal: 2.5 },
    { name: "Soft Drink", qty: 2, unitPrice: 1.25, lineTotal: 2.5 },
  ];
  const lines = base.map((l) => ({
    ...l,
    unitPrice: l.unitPrice * scale,
    lineTotal: l.lineTotal * scale,
    ...(l.modifiers ? { modifiers: l.modifiers.map((m) => ({ ...m, price_delta: m.price_delta * scale })) } : {}),
  }));
  const subtotal = lines.reduce((s, l) => s + l.lineTotal, 0);
  return buildReceipt({
    businessName,
    branchName: "Main Branch",
    staffName: "Sample Cashier",
    orderNumber: "SAMPLE-0001",
    at: "Sample receipt - layout preview",
    paid: true,
    method: "cash",
    currency,
    lines,
    subtotal,
    discount: 0,
    total: subtotal,
    tenderCurrency: currency,
    tenderTotal: subtotal,
    tendered: subtotal,
    change: 0,
    savedRate: currency === "LBP" && hasValidRate(rate) ? rate : null,
    shiftRef: null,
  });
}
