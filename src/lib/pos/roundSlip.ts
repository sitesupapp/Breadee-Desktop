// 1.0.44 (FEATURE-02) - the Dine-In round slip: one small paper per successfully submitted round.
//
// It lists ONLY that round's items, goes to the branch's Dine-In RECEIPT printer, and is a third document beside
// the kitchen ticket and the customer receipt: it replaces neither. It carries no price, total or payment status,
// so nobody can take it for a paid bill. Nothing here talks to an order, a payment or the operation log: a round
// is already sent, or safely stored on this device, before any of this runs, and no result here can undo it.
//
// ONE AUTOMATIC ATTEMPT PER ROUND. A round is identified by the operation id it was submitted with, which a retry,
// a double click and a later sync all share. The id is written down BEFORE printing and survives a restart, so a
// repeat never prints again. A slip that did not come out is reported, and "Print slip" on the round prints it
// on purpose. The ledger is separate from `autoPrintLatch`: that latch refuses while any other automatic print is
// running, which for this slip would mean silently losing it behind its own kitchen ticket.

import {
  isNativeAvailable,
  listPrinters,
  printReport,
  type InstalledPrinter,
  type ReportDoc,
  type ReportDocLine,
} from "@/lib/nativePrinting";
import { canPrintReceipts, type PosAccessContext } from "@/lib/pos/access";
import { printerAutoPrintEnabled, readPrinterAutoPrintMap } from "@/lib/pos/autoPrintPrinters";
import { blockMessage } from "@/lib/pos/cashierPrinter";
import { resolvePrintRouteCached, type ResolvedRoute } from "@/lib/pos/printRouteResolver";
import { resolveRouteTarget } from "@/lib/pos/printTarget";
import type { TableBill } from "@/types/tables";

export type RoundSlipLine = {
  name: string;
  qty: number;
  modifiers: { name: string; quantity: number }[];
  /** The line's note as the kitchen gets it; removed ingredients are already part of it. */
  note: string | null;
};

export type RoundSlip = {
  /** The order as staff know it ("260809-0001", or "OFF-1A2B3C" for a bill not on Breadee yet). */
  orderRef: string;
  tableName: string;
  /** "2", or "1 (offline)" when earlier rounds of this bill are not known on this device. */
  round: string;
  at: string;
  staffName: string | null;
  businessName: string | null | undefined;
  branchName: string;
  lines: RoundSlipLine[];
};

/** Longest text the native report accepts is 200 characters; leave room for the prefix. */
const CHUNK = 180;

/** Split long text on spaces where it can, so a long note prints in full instead of failing the document. */
function chunks(text: string): string[] {
  const out: string[] = [];
  let rest = Array.from(text.replace(/\s+/g, " ").trim());
  while (rest.length > CHUNK) {
    const space = rest.lastIndexOf(" ", CHUNK);
    const cut = space > CHUNK / 2 ? space : CHUNK;
    out.push(rest.slice(0, cut).join(""));
    rest = rest.slice(rest[cut] === " " ? cut + 1 : cut);
  }
  if (rest.length > 0) out.push(rest.join(""));
  return out;
}

const first = (text: string) => chunks(text)[0] ?? "";

/** PURE - the paper itself. */
export function buildRoundSlipReport(slip: RoundSlip, options: { reprint?: boolean } = {}): ReportDoc {
  const lines: ReportDocLine[] = [
    { label: first(slip.businessName?.trim() || "Breadee") },
    ...(slip.branchName.trim() ? [{ label: first(slip.branchName) }] : []),
    { label: "", kind: "rule" },
    { label: "Table", value: first(slip.tableName), kind: "total" },
    { label: "Round", value: slip.round, kind: "total" },
    { label: "Order", value: `#${first(slip.orderRef)}` },
    { label: "Time", value: slip.at },
    ...(slip.staffName?.trim() ? [{ label: "Staff", value: first(slip.staffName) }] : []),
    { label: "", kind: "rule" },
  ];
  for (const l of slip.lines) {
    if (!(Number(l.qty) > 0)) continue;
    chunks(`${l.qty}x ${l.name}`).forEach((label) => lines.push({ label }));
    for (const m of l.modifiers) {
      chunks(`+ ${m.quantity > 1 ? `${m.quantity} x ` : ""}${m.name}`).forEach((t) => lines.push({ label: `   ${t}` }));
    }
    if (l.note?.trim()) chunks(`Note: ${l.note}`).forEach((t) => lines.push({ label: `   ${t}` }));
  }
  lines.push({ label: "", kind: "rule" }, { label: "NOT A PAYMENT RECEIPT" });
  return { title: options.reprint ? "ROUND SLIP (REPRINT)" : "ROUND SLIP", lines, cutClearance: true };
}

