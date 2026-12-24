// Desktop 1.0.44 - a round sent ONLINE whose answer never came back, then captured OFFLINE under the same
// operation id, then split or edited offline. Breadee answers a repeated operation id with its FIRST result, so
// the lines it keeps are the ones of whichever request reached it first. The offline split finds those lines
// through pos_order_item_map (client_line_id -> order_item_id), so both requests must carry the SAME line ids.
// Through 7dcc936a the online request carried none: the offline split then waited forever.
//
// The fake server below keeps exactly what the real one keeps: the first payload per operation id, and the
// client_line_id of each stored item (NULL when the request had none).

import "fake-indexeddb/auto";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

class MemStorage {
  private m = new Map<string, string>();
  getItem(k: string) { return this.m.has(k) ? (this.m.get(k) as string) : null; }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
  removeItem(k: string) { this.m.delete(k); }
  clear() { this.m.clear(); }
}
(globalThis as unknown as { localStorage: MemStorage }).localStorage = new MemStorage();

import { localdb } from "@/lib/offline/db";
import { listOperations } from "@/lib/offline/operationLog";
import { drainOffline, __resetDrainLockForTests } from "@/lib/offline/orchestrator";
import type { PosTxnSyncDeps } from "@/lib/offline/posTxnSync";
import { openTableOffline, stageUnsentDraftLines, draftLineFromCart, sendRoundOffline, splitDineDraftOffline } from "@/lib/offline/dineinOffline";
import { buildRoundPayload } from "@/lib/pos/tableRounds";
import { useCart } from "@/state/cart";

const DSCOPE = { tenantId: "t1", branchId: "b1", cashierUserId: "u1", deviceId: "dev1", terminalId: "term1", shiftId: "sh1" };
const CTX = { tenantId: "t1", branchId: "b1", cashierUserId: "u1", deviceId: "dev1", terminalId: "term1", online: true };
const ONLINE = { online: true, shiftId: "sh1", branchId: "b1", table: { id: "TBL-9", name: "9" } } as never;
const BURGER = "11111111-1111-4111-8111-111111111111";
const FRIES = "22222222-2222-4222-8222-222222222222";

type Item = { client_line_id?: string; name: string; quantity: number };
type Stored = { orderId: string; batchNo: number; items: Item[] };

function fakeServer() {
  const byOp = new Map<string, Stored>();
  const rounds: { opId: string; idempotent: boolean }[] = [];
  const splits: { order_item_id: string; quantity: number }[][] = [];
  const submit = (p: { client_op_id: string; items: Item[] }) => {
    const kept = byOp.get(p.client_op_id);
    if (kept) {
      rounds.push({ opId: p.client_op_id, idempotent: true });
      return { order_id: kept.orderId, order_number: "N1", batch_no: kept.batchNo, appended: true, idempotent: true };
    }
    byOp.set(p.client_op_id, { orderId: "SRV-ORD", batchNo: 1, items: p.items.map((i) => ({ ...i })) });
    rounds.push({ opId: p.client_op_id, idempotent: false });
    return { order_id: "SRV-ORD", order_number: "N1", batch_no: 1, appended: true, idempotent: false };
  };
  const deps: PosTxnSyncDeps = {
    submit: async () => ({ order_id: "x", order_number: "y" }),
    pay: async () => ({}),
    openShift: async () => ({ shiftId: "s", reused: false }),
    openTable: async () => ({ table_id: "TBL-9", pos_entity_version: 1 }),
    submitRound: async (p) => submit(p as never),
    // pos_order_item_map: the stored items of that round, rows without a client_line_id are dropped (posTxnSync).
    orderItemMap: async ({ batchNo }) =>
      [...byOp.values()]
        .filter((s) => batchNo == null || s.batchNo === batchNo)
        .flatMap((s) => s.items.map((i, n) => ({ client_line_id: i.client_line_id ?? null, order_item_id: `IT-${n}` })))
        .filter((r): r is { client_line_id: string; order_item_id: string } => r.client_line_id != null),
    voidRefund: async () => ({ order_id: "O", status: "refunded", refunded: true, refund_usd: 0, refund_id: null, idempotent: false }),
    payTable: async () => ({ ok: true, amount: 5, idempotent: false }),
    payOrderOp: async (a) => ({ order_id: a.orderId, paid: true, amount: 5, idempotent: false }),
    onAccountTable: async () => ({ ok: true, idempotent: false }),
    onAccountOrder: async () => ({ ok: true, idempotent: false }),
    endShiftOp: async (a) => ({ shift_id: a.shiftId, idempotent: false }),
    splitSettle: async (a) => { splits.push(a.allocations); return { ok: true, split_no: splits.length, parent_completed: false, remaining_qty: 0, idempotent: false }; },
    isTransport: (e) => e instanceof TypeError,
    hasSession: async () => true,
  } as PosTxnSyncDeps;
  return { byOp, rounds, splits, deps, submit };
}

