// Desktop 1.0.44 - the five Dine-In pilot requirements, driven through the REAL stores, the REAL offline engine
// (fake-indexeddb) and the REAL sync orchestrator. Only the server's RPCs and the Windows spooler are injected.

import "fake-indexeddb/auto";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

class MemStorage {
  private m = new Map<string, string>();
  getItem(k: string) { return this.m.has(k) ? (this.m.get(k) as string) : null; }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
  removeItem(k: string) { this.m.delete(k); }
  clear() { this.m.clear(); }
}
const storage = new MemStorage();
(globalThis as unknown as { localStorage: MemStorage }).localStorage = storage;

import { localdb, cacheBill } from "@/lib/offline/db";
import { listOperations, type OfflineOperation } from "@/lib/offline/operationLog";
import { drainOffline, __resetDrainLockForTests } from "@/lib/offline/orchestrator";
import type { PosTxnSyncDeps } from "@/lib/offline/posTxnSync";
import { openTableOffline, sendRoundOffline, stageUnsentDraftLines, draftLineFromCart, splitOperationalBillOffline } from "@/lib/offline/dineinOffline";
import { getOperationalTableBill } from "@/lib/offline/operationalProjection";
import { extractDrawerMovements, offlineLegCashUsd } from "@/lib/offline/drawerProjection";
import { buildOfflineDrawerView } from "@/lib/pos/offlineDrawer";
import { foldBill } from "@/lib/pos/tableBill";
import { pendingDemandFor, planSentLineChange, roundWasRefused, UNSENT_ROUND_REASON } from "@/lib/pos/pendingDemand";
import { splitAttemptOpId, clearSplitAttempt, forgetSplitAttemptMemory } from "@/lib/pos/splitAttempt";
import { canCheckBill, reconcileCheckBill, useCheckBill, withCheckBill } from "@/state/checkBill";
import { __resetCheckBillSyncForTests, checkBillServer, syncCheckBills, type CheckBillServer } from "@/lib/pos/checkBillSync";
import { PosRpcError } from "@/lib/pos/rpc";
import { readSavedRate, singleSavedRate } from "@/lib/pos/savedRate";
import { receiptUsdTotal, sampleReceipt } from "@/lib/receipt";
import { defaultTemplate, normalizeTemplate, toggleBlock, visibleBlocks } from "@/lib/pos/receiptTemplate";
import {
  __resetRoundSlipLedgerForTests,
  autoPrintRoundSlip,
  buildRoundSlipReport,
  claimRoundSlip,
  offlineRoundIdentity,
  reprintRoundSlip,
  roundSlipFromBill,
  type RoundSlip,
  type RoundSlipDeps,
} from "@/lib/pos/roundSlip";
import { useCart } from "@/state/cart";
import { useShift, shiftNet } from "@/state/shift";
import type { BillLine, BillOrder, TableSummary } from "@/types/tables";
import type { ResolvedRoute } from "@/lib/pos/printRouteResolver";
import type { PosAccessContext } from "@/lib/pos/access";

const DSCOPE = { tenantId: "t1", branchId: "b1", cashierUserId: "u1", deviceId: "dev1", terminalId: "term1", shiftId: "sh1" };
const PSCOPE = { tenantId: "t1", branchId: "b1", cashierUserId: "u1", deviceId: "dev1", terminalId: "term1" };
const read = (p: string) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");

beforeEach(async () => {
  await Promise.all([
    localdb.operations.clear(), localdb.entityMap.clear(), localdb.syncHistory.clear(),
    localdb.dineDrafts.clear(), localdb.snapshots.clear(), localdb.posOfflineTxns.clear(),
  ]);
  __resetDrainLockForTests();
  storage.clear();
  useCart.getState().reset();
  useCheckBill.getState().use({ tenantId: null, branchId: null });
  __resetCheckBillSyncForTests();
  forgetSplitAttemptMemory();
  __resetRoundSlipLedgerForTests();
});

const line = (over: Partial<BillLine> = {}): BillLine => ({
  id: "L1", menu_item_id: "11111111-1111-4111-8111-111111111111", name: "Burger", quantity: 2, base_price: 900_000, modifiers_total: 0, final_unit_price: 900_000,
  line_total: 1_800_000, kitchen_note: null, batch_no: 1, modifiers: [], ...over,
});
const order = (lines: BillLine[], over: Partial<BillOrder> = {}): BillOrder => {
  const sub = lines.reduce((s, l) => s + l.line_total, 0);
  return {
    id: "ORD-C", order_number: "261223-0010", status: "sent_to_kitchen", payment_status: "unpaid", pos_entity_version: 5, shift_id: "sh1", branch_id: "b1", tenant_id: "t1",
    subtotal: sub, discount_amount: 0, total_amount: sub, currency: "LBP", exchange_rate: 90_000, created_at: "2026-12-23T08:00:00.000Z", lines, ...over,
  };
};
const row = (over: Partial<TableSummary> = {}): TableSummary => ({
  id: "T1", name: "Table 1", seats: 4, occupied: true, status: "occupied", canonical: true, configured: true, sort_order: 1, orders: 1, order_number: "261223-0010",
  opened_at: "2026-12-23T08:00:00.000Z", total: 1_800_000, collected: 0, outstanding: 1_800_000, currency: "LBP", mixed_currency: false, pos_entity_version: 3, ...over,
});

// ==================================================================== BUG-01

test("BUG-01: more of a sent item becomes one unsent line with the same options, note, removals and price", () => {
  const cheese = { group_id: "g", option_id: "o1", name: "Cheese", price_delta: 50_000, quantity: 1 };
  const sent = line({ kitchen_note: "No onion", modifiers: [cheese], removed_ingredients: ["Onion"] });
  const d = pendingDemandFor(sent, 3)!;
  assert.deepEqual([d.menuItemId, d.quantity, d.basePrice, d.note, d.removedIngredients], [sent.menu_item_id, 3, 900_000, "No onion", ["Onion"]]);
  assert.equal(d.modifiers[0].option_id, "o1");

  const cart = useCart.getState();
  assert.equal(cart.claim({ kind: "table", tableId: "T1" }), true);
  cart.addLine(d);
  cart.addLine(pendingDemandFor(sent, 1)!);
  const lines = useCart.getState().lines;
  assert.equal(lines.length, 1, "pressing + again adds to the same unsent line");
  assert.equal(lines[0].quantity, 4, "only the extra, never the two already sent");
  assert.deepEqual(lines[0].removed_ingredients, ["Onion"]);
  assert.equal(sent.quantity, 2, "the sent line is untouched");

  // The same item with other options stays its own line: the kitchen must not lose the difference.
  useCart.getState().addLine(pendingDemandFor(line(), 1)!);
  assert.equal(useCart.getState().lines.length, 2);
});

