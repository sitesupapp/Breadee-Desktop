// 1.0.44 (FEATURE-01) - Check Bill shared by the terminals of one operating unit.
//
// Two calls and nothing else: `pos_check_bill_set` tells the server one wish about one bill, `pos_check_bill_state`
// says which open bills are marked now. Neither touches an order, a payment, the drawer, stock or accounting.
//
// THE SERVER DECIDES WHETHER A WISH STILL APPLIES. It is sent with the bill it was about and how long ago it was made,
// so one made offline about a bill that has since closed, moved on or been added to is ignored, never applied to the
// guests who sit there now. This module therefore never retries by guessing: it sends the last wish, then listens.
//
// A Breadee server without these functions leaves Check Bill working on this terminal alone, as an offline one does.

import { asRecord, callPosRpc, numOrNull, PosRpcError, strOrNull, type RpcClient } from "@/lib/pos/rpc";
import { useCheckBill, CHECK_BILL_ASK_MAX_AGE_MS, type CheckBillAsk, type SharedCheckBill } from "@/state/checkBill";
import type { TableSummary } from "@/types/tables";

/** How often a terminal showing the floor asks. One small read; the floor itself is only re-read when it is behind. */
export const CHECK_BILL_POLL_MS = 15_000;
/** How long to leave a server alone that does not know the functions. */
const UNSUPPORTED_RETRY_MS = 10 * 60_000;
const CALL_TIMEOUT_MS = 10_000;

export type CheckBillServer = {
  set: (branchId: string, ask: CheckBillAsk, ageMs: number) => Promise<void>;
  state: (branchId: string) => Promise<SharedCheckBill[]>;
};

export const checkBillServer = (client?: RpcClient): CheckBillServer => ({
  set: async (branchId, a, ageMs) => {
    await callPosRpc("pos_check_bill_set", {
      p_payload: { branch_id: branchId, order_number: a.orderNumber, opened_at: a.openedAt, total: a.total, on: a.on, own_work: a.own, age_ms: ageMs },
    }, client);
  },
  state: async (branchId) => {
    const marks = asRecord(await callPosRpc("pos_check_bill_state", { p_branch: branchId }, client)).marks;
    if (!Array.isArray(marks)) throw new Error("Unexpected Check Bill answer");
    return marks.flatMap((raw) => {
      const r = asRecord(raw);
      const table_id = strOrNull(r.table_id);
      const order_number = strOrNull(r.order_number);
      return table_id && order_number ? [{ table_id, order_number, opened_at: strOrNull(r.opened_at), total: numOrNull(r.total) }] : [];
    });
  },
});
const server = checkBillServer();

const missing = (e: unknown) => e instanceof PosRpcError && (e.code === "PGRST202" || e.code === "42883" || e.status === 404);
/** The server understood and refused (permission, bad request): asking again would be refused again. */
const refused = (e: unknown) => e instanceof PosRpcError && e.status !== null && e.status >= 400 && e.status < 500 && ![401, 408, 429].includes(e.status);

function timed<T>(p: Promise<T>): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<never>((_, no) => (t = setTimeout(() => no(new Error("Check Bill timed out")), CALL_TIMEOUT_MS)))]).finally(() => clearTimeout(t));
}

export type CheckBillSyncInput = {
  branchId: string;
  rows: TableSummary[];
  /** Tables with work of this terminal the server does not have yet: a wish about them waits for it. */
  busy: ReadonlySet<string>;
};

let running: Promise<boolean> | null = null;
let next: (() => CheckBillSyncInput | null) | null = null;
let unsupportedAt: number | null = null;
/** The answer the floor was last re-read for: a floor that cannot catch up is not read again for the same answer. */
let reReadFor: string | null = null;
/** When Breadee last answered a wish about a bill (per scope and bill). A wish made while the one before it was still
 *  travelling must not look older than that one, or the undo would lose to it. */
const answeredAt = new Map<string, number>();

/**
 * Tell, then listen. Resolves true when the floor on screen is behind the server. Never throws. One at a time: a call
 * made while one runs is answered by one more round with the newest input.
 */
export function syncCheckBills(input: () => CheckBillSyncInput | null, api: CheckBillServer = server): Promise<boolean> {
  next = input;
  running ??= (async () => {
    let behind = false;
    try {
      while (next) {
        const now = next();
        next = null;
        if (now) behind = (await once(now, api)) || behind;
      }
    } finally {
      running = null;
    }
    return behind;
  })();
  return running;
}

async function once({ branchId, rows, busy }: CheckBillSyncInput, api: CheckBillServer): Promise<boolean> {
  if (unsupportedAt !== null && Date.now() - unsupportedAt < UNSUPPORTED_RETRY_MS) return false;
  const key = useCheckBill.getState().key;
  if (!key || !key.endsWith(`|${branchId}`)) return false;
  const sameScope = () => useCheckBill.getState().key === key;
  try {
    for (const ask of Object.values(useCheckBill.getState().outbox)) {
      const at = rows.find((r) => r.order_number === ask.orderNumber);
      if (at && busy.has(at.id)) {
        useCheckBill.getState().waits(ask);
        continue;
      }
      const bill = `${key}|${ask.orderNumber}`;
      const age = Math.max(0, Date.now() - Math.max(ask.at, answeredAt.get(bill) ?? 0));
      try {
        if (age <= CHECK_BILL_ASK_MAX_AGE_MS) await timed(api.set(branchId, ask, age));
      } catch (e) {
        if (missing(e) || !refused(e)) throw e;
      }
      answeredAt.set(bill, Date.now());
      if (!sameScope()) return false;
      useCheckBill.getState().told(ask);
    }
    const shared = await timed(api.state(branchId));
    unsupportedAt = null;
    if (!sameScope()) return false;
    const { gone, elsewhere } = useCheckBill.getState().fold(shared, rows);
    const answer = elsewhere ? `${key}|${JSON.stringify(shared)}` : null;
    const news = answer !== null && answer !== reReadFor;
    reReadFor = answer;
    return gone || news;
  } catch (e) {
    if (missing(e)) unsupportedAt = Date.now();
    return false; // offline, slow or refused: the marks on this terminal stand, and the next round tries again
  }
}

export function __resetCheckBillSyncForTests(): void {
  running = null;
  next = null;
  unsupportedAt = null;
  reReadFor = null;
  answeredAt.clear();
}