beforeEach(async () => {
  await Promise.all([localdb.operations.clear(), localdb.entityMap.clear(), localdb.syncHistory.clear(), localdb.dineDrafts.clear()]);
  __resetDrainLockForTests();
  useCart.getState().reset();
});

/** Build a round of two lines and try it online. Returns the operation id and the payload that went out. */
function tryOnline() {
  const cart = useCart.getState();
  cart.claim({ kind: "table", tableId: "TBL-9" });
  cart.addLine({ menuItemId: BURGER, name: "Burger", basePrice: 10 });
  cart.addLine({ menuItemId: FRIES, name: "Fries", basePrice: 4, quantity: 2 });
  const opId = useCart.getState().ensureOpId();
  const submitted = useCart.getState().beginRound(opId);
  const payload = buildRoundPayload({ ctx: ONLINE, lines: submitted, clientOpId: opId });
  return { opId, payload };
}

/** The connection is gone: capture the unanswered round offline, exactly as DineInWorkspace does. */
async function captureOffline() {
  const unanswered = useCart.getState().attempt!;
  const draft = await openTableOffline({ scope: DSCOPE, tableId: "TBL-9", tableName: "9", currency: "USD" });
  await stageUnsentDraftLines(draft.local_session_id, unanswered.lines.map(draftLineFromCart));
  const sent = await sendRoundOffline(draft.local_session_id, { unansweredOpId: unanswered.opId });
  useCart.getState().completeRound(unanswered.lines);
  const burger = sent.lines.find((l) => l.name === "Burger")!;
  return { sid: draft.local_session_id, burgerLine: burger.line_id };
}

test("lost answer: Breadee kept the ONLINE try; the offline split of that round still resolves and settles once", async () => {
  const srv = fakeServer();
  const { opId, payload } = tryOnline();
  srv.submit(payload as never); // Breadee stored it; the answer never reached the till.

  const { sid, burgerLine } = await captureOffline();
  const roundOp = (await listOperations()).find((o) => o.operation_type === "dinein_send_round")!;
  assert.equal(roundOp.client_op_id, opId, "the offline round is the same operation as the online try");

  const leg = await splitDineDraftOffline({ sessionId: sid, allocations: [{ line_id: burgerLine, quantity: 1 }], method: "cash" });
  assert.equal(leg.ok, true);

  const r = await drainOffline(CTX, "reconnect", srv.deps);
  assert.deepEqual(srv.rounds.map((x) => x.idempotent), [false, true], "the round reached Breadee once; the replay is answered from the first");
  assert.equal(srv.byOp.size, 1, "one round on the bill, never two");
  assert.equal(srv.splits.length, 1, "the split leg settled (before the fix it waited forever: item_unresolved)");
  assert.deepEqual(srv.splits[0], [{ order_item_id: "IT-0", quantity: 1 }], "the burger, mapped through the line id of the online try");
  assert.equal(r.needsAttention.length, 0);
  const left = (await listOperations()).filter((o) => o.status !== "synced");
  assert.deepEqual(left.map((o) => `${o.operation_type}:${o.status}`), [], "nothing left waiting");
});