test("BUG-01: a line that cannot be re-ordered, and a zero or negative increase, queue nothing", () => {
  assert.equal(pendingDemandFor(line({ menu_item_id: null }), 1), null);
  assert.equal(pendingDemandFor(line(), 0), null);
  assert.equal(pendingDemandFor(line(), -1), null);
});

test("BUG-01: the options dialog separates what was sent from what is new", () => {
  const m = { group_id: "g", option_id: "o1", name: "Cheese", price_delta: 0, quantity: 1 };
  assert.deepEqual(planSentLineChange(line(), { quantity: 5, modifiers: [] }), { kind: "extra", extra: 3 });
  assert.deepEqual(planSentLineChange(line(), { quantity: 1, modifiers: [] }), { kind: "reduce", quantity: 1 });
  assert.deepEqual(planSentLineChange(line(), { quantity: 2, modifiers: [] }), { kind: "none" });
  // Options and quantity together: the edit never carries more than was sent.
  assert.deepEqual(planSentLineChange(line(), { quantity: 5, modifiers: [m] }), { kind: "options", quantity: 2, extra: 3 });
  assert.deepEqual(planSentLineChange(line(), { quantity: 1, modifiers: [m] }), { kind: "options", quantity: 1, extra: 0 });
});

test("BUG-01: an unsent round follows its table through a move or a merge, with its operation id", () => {
  const cart = useCart.getState();
  cart.claim({ kind: "table", tableId: "T1" });
  cart.addLine(pendingDemandFor(line(), 1)!);
  const op = useCart.getState().ensureOpId();
  assert.equal(useCart.getState().rehomeTable(["T9"], "T2"), false, "another table's move leaves it alone");
  assert.equal(useCart.getState().rehomeTable(["T1"], "T2"), true);
  assert.deepEqual(useCart.getState().owner, { kind: "table", tableId: "T2" });
  assert.equal(useCart.getState().clientOpId, op);
  assert.equal(useCart.getState().lines.length, 1);
});

test("BUG-01 offline: the increase captures nothing until Submit; the submitted round holds only the extra and syncs once", async () => {
  await cacheBill("T1", foldBill("T1", [order([line()])]), "t1", "b1", Date.now() - 60_000);
  const cart = useCart.getState();
  cart.claim({ kind: "table", tableId: "T1" });
  cart.addLine(pendingDemandFor(line(), 1)!);
  assert.equal((await listOperations()).length, 0, "adding is not sending");

  const draft = await openTableOffline({ scope: DSCOPE, tableId: "T1", tableName: "Table 1", seats: 4, currency: "LBP", baseOrderVersion: 3, canonicalOrderId: "ORD-C" });
  await stageUnsentDraftLines(draft.local_session_id, useCart.getState().lines.map(draftLineFromCart));
  assert.equal((await listOperations()).filter((o) => o.operation_type === "dinein_send_round").length, 0, "staged is still not sent");
  const sent = await sendRoundOffline(draft.local_session_id);
  assert.equal(sent.rounds.length, 1);

  const bill = await getOperationalTableBill(PSCOPE, row());
  const round = bill.bill.orders.flatMap((o) => o.lines).filter((l) => l.batch_no === 2);
  assert.deepEqual(round.map((l) => [l.name, l.quantity]), [["Burger", 1]], "Round 2 = one extra burger");
  assert.equal(bill.gross, 2_700_000);

  const rounds: Record<string, unknown>[] = [];
  const deps = {
    submitRound: async (p: Record<string, unknown>) => { rounds.push(p); return { order_id: "ORD-C", order_number: "261223-0010", batch_no: 2, appended: true, idempotent: false }; },
    openTable: async () => ({ table_id: "T1", pos_entity_version: 4 }),
    orderItemMap: async () => [],
    isTransport: (e: unknown) => e instanceof TypeError,
    hasSession: async () => true,
  } as unknown as PosTxnSyncDeps;
  const ctx = { ...PSCOPE, online: true };
  await drainOffline(ctx, "reconnect", deps);
  await drainOffline(ctx, "reconnect", deps);
  assert.equal(rounds.length, 1, "reconnecting twice submits the round once");
  const items = (rounds[0].items ?? (rounds[0].payload as { items?: unknown[] } | undefined)?.items) as { quantity: number }[];
  assert.deepEqual(items.map((i) => i.quantity), [1]);
});