/** What `OFF-…` calls a bill this device holds: the same reference the Orders list shows. */
export function offlineOrderRef(sessionId: string): string {
  return `OFF-${sessionId.slice(0, 6).toUpperCase()}`;
}

/**
 * The slip's identity for a round just captured on this device, from the projected bill it now belongs to: the
 * order's own number when Breadee knows it, and the round number that continues the rounds already on the bill.
 */
export function offlineRoundIdentity(input: {
  bill: Pick<TableBill, "orders"> | null;
  lineIds: string[];
  sessionId: string;
  seq: number;
}): { orderRef: string; round: string; batchNo: number } {
  const ids = new Set(input.lineIds);
  const order = input.bill?.orders.find((o) => o.lines.some((l) => ids.has(l.id)));
  const batchNo = order?.lines.find((l) => ids.has(l.id))?.batch_no ?? input.seq;
  const known = order?.order_number && order.order_number !== "OFFLINE" ? order.order_number : null;
  // A table whose earlier items this device only knows as a total: its round number here is this device's own.
  const partial = input.bill == null || input.bill.orders.some((o) => o.lines.some((l) => l.batch_no === 0));
  return { orderRef: known ?? offlineOrderRef(input.sessionId), round: partial ? `${batchNo} (offline)` : String(batchNo), batchNo };
}

/** One round of the bill on screen, for an intentional reprint. Null when that round has nothing to print. */
export function roundSlipFromBill(
  bill: TableBill | null,
  batch: number,
  identity: Omit<RoundSlip, "orderRef" | "round" | "lines">,
): RoundSlip | null {
  if (!bill || batch <= 0) return null;
  const orders = bill.orders.filter((o) => o.lines.some((l) => l.batch_no === batch));
  const lines = orders.flatMap((o) => o.lines.filter((l) => l.batch_no === batch && l.quantity > 0));
  if (lines.length === 0) return null;
  return {
    ...identity,
    orderRef: orders.map((o) => (o.order_number && o.order_number !== "OFFLINE" ? o.order_number : offlineOrderRef(o.id))).join(", "),
    round: String(batch),
    lines: lines.map((l) => ({
      name: l.name,
      qty: l.quantity,
      modifiers: l.modifiers.map((m) => ({ name: m.name, quantity: m.quantity })),
      note: l.kitchen_note,
    })),
  };
}

// --- the ledger ----------------------------------------------------------------

const LEDGER_KEY = "breadee.pos.round_slip.v1";
/** Far more rounds than one till sends between a submission and its latest possible retry. */
const LEDGER_LIMIT = 500;

type LedgerStorage = Pick<Storage, "getItem" | "setItem">;
export type RoundSlipScope = { tenantId: string | null; branchId: string | null };

/** Rounds claimed while storage was unavailable; also covers a write that failed. */
const claimedHere = new Set<string>();
/** Test hook. */
export function __resetRoundSlipLedgerForTests(): void {
  claimedHere.clear();
  noRouteReported.clear();
}

const ledgerKey = (s: RoundSlipScope) => `${LEDGER_KEY}|${s.tenantId ?? ""}|${s.branchId ?? ""}`;

function defaultStorage(): LedgerStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** Take the round's one automatic attempt. False when it was already taken, before or after a restart. */
export function claimRoundSlip(scope: RoundSlipScope, roundId: string, storage: LedgerStorage | null = defaultStorage()): boolean {
  const key = ledgerKey(scope);
  const mine = `${key}|${roundId}`;
  if (claimedHere.has(mine)) return false;
  let ids: string[] = [];
  try {
    const raw: unknown = JSON.parse(storage?.getItem(key) ?? "[]");
    if (Array.isArray(raw)) ids = raw.filter((x): x is string => typeof x === "string");
  } catch {
    ids = [];
  }
  if (ids.includes(roundId)) return false;
  claimedHere.add(mine);
  try {
    storage?.setItem(key, JSON.stringify([...ids, roundId].slice(-LEDGER_LIMIT)));
  } catch {
    /* full or blocked storage: this run still never repeats it */
  }
  return true;
}