test("lost answer: the online try NEVER reached Breadee; the offline round creates it and the split resolves", async () => {
  const srv = fakeServer();
  tryOnline(); // the request died before reaching the server
  const { sid, burgerLine } = await captureOffline();
  await splitDineDraftOffline({ sessionId: sid, allocations: [{ line_id: burgerLine, quantity: 1 }], method: "cash" });
  await drainOffline(CTX, "reconnect", srv.deps);
  assert.deepEqual(srv.rounds.map((x) => x.idempotent), [false]);
  assert.equal(srv.splits.length, 1);
  assert.deepEqual(srv.splits[0], [{ order_item_id: "IT-0", quantity: 1 }]);
});

test("the online round carries a uuid line id per line, the same on every retry of that operation, fresh for the next round", () => {
  const first = tryOnline();
  const ids = (first.payload.items as Item[]).map((i) => i.client_line_id);
  assert.equal(ids.length, 2);
  for (const id of ids) assert.match(String(id), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.notEqual(ids[0], ids[1]);

  // A retry of the same unanswered operation: the very same lines, the very same ids (even after an addition).
  useCart.getState().addLine({ menuItemId: BURGER, name: "Burger", basePrice: 10 });
  const again = buildRoundPayload({ ctx: ONLINE, lines: useCart.getState().beginRound(first.opId), clientOpId: first.opId });
  assert.deepEqual((again.items as Item[]).map((i) => i.client_line_id), ids);
  assert.deepEqual((again.items as Item[]).map((i) => i.quantity), [1, 2], "the addition is not in the retry");

  // Accepted: what was added waits as the next round, under a new operation id and new line ids.
  useCart.getState().completeRound(useCart.getState().attempt!.lines);
  const nextOp = useCart.getState().ensureOpId();
  assert.notEqual(nextOp, first.opId);
  const next = buildRoundPayload({ ctx: ONLINE, lines: useCart.getState().beginRound(nextOp), clientOpId: nextOp });
  const nextIds = (next.items as Item[]).map((i) => i.client_line_id);
  assert.equal(nextIds.length, 1);
  assert.ok(!ids.includes(nextIds[0]), "a line id is never reused by another round");
});

test("a takeaway or delivery submit is byte-for-byte unchanged (no line ids outside a table round)", async () => {
  const { buildSubmitPayload } = await import("@/lib/pos/orders");
  const cart = useCart.getState();
  cart.claim({ kind: "takeaway" });
  cart.addLine({ menuItemId: BURGER, name: "Burger", basePrice: 10 });
  const p = buildSubmitPayload({ branchId: "b1", shiftId: "sh1", orderType: "takeaway", clientOpId: useCart.getState().ensureOpId(), lines: useCart.getState().lines });
  assert.equal("client_line_id" in (p.items[0] as object), false);
});

test("before Submit round, the panel shows the unanswered round and says a change to it will not be sent", async () => {
  const { readFileSync } = await import("node:fs");
  const read = (p: string) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
  const panel = read("src/components/pos/DineInRoundPanel.tsx");
  assert.match(panel, /props\.unanswered && props\.unanswered\.lines\.length > 0 &&/);
  assert.match(panel, /No answer yet for the round you sent/);
  assert.match(panel, /props\.unanswered\.lines\.map\(\(l\) =>/);
  assert.match(panel, /props\.unanswered\.changed &&[\s\S]*will NOT be sent/);
  const ws = read("src/screens/pos/DineInWorkspace.tsx");
  assert.match(ws, /roundLines\.length > 0 && cart\.attempt \? \{ lines: cart\.attempt\.lines, changed: useCart\.getState\(\)\.roundChanged\(\) \}/);
  assert.match(ws, /unanswered=\{unansweredRound\}/);

  // The state behind it: the attempt holds the lines as sent, and a reduction is reported as a change.
  tryOnline();
  assert.equal(useCart.getState().attempt?.lines.length, 2);
  assert.equal(useCart.getState().roundChanged(), false);
  const fries = useCart.getState().lines.find((l) => l.name === "Fries")!;
  useCart.getState().adjustQuantity(fries.key, -1);
  assert.equal(useCart.getState().roundChanged(), true);
});