test("BUG-01: no online path sends an increase through the line edit", () => {
  const ws = read("src/screens/pos/DineInWorkspace.tsx");
  const commit = ws.slice(ws.indexOf("await queueExtra(line, newQuantity - line.quantity);") - 900, ws.indexOf("await queueExtra(line, newQuantity - line.quantity);"));
  assert.doesNotMatch(commit, /editOrderLine\(|editSentLine\(/, "the increase leaves before any server edit");
  assert.match(ws, /if \(change\.kind === "extra"\) return void queueExtra\(line, change\.extra\);/);
});

// ==================================================================== BUG-02

test("BUG-01: a round nobody answered is retried as that same round; an extra added since waits as the next one", () => {
  const c = () => useCart.getState();
  c().claim({ kind: "table", tableId: "T1" });
  c().addLine(pendingDemandFor(line(), 2)!);
  const id = c().ensureOpId();
  assert.deepEqual([c().beginRound(id).length, c().roundChanged()], [1, false], "the first try");
  // The answer is lost. The cashier adds one more and another item, then presses Submit again.
  c().addLine(pendingDemandFor(line(), 1)!);
  c().addLine(pendingDemandFor(line({ menu_item_id: "22222222-2222-4222-8222-222222222222", name: "Fries" }), 1)!);
  assert.equal(c().ensureOpId(), id);
  const again = c().beginRound(id);
  assert.deepEqual(again.map((l) => [l.name, l.quantity]), [["Burger", 2]], "Breadee would answer with the first round, so only that is sent");
  assert.equal(c().roundChanged(), false, "additions wait by themselves, nothing to warn about");
  assert.equal(c().completeRound(again), 2);
  assert.deepEqual(c().lines.map((l) => [l.name, l.quantity]), [["Burger", 1], ["Fries", 1]], "nothing is lost and nothing is sent twice");
  assert.notEqual(c().clientOpId, id, "the next round is a new operation");
  assert.deepEqual([c().owner, c().attempt], [{ kind: "table", tableId: "T1" }, null]);
  // An ordinary round leaves an empty buffer, as before.
  assert.equal(c().completeRound(c().beginRound(c().ensureOpId())), 0);
  assert.deepEqual([c().lines, c().owner, c().clientOpId, c().attempt], [[], null, null, null]);
});

test("BUG-01: the id of an unanswered round never reaches another table or another round", () => {
  const c = () => useCart.getState();
  c().claim({ kind: "table", tableId: "T1" });
  const key = c().addLine(pendingDemandFor(line(), 2)!);
  const id = c().ensureOpId();
  c().beginRound(id);
  c().removeLine(key);
  c().undoRemove();
  assert.deepEqual([c().beginRound(id).length, c().roundChanged()], [1, false], "an undo on the same table is still that round");
  c().removeLine(key);
  assert.equal(c().claim({ kind: "table", tableId: "T2" }), true);
  assert.deepEqual([c().attempt, c().clientOpId, c().lastRemoved], [null, null, null]);
  c().addLine(pendingDemandFor(line(), 1)!);
  assert.notEqual(c().ensureOpId(), id);
});

test("BUG-01: the id a takeaway or delivery order left behind never reaches a table round", () => {
  const c = () => useCart.getState();
  for (const owner of [{ kind: "takeaway" }, { kind: "delivery", customerId: "C1" }] as const) {
    c().reset();
    c().claim(owner);
    const key = c().addLine(pendingDemandFor(line(), 1)!);
    const id = c().ensureOpId();
    c().removeLine(key);
    c().claim(owner);
    assert.equal(c().clientOpId, id, "the same order keeps its id, as in 1.0.43");
    c().claim({ kind: "table", tableId: "T5" });
    c().addLine(pendingDemandFor(line(), 1)!);
    assert.notEqual(c().ensureOpId(), id);
  }
});

test("BUG-01: a retry is always the round as first sent; what changed since is said, what was added since waits", () => {
  const c = () => useCart.getState();
  c().claim({ kind: "table", tableId: "T1" });
  const burger = c().addLine(pendingDemandFor(line(), 3)!);
  const id = c().ensureOpId();
  c().beginRound(id);
  c().setQuantity(burger, 1);
  c().addLine(pendingDemandFor(line({ menu_item_id: "22222222-2222-4222-8222-222222222222", name: "Cola" }), 1)!);
  // Sent again and again, whatever became of each try: the same id always carries the same lines.
  for (let i = 0; i < 2; i++) assert.deepEqual(c().beginRound(id).map((l) => [l.name, l.quantity]), [["Burger", 3]]);
  assert.equal(c().roundChanged(), true, "the cashier is told that the smaller quantity did not go");
  assert.equal(c().completeRound(c().beginRound(id)), 1);
  assert.deepEqual(c().lines.map((l) => [l.name, l.quantity]), [["Cola", 1]], "the cola waits once, under a new id");
  assert.equal(c().roundChanged(), false);
  // A changed note or a removed line counts too.
  for (const change of [(k: string) => c().setNote(k, "no nuts"), (k: string) => c().removeLine(k)]) {
    c().reset();
    c().claim({ kind: "table", tableId: "T1" });
    const k = c().addLine(pendingDemandFor(line(), 1)!);
    c().addLine(pendingDemandFor(line({ menu_item_id: "22222222-2222-4222-8222-222222222222", name: "Cola" }), 1)!);
    c().beginRound(c().ensureOpId());
    change(k);
    assert.equal(c().roundChanged(), true);
  }
  // Both ways of sending say so, and read it before the buffer is cleared.
  const ws = read("src/screens/pos/DineInWorkspace.tsx");
  const send = ws.slice(ws.indexOf("const sendRound = useCallback"), ws.indexOf("const readTableState"));
  assert.equal(send.match(/const changed = useCart\.getState\(\)\.roundChanged\(\);[\s\S]*?completeRound\(submitted\)[\s\S]*?kept\(waiting, changed\);/g)?.length, 2);
  assert.match(send, /if \(changed\) toast\.push\(\{ tone: "warning"/);
});

test("BUG-01: only an outright refusal frees the round to change; a lost answer never does", () => {
  const err = (status: number | null) => new PosRpcError("pos_submit_order", "x", { status });
  for (const s of [400, 409, 422]) assert.equal(roundWasRefused(err(s)), true, String(s));
  // 404/405 can be passing service states (schema reload, read-only failover): the round may still be kept.
  for (const s of [null, 0, 401, 403, 404, 405, 408, 429, 500, 503]) assert.equal(roundWasRefused(err(s)), false, String(s));
  assert.equal(roundWasRefused(new TypeError("Failed to fetch")), false);
  const c = () => useCart.getState();
  c().claim({ kind: "table", tableId: "T1" });
  c().addLine(pendingDemandFor(line(), 2)!);
  const id = c().ensureOpId();
  c().beginRound(id);
  c().roundRefused();
  c().addLine(pendingDemandFor(line(), 1)!);
  assert.equal(c().beginRound(id)[0].quantity, 3);
});

test("BUG-01 offline: a round whose online answer was lost is never captured offline; an ordinary offline round still is, once", async () => {
  // The guard: with an unanswered attempt the offline branch stops before it creates any session, round or ticket.
  const ws = read("src/screens/pos/DineInWorkspace.tsx");
  const offline = ws.slice(ws.indexOf("if (offlineCapture && input.offlineScope) {"), ws.indexOf("const before: TableBill"));
  const gate = offline.indexOf("if (useCart.getState().attempt) {");
  assert.ok(gate > 0 && gate < offline.indexOf("offlineSessionForSelected()") && gate < offline.indexOf("sendRoundOffline("), "refused before anything is captured");
  assert.match(offline.slice(gate, offline.indexOf("return;", gate)), /no answer came back[\s\S]*never sent twice/);
  assert.equal(offline.includes("unansweredOpId"), false, "nothing is captured under the online id any more");

  // What the guard keys on: an attempt exists exactly while an online try has no answer.
  const c = () => useCart.getState();
  c().claim({ kind: "table", tableId: "T1" });
  c().addLine(pendingDemandFor(line(), 2)!);
  assert.equal(c().attempt, null, "nothing tried yet: an offline round may be captured");
  const id = c().ensureOpId();
  c().beginRound(id);
  assert.notEqual(c().attempt, null, "tried online, no answer: kept here, not captured");
  c().completeRound(c().attempt!.lines);
  assert.equal(c().attempt, null, "answered: the next round may be captured offline again");

  // An ordinary offline round is captured once, under its own id.
  c().claim({ kind: "table", tableId: "T1" });
  c().addLine(pendingDemandFor(line(), 1)!);
  const draft = await openTableOffline({ scope: DSCOPE, tableId: "T1", tableName: "Table 1", seats: 4, currency: "LBP", canonicalOrderId: "ORD-C" });
  await stageUnsentDraftLines(draft.local_session_id, c().lines.map(draftLineFromCart));
  await sendRoundOffline(draft.local_session_id, {});
  const rounds = (await listOperations()).filter((o) => o.operation_type === "dinein_send_round");
  assert.equal(rounds.length, 1);
  assert.notEqual(rounds[0].client_op_id, id);
});

test("BUG-01: an extra that still waits is never left out of a payment - Pay, On Account, Split and Check Bill all wait", () => {
  assert.equal(UNSENT_ROUND_REASON, "Submit or discard the unsent round first.");
  const ws = read("src/screens/pos/DineInWorkspace.tsx");
  const part = (a: string, b: string) => ws.slice(ws.indexOf(a), ws.indexOf(b, ws.indexOf(a)));
  for (const p of [part("const payGate: Gate", "const select ="), part("const splitGate =", "const projectionSplit"), part("const settledRound =", "return {"), part("const checkBillGate", "const toggleCheckBill")])
    assert.match(p, /hasUnsentRound[^\n]*UNSENT_ROUND_REASON/);
  assert.match(part("const confirmTableOnAccount", "tableOnAccountOffline({"), /!payGate\.allowed\) return/);
  assert.match(part("const sendRound = useCallback(", "const queueExtra"), /if \(useCart\.getState\(\)\.attempt\) \{/);
});

const attempt = (over: Record<string, unknown> = {}) => ({
  orderId: "ORD-C", expectedVersion: 5, method: "cash", currency: "LBP",
  allocations: [{ order_item_id: "A", quantity: 1 }, { order_item_id: "B", quantity: 2 }], ...over,
});
const SC = { tenantId: "t1", branchId: "b1" };

test("BUG-02: a retry of the same split sends the same operation id, also after a restart; a different payment never does", () => {
  const id = splitAttemptOpId(SC, attempt());
  assert.equal(splitAttemptOpId(SC, attempt()), id);
  forgetSplitAttemptMemory(); // restart: only what was saved is left
  assert.equal(splitAttemptOpId(SC, attempt({ allocations: [{ order_item_id: "B", quantity: "2" }, { order_item_id: "A", quantity: 1 }] })), id);
  for (const other of [{ method: "card" }, { expectedVersion: 6 }, { currency: "USD" }, { allocations: [{ order_item_id: "A", quantity: 1 }] }]) {
    forgetSplitAttemptMemory();
    storage.clear();
    const first = splitAttemptOpId(SC, attempt());
    assert.notEqual(splitAttemptOpId(SC, attempt(other)), first, JSON.stringify(other));
  }
});

test("BUG-02: after a confirmed split the next one is a new payment, and blocked storage never stops a payment", () => {
  const id = splitAttemptOpId(SC, attempt());
  clearSplitAttempt(SC, "ORD-C");
  assert.notEqual(splitAttemptOpId(SC, attempt()), id);
  const broken = { getItem: () => { throw new Error("no"); }, setItem: () => { throw new Error("no"); }, removeItem: () => { throw new Error("no"); } };
  forgetSplitAttemptMemory();
  const a = splitAttemptOpId(SC, attempt(), { storage: broken });
  assert.equal(splitAttemptOpId(SC, attempt(), { storage: broken }), a);
});

test("BUG-02: overlapping drawer reads - the newest read wins, an older answer arriving late never puts the old cash back", async () => {
  const before = { ...shiftNet };
  try {
    useShift.setState({ shift: { id: "sh1", opened_at: "2026-12-23T07:00:00Z" } as never, cashBox: null, pendingLocalId: null });
    const answers: ((v: unknown) => void)[] = [];
    shiftNet.getCashBox = (() => new Promise((r) => answers.push(r))) as never;
    const slow = useShift.getState().refreshCashBox();
    const fresh = useShift.getState().refreshCashBox();
    answers[1]({ expected_cash_usd: 60 });
    await fresh;
    assert.equal((useShift.getState().cashBox as unknown as { expected_cash_usd: number }).expected_cash_usd, 60);
    answers[0]({ expected_cash_usd: 40 });
    await slow;
    assert.equal((useShift.getState().cashBox as unknown as { expected_cash_usd: number }).expected_cash_usd, 60);
  } finally {
    Object.assign(shiftNet, before);
    useShift.setState({ shift: null, cashBox: null });
  }
});

test("BUG-02 offline: consecutive cash and card legs - cash counts once, card never enters the drawer, a synced leg is not added to the server's figure", async () => {
  await cacheBill("T1", foldBill("T1", [order([line()])]), "t1", "b1", Date.now() - 60_000);
  const lines = [line()];
  const leg = async (method: string) => {
    const allocations = [{ order_item_id: "L1", quantity: 1 }];
    const r = await splitOperationalBillOffline({
      scope: DSCOPE, orderId: "ORD-C", orderLocal: null, allocations, method, currency: "LBP", tableName: "Table 1", orderNumber: "261223-0010",
      dependencyIds: [], tableId: "T1", cashAmountUsd: offlineLegCashUsd(lines, allocations, method, "LBP", 90_000),
    } as never);
    assert.equal(r.ok, true);
  };
  await leg("cash");
  const scope = { tenantId: "t1", branchId: "b1", cashierUserId: "u1", deviceId: "dev1", terminalId: "term1" };
  const cash = async () => extractDrawerMovements((await listOperations()) as OfflineOperation[], scope);
  assert.deepEqual((await cash()).movements.map((m) => [m.method, m.amountUsd]), [["cash", 10]]);
  await leg("card");
  const all = await cash();
  assert.deepEqual(all.movements.map((m) => [m.method, m.amountUsd]), [["cash", 10]], "the card leg adds no cash");
  assert.equal(all.unknownAmountCount, 0);

  const ops = (await listOperations()) as OfflineOperation[];
  const base = { ops, scope, openingFloatUsd: 0, shiftOpenedAtMs: 0, usdRate: 90_000 };
  assert.equal(buildOfflineDrawerView({ ...base, server: null }).projectedUsd, 10);
  // The server's own figure, read after the leg reached it, already contains it.
  const later = buildOfflineDrawerView({ ...base, server: { expectedCashUsd: 50, fetchedAtMs: Date.now() + 1000 } as never });
  assert.equal(later.projectedUsd, 50);
});

test("BUG-02: the online split re-reads the drawer on success and on an unclear answer, and never adds to it", () => {
  const ws = read("src/screens/pos/DineInWorkspace.tsx");
  const pay = ws.slice(ws.indexOf("const paySplit = useCallback("), ws.indexOf("type ReasonPrompt ="));
  assert.match(pay, /if \(!st \|\| splitInFlight\.current\) return;\s*splitInFlight\.current = true;/, "a double press is one payment");
  const online = pay.slice(pay.indexOf("const result = await settleSplit("));
  assert.equal((online.match(/rereadDrawer\(\);/g) ?? []).length, 2);
  assert.doesNotMatch(pay, /setState\(\{ cashBox|expected_cash/);
  assert.equal((pay.match(/await settleSplit\(/g) ?? []).length, 1, "one server payment call");
});

// ================================================================= FEATURE-01

test("FEATURE-01: Check Bill marks an occupied table, survives navigation and restart, and is scoped to tenant + branch", () => {
  const s = () => useCheckBill.getState();
  s().use(SC);
  s().mark(row());
  assert.equal(withCheckBill([row(), row({ id: "T2" })], s().marks, null).filter((t) => t.check_bill).length, 1);
  s().use({ tenantId: "t1", branchId: "b2" });
  assert.deepEqual(s().marks, {}, "another branch never sees it");
  s().use({ tenantId: "t2", branchId: "b1" });
  assert.deepEqual(s().marks, {}, "another tenant never sees it");
  s().use(SC);
  s().reconcile([row()]);
  assert.ok(s().marks.T1, "back after a restart, once the same bill is on the floor");
});

test("FEATURE-01: free, mixed-currency and missing tables cannot be marked", () => {
  assert.equal(canCheckBill(row({ orders: 0 })), false);
  assert.equal(canCheckBill(row({ mixed_currency: true })), false);
  assert.equal(canCheckBill(null), false);
  useCheckBill.getState().use(SC);
  useCheckBill.getState().mark(row({ orders: 0 }));
  assert.deepEqual(useCheckBill.getState().marks, {});
});

test("FEATURE-01: an unsent item turns the table red at once; settling, a new bill or added items end the mark", () => {
  const marks = { T1: { orderNumber: "261223-0010", openedAt: null, total: 1_800_000 } };
  assert.equal(withCheckBill([row()], marks, "T1")[0].check_bill, undefined, "pending items on this table");
  const w = new Set(["T1"]);
  assert.deepEqual(reconcileCheckBill(marks, [row({ orders: 0, order_number: null, total: null })], w), {}, "settled and free");
  assert.deepEqual(reconcileCheckBill(marks, [row({ order_number: "261223-0099" })], w), {}, "the next customer's bill");
  assert.deepEqual(reconcileCheckBill(marks, [row({ total: 2_700_000 })], w), {}, "added to from another terminal");
  assert.equal(reconcileCheckBill(marks, [row({ total: 900_000 })], w).T1.total, 900_000, "a reduction keeps it");
  // Restarted with a device-only bill that now has a number: cannot be shown to be the same bill.
  assert.deepEqual(reconcileCheckBill({ T1: { orderNumber: null, openedAt: null, total: 1 } }, [row({ total: 1 })], new Set()), {});
});

test("FEATURE-01: the mark follows the bill when it moves, online by its number and offline by the move itself", () => {
  const marks = { T1: { orderNumber: "261223-0010", openedAt: null, total: 1_800_000 } };
  const moved = reconcileCheckBill(marks, [row({ orders: 0, order_number: null }), row({ id: "T2" })], new Set(["T1"]));
  assert.deepEqual(Object.keys(moved), ["T2"]);
  useCheckBill.getState().use(SC);
  useCheckBill.getState().mark(row());
  useCheckBill.getState().move("T1", "T3");
  assert.deepEqual(Object.keys(useCheckBill.getState().marks), ["T3"]);
});

test("FEATURE-01: Check Bill has no way to reach money, rounds, printing or the server", () => {
  const store = read("src/state/checkBill.ts").replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.deepEqual([...store.matchAll(/^import .* from "(.*)";$/gm)].map((m) => m[1]).sort(), ["@/types/tables", "zustand"]);
  assert.doesNotMatch(store, /rpc|fetch\(|supabase|submit|settle/i);
});

// --- shared by the terminals of one unit. The server's own rules are proved against a real PostgreSQL with the
// migration (Breadee repository, supabase/tests/pos-check-bill); here a small stand-in answers.

const cb = () => useCheckBill.getState();
const orange = (rows = [row()]) => withCheckBill(rows, cb().marks, null).filter((t) => t.check_bill).map((t) => t.id);
/** Another till: it has none of this one's storage. */
const otherTill = () => { storage.clear(); cb().use({ tenantId: null, branchId: null }); cb().use(SC); };
const restart = () => { cb().use({ tenantId: null, branchId: null }); cb().use(SC); };
function backend(over: Partial<CheckBillServer> = {}) {
  const on = new Map<string, { table_id: string; order_number: string; opened_at: string | null; total: number | null }>();
  const heard: { n: string; on: boolean; own: boolean; age: number }[] = [];
  const api: CheckBillServer = {
    set: async (_b, a, age) => {
      heard.push({ n: a.orderNumber, on: a.on, own: a.own, age });
      if (a.on) on.set(a.orderNumber, { table_id: "T1", order_number: a.orderNumber, opened_at: a.openedAt, total: a.total });
      else on.delete(a.orderNumber);
    },
    state: async () => [...on.values()],
    ...over,
  };
  const sync = (rows = [row()], busy: string[] = []) => syncCheckBills(() => ({ branchId: "b1", rows, busy: new Set(busy) }), api);
  return { on, heard, sync };
}

test("FEATURE-01 shared: orange on one till is orange on the other, and red again everywhere when an item is added", async () => {
  const be = backend();
  cb().use(SC);
  cb().mark(row());
  assert.equal(await be.sync(), false);
  assert.deepEqual(cb().outbox, {}, "told once, nothing left to send");
  assert.deepEqual(orange(), ["T1"]);
  otherTill();
  assert.deepEqual(orange(), []);
  await be.sync();
  assert.deepEqual(orange(), ["T1"], "the other till shows it");
  cb().reconcile([row()]);
  assert.deepEqual(orange(), ["T1"], "and keeps it through a floor reload");
  cb().clear("T1"); // what an unsent item on this till does
  await be.sync();
  assert.deepEqual([...be.on], [], "the server knows");
  assert.deepEqual(be.heard.map((h) => h.on), [true, false]);
});

test("FEATURE-01 shared: a bill the server no longer names is red here, and the floor is read again once", async () => {
  const be = backend();
  cb().use(SC);
  cb().mark(row());
  await be.sync();
  be.on.clear(); // settled, added to, or taken back on another till
  assert.equal(await be.sync(), true, "the floor on screen is behind");
  assert.deepEqual(orange(), []);
  assert.equal(await be.sync(), false);
  // Marked on a table this floor does not show there yet: one re-read, never a loop.
  be.on.set("261223-0010", { table_id: "T9", order_number: "261223-0010", opened_at: null, total: 1_800_000 });
  assert.equal(await be.sync(), true);
  assert.equal(await be.sync(), false);
});

test("FEATURE-01 shared: offline it works alone, survives a restart, and is told with its real age on reconnect", async () => {
  let up = false;
  const be = backend();
  const down: CheckBillServer = { set: async () => { throw new Error("Failed to fetch"); }, state: async () => { throw new Error("Failed to fetch"); } };
  const run = () => (up ? be.sync() : syncCheckBills(() => ({ branchId: "b1", rows: [row()], busy: new Set<string>() }), down));
  cb().use(SC);
  cb().mark(row());
  await run();
  assert.deepEqual(orange(), ["T1"]);
  restart();
  cb().reconcile([row()]);
  assert.deepEqual(orange(), ["T1"], "after a restart, still offline");
  const kept = cb().outbox["261223-0010"];
  useCheckBill.setState({ outbox: { "261223-0010": { ...kept, at: kept.at - 60_000 } } });
  up = true;
  await run();
  assert.equal(be.heard.length, 1);
  assert.ok(be.heard[0].age >= 60_000 && be.heard[0].age < 90_000, "the server can tell it is an old wish");
  // Only the LAST wish about a bill is ever sent.
  cb().clear("T1"); cb().mark(row()); cb().clear("T1");
  await run();
  assert.deepEqual(be.heard.map((h) => h.on), [true, false]);
});

test("FEATURE-01 shared: a wish waits for this till's own unsent round, and a bill opened offline is told once it has a number", async () => {
  const be = backend();
  cb().use(SC);
  cb().mark(row());
  await be.sync([row()], ["T1"]);
  assert.equal(be.heard.length, 0, "not before the round is in");
  assert.deepEqual(orange(), ["T1"], "and the mark here is not lost meanwhile");
  await be.sync();
  assert.deepEqual(be.heard.map((h) => [h.on, h.own]), [[true, true]]);

  otherTill();
  const fresh = backend();
  cb().mark(row({ order_number: null, opened_at: null }));
  assert.deepEqual(cb().outbox, {}, "nothing to name yet");
  cb().reconcile([row({ order_number: null, opened_at: null })]);
  cb().reconcile([row({ order_number: "261223-0044" })]);
  await fresh.sync([row({ order_number: "261223-0044" })]);
  assert.deepEqual(fresh.heard.map((h) => [h.n, h.on, h.own]), [["261223-0044", true, true]]);
});

test("FEATURE-01 shared: this till's own unsent round is never painted orange by an older mark", async () => {
  const be = backend();
  be.on.set("261223-0010", { table_id: "T1", order_number: "261223-0010", opened_at: null, total: 1_800_000 });
  cb().use(SC);
  await be.sync([row({ total: 2_700_000 })], ["T1"]);
  assert.deepEqual(cb().marks, {});
});

test("FEATURE-01 shared: a Breadee server without the functions leaves it working on this till, and is not asked every time", async () => {
  let asked = 0;
  const gone = async () => { asked += 1; throw new PosRpcError("pos_check_bill_set", "Could not find the function", { status: 404, code: "PGRST202" }); };
  const old: CheckBillServer = { set: gone, state: gone };
  cb().use(SC);
  cb().mark(row());
  for (let i = 0; i < 3; i += 1) assert.equal(await syncCheckBills(() => ({ branchId: "b1", rows: [row()], busy: new Set() }), old), false);
  assert.equal(asked, 1);
  assert.deepEqual(orange(), ["T1"]);
});

test("FEATURE-01 shared: a refused wish is dropped, not repeated; a change of branch mid-way changes nothing here", async () => {
  let asked = 0;
  const no: CheckBillServer = { set: async () => { asked += 1; throw new PosRpcError("pos_check_bill_set", "no", { status: 403, code: "42501" }); }, state: async () => [] };
  cb().use(SC);
  cb().mark(row());
  const input = () => ({ branchId: "b1", rows: [row()], busy: new Set<string>() });
  await syncCheckBills(input, no);
  await syncCheckBills(input, no);
  assert.equal(asked, 1);
  assert.deepEqual(orange(), []);
  const slow: CheckBillServer = { set: async () => undefined, state: async () => { cb().use({ tenantId: "t1", branchId: "b2" }); return [{ table_id: "T1", order_number: "261223-0010", opened_at: null, total: 1 }]; } };
  assert.equal(await syncCheckBills(input, slow), false);
  assert.deepEqual(cb().marks, {}, "branch b2 never receives an answer about b1");
  assert.equal(await syncCheckBills(input, slow), false);
});

test("FEATURE-01 shared: an undo made while the request is still travelling is never told as older than it", async () => {
  cb().use(SC);
  const ages: Array<[boolean, number]> = [];
  const api: CheckBillServer = {
    set: async (_b, a, age) => {
      ages.push([a.on, age]);
      if (a.on) { cb().mark(row(), false); cb().clear("T1"); await new Promise((r) => setTimeout(r, 60)); }
    },
    state: async () => [],
  };
  cb().mark(row(), false);
  await syncCheckBills(() => ({ branchId: "b1", rows: [row()], busy: new Set() }), api);
  await syncCheckBills(() => ({ branchId: "b1", rows: [row()], busy: new Set() }), api);
  assert.deepEqual(ages.map(([on]) => on), [true, false]);
  assert.ok(ages[1][1] < 30, `told as ${ages[1][1]} ms old, after the first call took 60 ms`);
});

test("FEATURE-01 shared: the only two calls it can make, with the bill it is about", async () => {
  const calls: [string, Record<string, unknown>][] = [];
  const api = checkBillServer({ rpc: async (name: string, args: Record<string, unknown>) => { calls.push([name, args]); return { data: name.endsWith("state") ? { marks: [] } : { ok: true }, error: null }; } });
  cb().use(SC);
  cb().mark(row());
  await syncCheckBills(() => ({ branchId: "b1", rows: [row()], busy: new Set() }), api);
  assert.deepEqual(calls.map((c) => c[0]), ["pos_check_bill_set", "pos_check_bill_state"]);
  const p = calls[0][1].p_payload as Record<string, unknown>;
  assert.deepEqual({ ...p, age_ms: 0 }, { branch_id: "b1", order_number: "261223-0010", opened_at: "2026-12-23T08:00:00.000Z", total: 1_800_000, on: true, own_work: false, age_ms: 0 });
  const src = read("src/lib/pos/checkBillSync.ts");
  assert.deepEqual([...new Set([...src.matchAll(/"(pos_\w+|[a-z]+_rpc)"/g)].map((m) => m[1]))].sort(), ["pos_check_bill_set", "pos_check_bill_state"]);
});

// ================================================================= FEATURE-02

const access = (over: Record<string, boolean> = {}) =>
  ({ membership: { role: "cashier", status: "active" }, permissions: { "pos.access": true, "pos.print_receipts": true, ...over }, features: { pos: true, "pos.printing": true } }) as unknown as PosAccessContext;
const slip = (over: Partial<RoundSlip> = {}): RoundSlip => ({
  orderRef: "261223-0010", tableName: "Table 1", round: "2", at: "23/12/2026 16:00", staffName: "Ali", businessName: "Classic", branchName: "Main",
  lines: [{ name: "Burger", qty: 2, modifiers: [{ name: "Cheese", quantity: 2 }], note: "No onion" }], ...over,
});
const ROUTE = {
  resolved: true, route_id: "r", printer_id: "p1", printer_name: "Cashier", printer_type: "cashier", connection_type: "system", system_printer_name: "XP-80",
  paper_width: "80mm", custom_paper_width: null, copies: 1, print_purpose: "receipt", matched_order_source: "dine_in", used_default: false,
} as ResolvedRoute;
function printer(over: RoundSlipDeps = {}) {
  const printed: { printerName: string; paperWidth: string; report: ReturnType<typeof buildRoundSlipReport> }[] = [];
  const deps: RoundSlipDeps = {
    native: () => true,
    installed: async () => [{ name: "XP-80", is_default: true, status: "ready" } as never],
    route: async () => ROUTE,
    silenced: () => false,
    storage,
    print: (async (a: never) => { printed.push(a); return { ok: true, value: { copies_accepted: 1, printer_name: "XP-80" } }; }) as never,
    ...over,
  };
  return { printed, deps };
}
const job = (roundId: string, s = slip(), a = access()) => ({ roundId, scope: SC, access: a, slip: s });
const textOf = (r: ReturnType<typeof buildRoundSlipReport>) => [r.title, ...r.lines.flatMap((l) => [l.label, l.value ?? ""])].join("\n");

test("FEATURE-02: the slip names order, table, round, items, options and notes, says it is not a receipt, and shows no money", () => {
  const text = textOf(buildRoundSlipReport(slip()));
  for (const want of ["ROUND SLIP", "#261223-0010", "Table 1", "2x Burger", "+ 2 x Cheese", "Note: No onion", "NOT A PAYMENT RECEIPT", "Classic", "Main"]) assert.ok(text.includes(want), want);
  assert.doesNotMatch(text, /total|paid|\$|USD|LBP|900/i);
  assert.equal(buildRoundSlipReport(slip()).cutClearance, true);
});

test("FEATURE-02: long names and notes print in full within the printer's 200 character limit", () => {
  const note = "word ".repeat(120).trim() + " " + "x".repeat(300);
  const r = buildRoundSlipReport(slip({ lines: [{ name: "م".repeat(250), qty: 1, modifiers: [], note }] }));
  for (const l of r.lines) assert.ok(Array.from(l.label).length <= 200 && Array.from(l.value ?? "").length <= 200);
  const joined = r.lines.map((l) => l.label.trim()).join("").replace(/\s/g, "");
  assert.ok(joined.includes("م".repeat(250)) && joined.includes("x".repeat(300)));
  assert.equal((r.lines.map((l) => l.label).join(" ").match(/word/g) ?? []).length, 120);
});

test("FEATURE-02: one automatic slip per round - a retry, a double click, a replay and a restart print nothing more", async () => {
  const { printed, deps } = printer();
  const [a, b] = await Promise.all([autoPrintRoundSlip(job("op-1"), deps), autoPrintRoundSlip(job("op-1"), deps)]);
  assert.deepEqual([a.kind, b.kind].sort(), ["sent", "skipped"]);
  __resetRoundSlipLedgerForTests(); // restart
  assert.equal((await autoPrintRoundSlip(job("op-1"), deps)).kind, "skipped");
  assert.equal(printed.length, 1);
  assert.equal((await autoPrintRoundSlip(job("op-2"), deps)).kind, "sent", "the next round has its own");
  assert.equal(printed.length, 2);
  assert.equal(printed[0].printerName, "XP-80");
});

test("FEATURE-02: other automatic prints cannot swallow a slip, and it never takes their latch", () => {
  const src = read("src/lib/pos/roundSlip.ts").replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(src, /autoPrintLatch|submitOrder|settle|callPosRpc|operationLog/);
});

test("FEATURE-02: a printer failure is reported, never thrown, not retried by itself, and an intentional reprint works", async () => {
  const bad = printer({ print: (async () => ({ ok: false, error: { message: "Out of paper" } })) as never });
  const r = await autoPrintRoundSlip(job("op-3"), bad.deps);
  assert.equal(r.kind, "failed");
  assert.match(r.kind === "failed" ? r.message : "", /Out of paper/);
  const good = printer();
  assert.equal((await autoPrintRoundSlip(job("op-3"), good.deps)).kind, "skipped");
  for (let i = 0; i < 2; i++) assert.equal((await reprintRoundSlip({ scope: SC, access: access(), slip: slip() }, good.deps)).kind, "sent");
  assert.equal(good.printed.length, 2);
  assert.match(good.printed[0].report.title, /REPRINT/);
  const thrown = printer({ print: (async () => { throw new Error("spooler gone"); }) as never });
  assert.deepEqual(await autoPrintRoundSlip(job("op-4"), thrown.deps), { kind: "failed", message: "spooler gone" });
});

test("FEATURE-02: permission, the printer's own switch and a missing route are respected", async () => {
  const p = printer();
  assert.equal((await autoPrintRoundSlip(job("a", slip(), access({ "pos.print_receipts": false })), p.deps)).kind, "skipped");
  assert.equal((await autoPrintRoundSlip(job("b"), { ...p.deps, silenced: () => true })).kind, "skipped");
  assert.equal((await reprintRoundSlip({ scope: SC, access: access(), slip: slip() }, { ...p.deps, silenced: () => true })).kind, "sent", "asked for by hand");
  p.printed.length = 0;
  const none = { ...p.deps, route: async () => null };
  assert.equal((await autoPrintRoundSlip(job("c"), none)).kind, "failed", "said once");
  assert.equal((await autoPrintRoundSlip(job("d"), none)).kind, "skipped", "not on every round");
  assert.equal(p.printed.length, 0);
  // A round nobody could print kept its automatic attempt.
  assert.equal(claimRoundSlip(SC, "c", storage), true);
});

test("FEATURE-02: an offline round is numbered after Breadee's rounds, on the order's own number, and only holds that round", async () => {
  await cacheBill("T1", foldBill("T1", [order([line()])]), "t1", "b1", Date.now() - 60_000);
  useCart.getState().claim({ kind: "table", tableId: "T1" });
  useCart.getState().addLine(pendingDemandFor(line({ name: "Fries", menu_item_id: "22222222-2222-4222-8222-222222222222" }), 3)!);
  const draft = await openTableOffline({ scope: DSCOPE, tableId: "T1", tableName: "Table 1", seats: 4, currency: "LBP", baseOrderVersion: 3, canonicalOrderId: "ORD-C" });
  await stageUnsentDraftLines(draft.local_session_id, useCart.getState().lines.map(draftLineFromCart));
  const updated = await sendRoundOffline(draft.local_session_id);
  const round = updated.rounds.at(-1)!;
  const bill = (await getOperationalTableBill(PSCOPE, row())).bill;
  const id = offlineRoundIdentity({ bill, lineIds: round.line_ids, sessionId: draft.local_session_id, seq: round.seq });
  assert.deepEqual(id, { orderRef: "261223-0010", round: "2", batchNo: 2 });
  const again = roundSlipFromBill(bill, 2, { at: "", staffName: null, businessName: "", branchName: "", tableName: "Table 1" })!;
  assert.deepEqual(again.lines.map((l) => [l.name, l.qty]), [["Fries", 3]]);
  assert.equal(again.orderRef, "261223-0010");
});

test("FEATURE-02: a bill Breadee does not know yet gets a readable reference, never a raw id, and unknown earlier rounds are said", () => {
  const id = offlineRoundIdentity({ bill: null, lineIds: ["x"], sessionId: "1a2b3c4d-aaaa-4aaa-8aaa-aaaaaaaaaaaa", seq: 1 });
  assert.deepEqual(id, { orderRef: "OFF-1A2B3C", round: "1 (offline)", batchNo: 1 });
});

test("FEATURE-02: the slip follows a successful submission only, after the kitchen ticket, and syncing never prints one", () => {
  const ws = read("src/screens/pos/DineInWorkspace.tsx");
  const send = ws.slice(ws.indexOf("const sendRound = useCallback("), ws.indexOf("const queueExtra = useCallback("));
  assert.equal((send.match(/input\.onRoundSlip\(/g) ?? []).length, 2);
  assert.equal((ws.match(/input\.onRoundSlip\(/g) ?? []).length, 2, "nowhere else");
  const [offline, online] = send.split("if (!outcome.ok) {");
  assert.ok(offline.indexOf("await sendRoundOffline(") < offline.indexOf("input.onRoundSlip("));
  assert.ok(online.indexOf("input.onKitchenBatch(") < online.indexOf("input.onRoundSlip("));
  for (const f of ["src/lib/offline/orchestrator.ts", "src/lib/offline/syncWorker.ts", "src/lib/offline/handlers.ts"]) assert.doesNotMatch(read(f), /roundSlip/i, f);
});

// ================================================================= FEATURE-03

const receipt = (over: Record<string, unknown> = {}) => ({ ...sampleReceipt("X", "LBP"), total: 1_800_000, savedRate: 90_000, ...over });

test("FEATURE-03: 1,800,000 LBP saved at 90,000 is $20.00; a USD receipt and an unusable rate show nothing", () => {
  assert.equal(receiptUsdTotal(receipt()), 20);
  assert.equal(receiptUsdTotal(receipt({ total: 1_000_000 })), 11.11);
  assert.equal(receiptUsdTotal(receipt({ currency: "USD", total: 20 })), null);
  for (const bad of [null, undefined, 0, -1, NaN, Infinity]) assert.equal(receiptUsdTotal(receipt({ savedRate: bad })), null, String(bad));
});

test("FEATURE-03: the option is labelled exactly, starts OFF, sits under Total, and survives a save and reload", () => {
  const d = defaultTemplate("customer");
  assert.equal(d.blocks.find((b) => b.key === "total_usd")?.show, false);
  assert.ok(!visibleBlocks(d).includes("total_usd"));
  assert.match(read("src/lib/pos/receiptTemplate.ts"), /label: "Show Total in USD"/);
  // A template saved before 1.0.44: still OFF, and placed directly under Total.
  const old = normalizeTemplate("customer", { blocks: [{ key: "items", show: true }, { key: "total", show: true }, { key: "footer", show: true }] });
  const keys = old.blocks.map((b) => b.key);
  assert.equal(keys[keys.indexOf("total") + 1], "total_usd");
  assert.equal(old.blocks.find((b) => b.key === "total_usd")?.show, false);
  const on = normalizeTemplate("customer", JSON.parse(JSON.stringify(toggleBlock(d, "total_usd"))));
  assert.ok(visibleBlocks(on).includes("total_usd"));
  assert.ok(!normalizeTemplate("kitchen", null).blocks.some((b) => b.key === "total_usd"));
});

test("FEATURE-03: the rate is the one saved with the order(s), never a mix and never a guess", async () => {
  assert.equal(singleSavedRate([{ exchange_rate: 90_000 }, { exchange_rate: 90_000 }]), 90_000);
  assert.equal(singleSavedRate([{ exchange_rate: 90_000 }, { exchange_rate: 89_500 }]), null);
  assert.equal(singleSavedRate([{ exchange_rate: 90_000 }, {}]), null);
  assert.equal(singleSavedRate([]), null);
  assert.equal(await readSavedRate("o", { read: async () => ({ exchange_rate: 89_500 }) }), 89_500);
  assert.equal(await readSavedRate("o", { read: async () => { throw new Error("offline"); } }), null);
  assert.equal(await readSavedRate("o", { read: () => new Promise(() => {}), timeoutMs: 5 }), null, "a sale never waits for it");
});
