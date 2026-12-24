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
}
const storage = new MemStorage();
(globalThis as unknown as { localStorage: MemStorage }).localStorage = storage;

import { useCart } from "@/state/cart";
import { buildRoundPayload } from "@/lib/pos/tableRounds";
import { clearSplitAttempt, forgetSplitAttemptMemory, hasSplitAttempt, splitAttemptOpId } from "@/lib/pos/splitAttempt";

const read = (p: string) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
const ONLINE = { online: true, shiftId: "sh1", branchId: "b1", table: { id: "TBL-9", name: "9" } } as never;
const BURGER = "11111111-1111-4111-8111-111111111111";
const FRIES = "22222222-2222-4222-8222-222222222222";

beforeEach(() => {
  storage.clear();
  forgetSplitAttemptMemory();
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
  assert.match(offline.slice(gate, gate + 400), /setSplitError\("A split payment for this bill was sent but no answer came back[\s\S]*return;/);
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

test("discarding a round that has no answer never claims nothing was sent", () => {
  const ws = read("src/screens/pos/DineInWorkspace.tsx");
  const discard = ws.slice(ws.indexOf("const discardRound = useCallback("), ws.indexOf("}, [toast]);", ws.indexOf("const discardRound = useCallback(")));
  assert.match(discard, /const unanswered = useCart\.getState\(\)\.attempt !== null;\n\s+cart\.reset\(\);/);
  assert.match(discard, /unanswered\s+\? \{ tone: "warning", message: "Removed from this screen only"[\s\S]*may already be on the bill and in the kitchen/);
  assert.match(discard, /: \{ tone: "info", message: "Round discarded", detail: "Nothing was sent to the kitchen\." \}/);
});
