// Desktop 1.0.44 - a payment-relevant request sent ONLINE whose answer never came back, followed by work OFFLINE.
//
// Breadee may already have that request, and a device offline cannot know. Two independent reviews showed what
// happens when such a request is captured again offline:
//   * a ROUND on a table this device still sees as free: Breadee's first try opened the bill, the offline "open
//     table" then conflicts on sync, the round and every payment behind it park, and the guidance to re-enter the
//     items online would duplicate kitchen demand; meanwhile the bill on this device counts the round twice if a
//     refresh had already brought it in;
//   * a SPLIT payment: the offline leg is a different operation, so Breadee would take a second payment.
// So neither is captured offline. The round stays visibly in the round panel and goes again, under the same id,
// once the connection is back (Breadee answers a repeated id with its first result: once, never twice). A split of
// that bill waits until its answer is known.

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

class MemStorage {
  private m = new Map<string, string>();
  getItem(k: string) { return this.m.has(k) ? (this.m.get(k) as string) : null; }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
  removeItem(k: string) { this.m.delete(k); }
  clear() { this.m.clear(); }
  get length() { return this.m.size; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
}
const storage = new MemStorage();
(globalThis as unknown as { localStorage: MemStorage }).localStorage = storage;

import { useCart } from "@/state/cart";
import { buildRoundPayload } from "@/lib/pos/tableRounds";
import { clearSplitAttempt, forgetSplitAttemptMemory, hasSplitAttempt, splitAttemptOpId } from "@/lib/pos/splitAttempt";
import {
  clearSeenUnansweredRounds,
  clearUnansweredRound,
  forgetUnansweredRoundMemory,
  markUnansweredRound,
  unansweredRoundFor,
} from "@/lib/pos/unansweredRound";

const read = (p: string) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
const ONLINE = { online: true, shiftId: "sh1", branchId: "b1", table: { id: "TBL-9", name: "9" } } as never;
const BURGER = "11111111-1111-4111-8111-111111111111";
const FRIES = "22222222-2222-4222-8222-222222222222";

beforeEach(() => {
  storage.clear();
  forgetSplitAttemptMemory();
  forgetUnansweredRoundMemory();
  useCart.getState().reset();
});

function tryOnline() {
  const cart = useCart.getState();
  cart.claim({ kind: "table", tableId: "TBL-9" });
  cart.addLine({ menuItemId: BURGER, name: "Burger", basePrice: 10 });
  cart.addLine({ menuItemId: FRIES, name: "Fries", basePrice: 4, quantity: 2 });
  const opId = useCart.getState().ensureOpId();
  const submitted = useCart.getState().beginRound(opId);
  return { opId, payload: buildRoundPayload({ ctx: ONLINE, lines: submitted, clientOpId: opId }) };
}

test("a round with no answer back is kept, not captured offline; the retry online is the same operation with the same lines", () => {
  const first = tryOnline();
  // No answer. Offline now: the round must stay in the buffer, unchanged (the UI gate is pinned in the pilot test).
  assert.notEqual(useCart.getState().attempt, null);
  useCart.getState().addLine({ menuItemId: BURGER, name: "Burger", basePrice: 10 }); // the cashier adds one more
  // Back online: Submit round sends exactly the first round under the first id; the addition waits.
  const again = buildRoundPayload({ ctx: ONLINE, lines: useCart.getState().beginRound(first.opId), clientOpId: first.opId });
  assert.equal(again.client_op_id, first.opId);
  assert.deepEqual(again.items.map((i) => [i.name, i.quantity]), [["Burger", 1], ["Fries", 2]]);
  assert.deepEqual(again, first.payload, "byte for byte the request Breadee may already hold");
  const waiting = useCart.getState().completeRound(useCart.getState().attempt!.lines);
  assert.equal(waiting, 1, "the extra burger waits as the next round");
  assert.notEqual(useCart.getState().clientOpId, first.opId);
});

test("online payloads are unchanged by 1.0.44's lost-answer handling: no line ids are sent", () => {
  const { payload } = tryOnline();
  for (const i of payload.items) assert.equal("client_line_id" in i, false);
});

test("an offline split is refused while a split of that bill has no answer; allowed again once it is confirmed", () => {
  const SC = { tenantId: "t1", branchId: "b1" };
  const a = { orderId: "ORD-1", expectedVersion: 4, method: "cash", currency: "LBP", allocations: [{ order_item_id: "IT-1", quantity: 1 }] };
  assert.equal(hasSplitAttempt(SC, "ORD-1"), false);
  splitAttemptOpId(SC, a); // sent online, the answer is lost
  assert.equal(hasSplitAttempt(SC, "ORD-1"), true);
  forgetSplitAttemptMemory(); // a restart
  assert.equal(hasSplitAttempt(SC, "ORD-1"), true, "survives a restart");
  assert.equal(hasSplitAttempt(SC, "ORD-2"), false, "another bill is not affected");
  assert.equal(hasSplitAttempt({ tenantId: "t1", branchId: "b2" }, "ORD-1"), false, "another unit is not affected");
  clearSplitAttempt(SC, "ORD-1"); // the server confirmed it
  assert.equal(hasSplitAttempt(SC, "ORD-1"), false);

  const ws = read("src/screens/pos/DineInWorkspace.tsx");
  const offline = ws.slice(ws.indexOf("// OFFLINE: CAPTURE a split leg"), ws.indexOf("// 1.0.38 (PERF R1) — re-check the shared store before the server path (nothing charged if lost)."));
  const gate = offline.indexOf("hasSplitAttempt({ tenantId: pos.tenantId, branchId: pos.branch.id }, po.orderId)");
  assert.ok(gate > 0 && gate < offline.indexOf("splitOperationalBillOffline("), "checked before any leg is captured");
  assert.match(offline.slice(gate, gate + 400), /setSplitError\(SPLIT_UNANSWERED_REASON\);\n\s+return;/);
  assert.match(read("src/lib/pos/splitAttempt.ts"), /SPLIT_UNANSWERED_REASON =\n\s+"A split payment for this bill was sent but no answer came back, so it may already be paid\./);
  // The online path stores under the same scope and order id that the gate reads.
  assert.match(ws, /const attemptScope = \{ tenantId: pos\.tenantId, branchId: pos\.branch\.id \};/);
  assert.match(ws, /clientOpId: splitAttemptOpId\(attemptScope, \{\n\s+orderId: st\.order_id,/);
});

test("before Submit round, the panel shows the unanswered round, says a change to it will not be sent and that offline it waits", () => {
  const panel = read("src/components/pos/DineInRoundPanel.tsx");
  assert.match(panel, /props\.unanswered && props\.unanswered\.lines\.length > 0 &&/);
  assert.match(panel, /No answer yet for the round you sent/);
  assert.match(panel, /props\.unanswered\.lines\.map\(\(l\) =>/);
  assert.match(panel, /props\.unanswered\.changed &&[\s\S]*will NOT be sent/);
  assert.match(panel, /Without a connection it is kept here and not sent/);
  const ws = read("src/screens/pos/DineInWorkspace.tsx");
  // Only once a send has ended without an answer: never during an ordinary send that is still waiting.
  assert.match(ws, /!roundBusy && roundLines\.length > 0 && cart\.attempt \? \{ lines: cart\.attempt\.lines, changed: useCart\.getState\(\)\.roundChanged\(\) \}/);
  assert.match(ws, /\[roundBusy, roundLines, cart\.attempt\]/);
  assert.match(ws, /unanswered=\{unansweredRound\}/);

  // The state behind it: the attempt holds the lines as sent, and a reduction is reported as a change.
  tryOnline();
  assert.equal(useCart.getState().attempt?.lines.length, 2);
  assert.equal(useCart.getState().roundChanged(), false);
  const fries = useCart.getState().lines.find((l) => l.name === "Fries")!;
  useCart.getState().adjustQuantity(fries.key, -1);
  assert.equal(useCart.getState().roundChanged(), true);
});

test("the table mark: stored before sending, survives a restart and a discard, ends with Breadee's answer or a later map read", () => {
  const SC = { tenantId: "t1", branchId: "b1" };
  let now = 1000;
  markUnansweredRound(SC, "TBL-9", "OP-1", { now: () => now });
  assert.equal(unansweredRoundFor(SC, "TBL-9")?.opId, "OP-1");
  forgetUnansweredRoundMemory(); // a restart: the cart is gone, the mark is not
  assert.equal(unansweredRoundFor(SC, "TBL-9")?.opId, "OP-1");
  assert.equal(unansweredRoundFor(SC, "TBL-8"), null, "another table is free");
  assert.equal(unansweredRoundFor({ tenantId: "t1", branchId: "b2" }, "TBL-9"), null, "another unit is free");
  clearUnansweredRound(SC, "TBL-9", "OP-OTHER"); // an answer to some other round does not end this one
  assert.notEqual(unansweredRoundFor(SC, "TBL-9"), null);
  // A map read that started BEFORE the mark shows nothing new; one that started after does, unless this till holds the round.
  clearSeenUnansweredRounds(SC, 999, null);
  assert.notEqual(unansweredRoundFor(SC, "TBL-9"), null);
  clearSeenUnansweredRounds(SC, 1001, "TBL-9");
  assert.notEqual(unansweredRoundFor(SC, "TBL-9"), null, "still held while the round waits in this till");
  clearSeenUnansweredRounds(SC, 1001, null);
  assert.equal(unansweredRoundFor(SC, "TBL-9"), null);
  forgetUnansweredRoundMemory();
  assert.equal(unansweredRoundFor(SC, "TBL-9"), null, "gone from disk too");
  now = 2000;
  markUnansweredRound(SC, "TBL-9", "OP-2", { now: () => now });
  clearUnansweredRound(SC, "TBL-9", "OP-2"); // Breadee answered
  assert.equal(unansweredRoundFor(SC, "TBL-9"), null);
});

test("offline, a held table refuses every capture: round, open, move, merge, full payment, On Account and split", () => {
  const ws = read("src/screens/pos/DineInWorkspace.tsx");
  const between = (a: string, b: string) => ws.slice(ws.indexOf(a), ws.indexOf(b, ws.indexOf(a)));
  assert.match(ws, /const heldOffline = \(tableId: string \| null \| undefined\): boolean =>\n\s+!input\.online && !!tableId && unansweredRoundFor\(markScope, tableId\) !== null;/);
  // open
  assert.match(between("const openGate: Gate", "/** Lines currently buffered"), /if \(heldOffline\(selected\.id\)\) return \{ allowed: false, reason: UNANSWERED_ROUND_OFFLINE_REASON \};/);
  // move and merge
  const ops = between("const opGates = useMemo", "const offlineCapture =");
  assert.match(ops, /move: answered\(/);
  assert.match(ops, /merge: answered\(/);
  // round: refused before any session, staging or capture
  const offline = between("if (offlineCapture && input.offlineScope) {", "const before: TableBill");
  const held = offline.indexOf("if (heldOffline(selected.id)) {");
  assert.ok(held > 0 && held < offline.indexOf("offlineSessionForSelected()"));
  // full payment and On Account share the settle target: refused before any amount is pinned
  const target = between("const offlineSettleTarget = useCallback(", "// --- Phase D: edit an already-SENT bill line");
  const t1 = target.indexOf("if (unansweredRoundFor(markScope, table.id)) return { ok: false, reason: UNANSWERED_ROUND_OFFLINE_REASON };");
  const t2 = target.indexOf("if (paidUnknown) return { ok: false, reason: SPLIT_UNANSWERED_REASON };");
  assert.ok(t1 > 0 && t2 > t1 && t2 < target.indexOf("offlineSettleAmount("), "held table and unanswered split both refused first");
  assert.match(target, /hasSplitAttempt\(markScope, o\.orderId\)/);
  // split leg
  const split = between("// OFFLINE: CAPTURE a split leg", "splitOperationalBillOffline(");
  assert.match(split, /if \(unansweredRoundFor\(markScope, selected\.id\)\) \{\n\s+setSplitError\(UNANSWERED_ROUND_OFFLINE_REASON\);\n\s+return;/);
});

test("online, the mark is set before the round leaves and ends with Breadee's answer; a round never built is not held", () => {
  const ws = read("src/screens/pos/DineInWorkspace.tsx");
  const online = ws.slice(ws.indexOf("const before: TableBill"), ws.indexOf("const queueExtra"));
  const mark = online.indexOf("markUnansweredRound(markScope, selected.id, opId);");
  assert.ok(mark > online.indexOf("beginRound(opId)") && mark < online.indexOf("await performRound("), "stored before the request");
  assert.match(online, /clearBuffer: \(\) => \{\n\s+waiting = useCart\.getState\(\)\.completeRound\(submitted\);\n\s+clearUnansweredRound\(markScope, selected\.id, opId\);/);
  assert.match(online, /const neverSent = !outcome\.steps\.includes\("build"\) && fresh;\n\s+if \(neverSent \|\| roundWasRefused\(outcome\.error\)\) \{\n\s+useCart\.getState\(\)\.roundRefused\(\);\n\s+clearUnansweredRound\(markScope, selected\.id, opId\);/);
  assert.match(online, /const fresh = useCart\.getState\(\)\.attempt\?\.opId !== opId;\n\s+const submitted = useCart\.getState\(\)\.beginRound\(opId\);/);
  // the map read that ends seen marks keeps the table whose round this till still holds
  assert.match(ws, /clearSeenUnansweredRounds\(markScope, tables\.lastLoadedAt, held\);/);
  assert.match(ws, /if \(!input\.online \|\| tables\.offline \|\| tables\.lastLoadedAt == null\) return;/);
  // the panel says so even when the round itself is gone
  assert.match(ws, /held=\{unansweredMark !== null\}/);
  assert.match(read("src/components/pos/DineInRoundPanel.tsx"), /props\.held && !\(props\.unanswered && props\.unanswered\.lines\.length > 0\) &&/);
});

test("discarding a round that has no answer never claims nothing was sent", () => {
  const ws = read("src/screens/pos/DineInWorkspace.tsx");
  const discard = ws.slice(ws.indexOf("const discardRound = useCallback("), ws.indexOf("}, [toast]);", ws.indexOf("const discardRound = useCallback(")));
  assert.match(discard, /const unanswered = useCart\.getState\(\)\.attempt !== null;\n\s+cart\.reset\(\);/);
  assert.match(discard, /unanswered\s+\? \{ tone: "warning", message: "Removed from this screen only"[\s\S]*may already be on the bill\. This till printed no kitchen ticket for it\. Offline this table stays on hold/);
  assert.match(discard, /: \{ tone: "info", message: "Round discarded", detail: "Nothing was sent to the kitchen\." \}/);
});