// --- printing ------------------------------------------------------------------

export type RoundSlipStatus =
  | { kind: "sent"; copies: number; printer: string }
  | { kind: "failed"; message: string }
  /** Nothing was attempted and nobody needs telling: already printed, not allowed, or switched off here. */
  | { kind: "skipped" };

export type RoundSlipDeps = {
  native?: () => boolean;
  installed?: () => Promise<InstalledPrinter[]>;
  route?: (branchId: string) => Promise<ResolvedRoute | null>;
  silenced?: (printerId: string | null) => boolean;
  print?: typeof printReport;
  storage?: LedgerStorage | null;
};

/** Branches already told that no receipt printer is set up: once per run, not once per round. */
const noRouteReported = new Set<string>();

type Job = { scope: RoundSlipScope; access: PosAccessContext; slip: RoundSlip };

async function send(job: Job, reprint: boolean, deps: RoundSlipDeps, claim: () => boolean): Promise<RoundSlipStatus> {
  try {
    if (job.slip.lines.length === 0) return { kind: "skipped" };
    if (!(deps.native ?? isNativeAvailable)()) {
      return reprint ? { kind: "failed", message: "Printing is available only in the installed Desktop app." } : { kind: "skipped" };
    }
    const permission = canPrintReceipts(job.access);
    if (!permission.allowed) {
      return reprint ? { kind: "failed", message: permission.reason ?? "You are not allowed to print receipts." } : { kind: "skipped" };
    }
    const branchId = job.scope.branchId;
    const [installed, route] = await Promise.all([
      (deps.installed ?? (async () => listPrinters().then((r) => (r.ok ? r.value : []))))(),
      branchId
        ? (deps.route ?? ((b: string) => resolvePrintRouteCached({ branchId: b, purpose: "receipt", orderSource: "dine_in" })))(branchId)
        : null,
    ]);
    const resolution = route ? resolveRouteTarget({ route, installed }) : ({ kind: "blocked", block: { reason: "no_route" } } as const);
    if (resolution.kind !== "single") {
      if (!reprint && resolution.block.reason === "no_route") {
        const key = ledgerKey(job.scope);
        if (noRouteReported.has(key)) return { kind: "skipped" };
        noRouteReported.add(key);
      }
      return { kind: "failed", message: blockMessage(resolution.block) };
    }
    // This till's own "do not print by itself on this printer" switch. A slip asked for by hand still prints.
    const silenced = deps.silenced ?? ((id: string | null) => !printerAutoPrintEnabled(readPrinterAutoPrintMap(), id));
    if (!reprint && silenced(route?.printer_id ?? null)) return { kind: "skipped" };
    if (!claim()) return { kind: "skipped" };
    const result = await (deps.print ?? printReport)({
      printerName: resolution.target.windowsName,
      paperWidth: resolution.target.paperWidth,
      copies: resolution.target.copies,
      report: buildRoundSlipReport(job.slip, { reprint }),
    });
    return result.ok
      ? { kind: "sent", copies: result.value.copies_accepted, printer: result.value.printer_name }
      : { kind: "failed", message: `${resolution.target.printerName}: ${result.error.message}` };
  } catch (e) {
    return { kind: "failed", message: e instanceof Error ? e.message : "The round slip could not be printed." };
  }
}

/** The slip of a round that was just accepted or stored. At most one automatic attempt per `roundId`, ever. */
export function autoPrintRoundSlip(job: Job & { roundId: string }, deps: RoundSlipDeps = {}): Promise<RoundSlipStatus> {
  return send(job, false, deps, () => claimRoundSlip(job.scope, job.roundId, deps.storage === undefined ? defaultStorage() : deps.storage));
}

/** Staff asked for this round's slip again. Never deduplicated: they are looking at the printer. */
export function reprintRoundSlip(job: Job, deps: RoundSlipDeps = {}): Promise<RoundSlipStatus> {
  return send(job, true, deps, () => true);
}
