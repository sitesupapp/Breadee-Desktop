// rc.14 — ORDERS HISTORY offline continuity (the top-bar Orders modal + the Current Order carousel).
//
// rc.13 native F3: the Orders modal showed "0 orders" and a raw "TypeError: Failed to fetch" offline — both
// of its loaders (`loadShiftOrders`, `loadOrdersForDay`) are server-only `pos_orders` reads with no cache and
// no local source. Same pattern as the Delivery queue (rc.5), no new store:
//
// ONLINE  -> the production loaders UNCHANGED + a write-through snapshot (snapshots store) per shift / day.
// OFFLINE -> that snapshot (the canonical rows last confirmed) MERGED with what THIS device knows that the
//            snapshot cannot: offline-created Takeaway / Delivery orders (posOfflineTxns), offline Dine-In
//            bills (dineDrafts), and locally-captured payments still pending sync (op log). Never a fetch.
//            `limited` tells the UI the canonical history was never cached here (honest, never a fake empty).
//
// READ ONLY — display continuity. The op log stays the only mutation authority; nothing here writes an
// order, a payment or a shift.

import { isBackendReachable } from "@/lib/offline/reachability";
import Dexie from "dexie";
import { localdb, revisionCached, SALE_VOIDED_BEFORE_SYNC, SALE_WITHDRAWN, type DineDraft, type PosOfflineTxn } from "@/lib/offline/db";
import { isStructuralOp, settleCoveredIds, settlePrecedence, settleStillCovers, structuralRefusedByServer } from "@/lib/offline/operationalProjection";
import { UNSETTLED_STATUSES, operationsWithStatus, type OfflineOperation } from "@/lib/offline/operationLog";
import { captureOf } from "@/lib/offline/captureEvidence";
import { settledMethodFrom } from "@/lib/offline/settledMethod";
import { loadOrdersForDay, loadShiftOrders, toDayKey, type ShiftOpenOrder } from "@/lib/pos/shiftOrderSummary";
import type { ReceiptLine } from "@/lib/receipt";

export type OrdersHistoryScope =
  | { kind: "shift"; tenantId: string | null; branchId: string | null; shiftId: string | null }
  | { kind: "day"; tenantId: string | null; branchId: string | null; day: string };

export type OrdersHistoryResult = {
  orders: ShiftOpenOrder[];
  /** True when read from this device (no server call was made). */
  offline: boolean;
  /** Offline AND no canonical snapshot for this scope was ever saved here (only local orders shown). */
  limited: boolean;
  /** When the canonical snapshot was last confirmed by the server (offline only). */
  cachedAt: string | null;
};

export const OFFLINE_HISTORY_NOTE = "Offline — showing orders saved on this device.";
export const OFFLINE_HISTORY_LIMITED_NOTE =
  "Offline — showing only orders taken on this device. Earlier orders for this period were not saved here and appear once you reconnect.";

const keyOf = (s: OrdersHistoryScope): string | null =>
  s.kind === "shift" ? (s.shiftId ? `orders:shift:${s.shiftId}` : null) : s.day ? `orders:day:${s.branchId ?? "none"}:${s.day}` : null;

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

/** Injectable seams (tests only). */
export type OrdersHistoryDeps = {
  reachable?: () => Promise<boolean>;
  loadShift?: (i: { tenantId: string | null; shiftId: string | null }) => Promise<ShiftOpenOrder[]>;
  loadDay?: (i: { tenantId: string | null; branchId: string | null; day: string }) => Promise<ShiftOpenOrder[]>;
};

export async function loadOrdersHistoryOfflineAware(scope: OrdersHistoryScope, deps: OrdersHistoryDeps = {}): Promise<OrdersHistoryResult> {
  if (!scope.tenantId) return { orders: [], offline: false, limited: false, cachedAt: null };
  if (scope.kind === "shift" && !scope.shiftId) return { orders: [], offline: false, limited: false, cachedAt: null };
  const reachable = deps.reachable ?? isBackendReachable;
  if (await reachable().catch(() => false)) {
    // 1.0.38 (BUG 3) — the read-START time is this canonical snapshot's freshness (a settle synced during
    // the read is NOT in it), and ONLINE rows get the SAME local overlay as offline ones (one rule).
    const readAt = Date.now();
    let rows: ShiftOpenOrder[];
    try {
      rows =
        scope.kind === "shift"
          ? await (deps.loadShift ?? loadShiftOrders)({ tenantId: scope.tenantId, shiftId: scope.shiftId })
          : await (deps.loadDay ?? loadOrdersForDay)({ tenantId: scope.tenantId, branchId: scope.branchId, day: scope.day });
    } catch {
      // Offline-first recovery — the probe passed but the read failed (half-open link / timeout): the
      // local view, never an error screen.
      return readOrdersHistoryLocal(scope);
    }
    const key = keyOf(scope);
    if (key) {
      await localdb.snapshots
        .put({ key, tenant_id: scope.tenantId, branch_id: scope.branchId ?? null, data: rows, cached_at: new Date(readAt).toISOString() })
        .catch(() => undefined);
    }
    const locals = await projectLocalOrders(scope).catch(() => [] as ShiftOpenOrder[]);
    const payOverlay = await localPaymentOverlay(scope.tenantId, scope.branchId, readAt).catch(() => new Map<string, string>());
    const merges = await localMergeOverlay(scope.tenantId, scope.branchId).catch(() => [] as LocalMerge[]);
    // Online, only local rows the server does not have yet (still pending sync) join the canonical list.
    return { orders: mergeOrdersHistory(rows, locals.filter((l) => l.local_pending), payOverlay, merges), offline: false, limited: false, cachedAt: null };
  }
  return readOrdersHistoryLocal(scope);
}

/** OFFLINE: the canonical snapshot for the scope merged with this device's local orders. Never a fetch. */
export async function readOrdersHistoryLocal(scope: OrdersHistoryScope): Promise<OrdersHistoryResult> {
  const key = keyOf(scope);
  const snap = key ? await localdb.snapshots.get(key).catch(() => undefined) : undefined;
  const ok = snap && snap.tenant_id === scope.tenantId && (scope.kind === "shift" || (snap.branch_id ?? null) === (scope.branchId ?? null));
  const cached = ok && Array.isArray(snap.data) ? (snap.data as ShiftOpenOrder[]) : [];
  const snapAt = ok ? Date.parse(snap.cached_at) : NaN;
  const locals = await projectLocalOrders(scope).catch(() => [] as ShiftOpenOrder[]);
  const payOverlay = await localPaymentOverlay(scope.tenantId, scope.branchId, Number.isFinite(snapAt) ? snapAt : null).catch(() => new Map<string, string>());
  const merges = await localMergeOverlay(scope.tenantId, scope.branchId).catch(() => [] as LocalMerge[]);
  return {
    orders: mergeOrdersHistory(cached, locals, payOverlay, merges),
    offline: true,
    limited: !ok,
    cachedAt: ok ? snap.cached_at : null,
  };
}

/** 1.0.38 — overlay marker: a payment captured here that the SERVER REFUSED (never shown as Paid). */
export const PAYMENT_REFUSED = "refused";

/** 1.0.42 (P0) — the LOCAL lifecycle of an offline bill Breadee refused: never on any bill, never collectible.
 *  A device-only status (no server order ever has it); terminal for Pay / Edit / Void. */
export const LOCAL_REFUSED_STATUS = "refused_by_breadee";

/**
 * 1.0.42 (P0 2026-11-17) — the lines of an order that exists (or is still shown) on THIS device: an offline
 * Dine-In session (by local session id or its canonical order id). Through 1.0.41 the order panel read lines
 * only from Breadee, so every device-only bill said "No items readable for this order" (and so did any
 * order while offline). Null = this device holds no lines for it (the caller keeps the server read).
 */
/** 1.0.42 (P0) — the operator sentence for a Void / Refund pressed on a bill that exists ONLY on this device. */
export const DEVICE_ONLY_VOID_MESSAGE =
  "This order is saved only on this terminal — Breadee has not recorded it yet, so it cannot be voided here. It syncs automatically; void it once it shows its Breadee number. If Breadee refused it, withdraw it in the Sync Center. Don't hand back or collect any money twice.";

/** 1.0.42 (P0) — true when `orderId` is a LOCAL id (an offline sale / Dine-In session) with no Breadee order yet. */
export async function isDeviceOnlyOrderId(orderId: string): Promise<boolean> {
  if (!orderId) return false;
  const txn = await localdb.posOfflineTxns.get(orderId).catch(() => undefined);
  if (txn) return !txn.server_order_id;
  const d = await localdb.dineDrafts.get(orderId).catch(() => undefined);
  if (d) {
    if (d.canonical_order_id) return false;
    const mapped = await localdb.entityMap.get(orderId).catch(() => undefined);
    return !mapped?.canonical_id;
  }
  return false;
}

export async function readLocalOrderLines(orderId: string): Promise<ReceiptLine[] | null> {
  if (!orderId) return null;
  const draft = (await localdb.dineDrafts.get(orderId).catch(() => undefined)) ?? (await localdb.dineDrafts.filter((x) => x.canonical_order_id === orderId).first().catch(() => undefined));
  if (!draft) {
    // 1.0.42 (native Staging 1.0.61, cell 4) — an offline Takeaway / Delivery sale has no Dine-In draft: its lines
    // live in the provisional receipt persisted when it was taken (receipts store, keyed by its OFF- / Breadee ref).
    const txn = (await localdb.posOfflineTxns.get(orderId).catch(() => undefined)) ?? (await localdb.posOfflineTxns.filter((t) => t.server_order_id === orderId).first().catch(() => undefined));
    if (!txn) return null;
    const refs = [txn.server_order_number, `OFF-${txn.local_txn_id.slice(0, 6).toUpperCase()}`].filter((r): r is string => typeof r === "string" && r !== "");
    for (const ref of refs) {
      const snap = await localdb.receipts.get(ref).catch(() => undefined);
      const lines = (snap?.data as { lines?: unknown } | undefined)?.lines;
      if (Array.isArray(lines) && lines.length > 0) return lines as ReceiptLine[];
    }
    return null;
  }
  const sent = draft.lines.filter((l) => l.sent_round !== null);
  if (sent.length === 0) return null;
  return sent.map((l) => {
    const mods = l.modifiers.map((m) => ({ name: m.name, price_delta: Number(m.price_delta), quantity: Number(m.quantity ?? 1) }));
    const unit = Number(l.base_price) + mods.reduce((s, m) => s + m.price_delta * m.quantity, 0);
    return { name: l.name, qty: l.quantity, unitPrice: unit, lineTotal: unit * l.quantity, ...(mods.length > 0 ? { modifiers: mods } : {}), note: l.kitchen_note ?? null };
  });
}

/** PURE — canonical rows + local rows (a local row that already has its canonical id REPLACES nothing: the
 *  canonical row wins, carrying the local pending payment overlay), oldest first (the carousel order).
 *  `payOverlay` comes from the ONE precedence rule (settlePrecedence): "paid" / "on_account" = a local
 *  settlement the snapshot does not show yet (it wins); PAYMENT_REFUSED = the server refused it — a LOCAL
 *  row never claims Paid for it (a canonical row is the server's own word and stands). */
export function mergeOrdersHistory(cached: ShiftOpenOrder[], locals: ShiftOpenOrder[], payOverlay: Map<string, string>, merges: LocalMerge[] = []): ShiftOpenOrder[] {
  const byId = new Map<string, ShiftOpenOrder>();
  const canonical = new Set<string>();
  for (const o of cached) {
    byId.set(o.id, { ...o });
    canonical.add(o.id);
  }
  for (const l of locals) if (!byId.has(l.id)) byId.set(l.id, l);
  // 1.0.38 (native Bug 4) — a merge captured on this device (pending, or synced but not in this snapshot yet):
  // its SOURCE bill moved into the primary. It shows the server's merged disposition ("Merged into #…",
  // never Open / collectible, never a fake Paid or a plain Voided) — a clean source exactly as the server
  // stores it (voided + merge provenance), a part-paid source completed for what it paid.
  for (const m of merges) {
    const primary = m.primaryIds.map((id) => byId.get(id)).find((o) => o != null) ?? null;
    const into = primary?.id ?? m.primaryIds[0] ?? null;
    if (!into) continue;
    for (const sid of m.sourceIds) {
      const o = byId.get(sid);
      if (!o || o.id === into) continue;
      if (o.merged_into_order_id || o.status === "refunded") continue; // the server's own word stands
      byId.set(sid, {
        ...o,
        ...(m.partPaid.has(sid) ? { status: "completed", payment_status: "paid" } : { status: "voided" }),
        merged_into_order_id: into,
        merged_into_order_number: primary?.order_number ?? null,
        local_pending: o.local_pending || m.pending,
      });
    }
  }
  for (const [id, status] of payOverlay) {
    const o = byId.get(id);
    // 1.0.42 (P0) — a refused offline bill's payment is on no bill: never overlaid as "Paid" (the screenshot
    // OFF-B1E8E6 showed "Paid" in the panel and "Open" in the list for the same refused session).
    if (!o || o.status === "voided" || o.status === "refunded" || o.status === LOCAL_REFUSED_STATUS) continue;
    if (status === PAYMENT_REFUSED) {
      if (!canonical.has(id) && o.payment_status === "paid") byId.set(id, { ...o, payment_status: "unpaid" });
      continue;
    }
    // A payment captured on this device and not yet in the snapshot: never let an older UNPAID snapshot hide it.
    if (o.payment_status !== "paid") byId.set(id, { ...o, payment_status: status, ...(status === "on_account" ? { status: "completed" } : {}), local_pending: true });
  }
  return [...byId.values()].sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? ""));
}

/** 1.0.38 (native Bug 4) — one merge this device captured: every id its source bills may appear under
 *  (canonical order id, local session, local → canonical), the primary's ids, and the part-paid sources. */
export type LocalMerge = { sourceIds: string[]; primaryIds: string[]; partPaid: Set<string>; pending: boolean };

/**
 * The merges captured on this device that a canonical snapshot may not show yet (a cancelled merge and one
 * the SERVER refused merged nothing and are skipped). Bounded: the operation_type index, merges only.
 */
async function localMergeOverlay(tenantId: string | null, branchId: string | null): Promise<LocalMerge[]> {
  if (!tenantId) return [];
  const ops = (await localdb.operations.where("operation_type").equals("merge_tables").toArray()).filter(
    (o) => isStructuralOp(o) && o.scope.tenant_id === tenantId && (o.scope.branch_id ?? null) === (branchId ?? null) && o.status !== "cancelled" && !structuralRefusedByServer(o),
  );
  if (ops.length === 0) return [];
  const locals = new Set<string>();
  for (const o of ops) {
    const p = rec(o.payload);
    for (const ref of Object.values(rec(p.orders))) {
      const l = rec(ref).order_local;
      if (typeof l === "string" && l !== "") locals.add(l);
    }
    for (const s of Object.values(rec(p.session_locals))) if (typeof s === "string" && s !== "") locals.add(s);
  }
  const ids = [...locals];
  const maps = ids.length > 0 ? await localdb.entityMap.bulkGet(ids).catch(() => []) : [];
  const canonicalOf = new Map<string, string>();
  maps.forEach((m) => {
    if (m && m.tenant_id === tenantId && m.canonical_id) canonicalOf.set(m.local_entity_id, m.canonical_id);
  });
  return ops.map((o) => buildLocalMerge(o, (l) => canonicalOf.get(l) ?? null));
}

/** PURE — the ids of one merge op's sources / primary (exported for tests). */
export function buildLocalMerge(o: OfflineOperation, resolve: (local: string) => string | null): LocalMerge {
  const p = rec(o.payload);
  const orders = rec(p.orders);
  const sessions = rec(p.session_locals);
  const preview = rec(p.preview);
  // Canonical ids first (the server's order, as the Orders list shows it once its round synced), then locals.
  const idsOf = (tableId: string): string[] => {
    const ref = rec(orders[tableId]);
    const locals = [ref.order_local, sessions[tableId]].filter((v): v is string => typeof v === "string" && v !== "");
    const canon = [typeof ref.order_id === "string" && ref.order_id !== "" ? ref.order_id : null, ...locals.map(resolve)].filter((v): v is string => !!v);
    return [...new Set([...canon, ...locals])];
  };
  const primaryTable = typeof p.primary_table_id === "string" ? p.primary_table_id : "";
  const sourceTables = Array.isArray(p.source_table_ids) ? (p.source_table_ids as unknown[]).filter((x): x is string => typeof x === "string") : [];
  const sourceIds: string[] = [];
  const partPaid = new Set<string>();
  for (const t of sourceTables) {
    const ids = idsOf(t);
    sourceIds.push(...ids);
    const retained = rec(preview[t]).retained_line_ids;
    if (Array.isArray(retained) && retained.length > 0) for (const id of ids) partPaid.add(id);
  }
  return { sourceIds, primaryIds: idsOf(primaryTable), partPaid, pending: o.status !== "synced" };
}

/** The shift ids equivalent to `shiftId` on this device: itself + its offline-local ↔ canonical twin. */
async function shiftAliases(shiftId: string): Promise<Set<string>> {
  const out = new Set([shiftId]);
  const pend = await localdb.pendingShifts.toArray().catch(() => []);
  // Final Foundation (PERF): ONE bulkGet of the still-unknown canonical ids (was one get per pending shift).
  const need = pend.filter((p) => !p.server_shift_id).map((p) => p.local_shift_id);
  const maps = need.length > 0 ? await localdb.entityMap.bulkGet(need).catch(() => []) : [];
  const mapped = new Map<string, string>();
  need.forEach((id, i) => {
    const m = maps[i];
    if (m?.canonical_id) mapped.set(id, m.canonical_id);
  });
  for (const p of pend) {
    const canonical = p.server_shift_id ?? mapped.get(p.local_shift_id) ?? null;
    if (p.local_shift_id === shiftId && canonical) out.add(canonical);
    if (canonical === shiftId) out.add(p.local_shift_id);
  }
  return out;
}

function inDay(iso: string | null | undefined, day: string): boolean {
  if (!iso) return false;
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) && toDayKey(d) === day;
}

// Final Foundation (PERF) — profiled: the tenant's legacy sales + dine-in sessions reads were ~75 % of an
// Orders-history refresh, which runs after every sale (12 call sites). Memoised on those stores' revisions
// (db.ts revisionCached): re-read only after a write to them. Shared rows, read-only here.
const tenantTxns = revisionCached(["posOfflineTxns"], (t: string) => t, (t: string) => localdb.posOfflineTxns.where("tenant_id").equals(t).toArray());
const tenantDrafts = revisionCached(["dineDrafts"], (t: string) => t, (t: string) => localdb.dineDrafts.where("tenant_id").equals(t).toArray());

/** Local orders of this scope (indexed by tenant; bounded by branch + shift/day). */
async function projectLocalOrders(scope: OrdersHistoryScope): Promise<ShiftOpenOrder[]> {
  const tenantId = scope.tenantId as string;
  const shifts = scope.kind === "shift" && scope.shiftId ? await shiftAliases(scope.shiftId) : null;
  const inScope = (branch: string | null, shift: (string | null | undefined)[], created: string | null | undefined) =>
    (branch ?? null) === (scope.branchId ?? null) &&
    (shifts ? shift.some((s) => !!s && shifts.has(s)) : scope.kind === "day" ? inDay(created, scope.day) : false);

  const [txns, drafts] = await Promise.all([
    tenantTxns(tenantId).catch(() => [] as PosOfflineTxn[]),
    tenantDrafts(tenantId).catch(() => [] as DineDraft[]),
  ]);
  const out: ShiftOpenOrder[] = [];
  const scopedTxns = txns.filter((t) => inScope(t.branch_id, [t.shift_id, t.pending_shift_local_id, rec(t.order_payload).shift_id as string | undefined], t.created_at));
  const scopedDrafts = drafts.filter((d) => d.rounds.length > 0 && inScope(d.branch_id, [d.shift_id, d.shift_local], d.created_at));
  // ONE bulk read of the local → canonical order ids still unknown on the rows (no per-row lookup).
  // 1.0.38 — offline-created Dine-In sessions too (round 1 resolves session → canonical order).
  const unmapped = [
    ...scopedTxns.filter((t) => !t.server_order_id).map((t) => t.local_txn_id),
    ...scopedDrafts.filter((d) => !d.canonical_order_id).map((d) => d.local_session_id),
  ];
  const maps = unmapped.length > 0 ? await localdb.entityMap.bulkGet(unmapped).catch(() => []) : [];
  const canonicalOf = new Map<string, string>();
  unmapped.forEach((id, i) => {
    const m = maps[i];
    if (m?.canonical_id) canonicalOf.set(id, m.canonical_id);
  });
  for (const t of scopedTxns) {
    const p = rec(t.order_payload);
    const canonical = t.server_order_id ?? canonicalOf.get(t.local_txn_id) ?? null;
    out.push({
      id: canonical ?? t.local_txn_id,
      order_number: t.server_order_number ?? `OFF-${t.local_txn_id.slice(0, 6).toUpperCase()}`,
      order_type: typeof p.order_type === "string" ? p.order_type : "takeaway",
      // 1.0.41 (D-5) — a refused sale the operator withdrew (Breadee confirmed it never recorded it) is voided here,
      // never Open / collectible again; its cash stays in Sync history as withdrawn.
      // 1.0.42 (P0) — a sale voided on this device before it was ever sent is Voided too (its cash was handed back).
      status: t.review_reason === SALE_WITHDRAWN || t.review_reason === SALE_VOIDED_BEFORE_SYNC ? "voided" : "sent_to_kitchen",
      payment_status: t.review_reason === SALE_WITHDRAWN || t.review_reason === SALE_VOIDED_BEFORE_SYNC ? "unpaid" : t.payment_intent || t.paid ? "paid" : "unpaid",
      payment_method: t.payment_intent?.method ?? null,
      subtotal: typeof t.total === "number" ? t.total : null,
      discount_amount: 0,
      total_amount: typeof t.total === "number" ? t.total : null,
      currency: t.currency === "LBP" ? "LBP" : t.currency === "USD" ? "USD" : null,
      exchange_rate: captureOf(t)?.usd_to_lbp_rate ?? null,
      table_id: null,
      customer_id: typeof p.customer_id === "string" ? p.customer_id : null,
      customer_name: t.party_snapshot?.customer_name ?? null,
      customer_phone: t.party_snapshot?.customer_phone ?? null,
      cashier_user_id: t.cashier_user_id,
      staff_name: t.cashier_user_name ?? null,
      notes: typeof p.notes === "string" ? p.notes : null,
      created_at: t.created_at,
      local_pending: t.status !== "synced",
    });
  }
  // The settles these sessions recorded, by exact id (bounded by the sessions in scope — no op-log scan).
  const settleIds = [...new Set(drafts.map((d) => d.settled_operation_id).filter((x): x is string => !!x))];
  const settleRows = settleIds.length > 0 ? await localdb.operations.bulkGet(settleIds).catch(() => [] as (OfflineOperation | undefined)[]) : [];
  const settleById = new Map(settleRows.filter((o): o is OfflineOperation => !!o).map((o) => [o.operation_id, o]));
  // 1.0.64 — the split legs captured for those sessions (the same rule as dineinOffline.sessionSplitLegs: a
  // cancelled or parked leg paid nothing), so a device-held bill reprints the method(s) its own captured
  // operations recorded (settledMethodFrom). One indexed read, only when a settled pay_table is in scope. Display only.
  const anyPaid = [...settleById.values()].some((o) => o.operation_type === "pay_table");
  const legRows = anyPaid ? await localdb.operations.where("operation_type").equals("split_settle").toArray().catch(() => [] as OfflineOperation[]) : [];
  const legsFor = (d: DineDraft): OfflineOperation[] =>
    legRows.filter((o) => {
      if (o.status === "cancelled" || o.status === "needs_attention") return false;
      const p = (o.payload ?? {}) as { order_local?: string | null; order_id?: string | null };
      return p.order_local === d.local_session_id || (!!d.canonical_order_id && p.order_id === d.canonical_order_id);
    });
  // 1.0.44 - the rate each held bill was opened at: its first round's own capture (receipt display only).
  const firstRound = (d: DineDraft) => [...d.rounds].sort((a, b) => a.seq - b.seq)[0]?.operation_id ?? "";
  const firstOps = scopedDrafts.length > 0 ? await localdb.operations.bulkGet(scopedDrafts.map(firstRound)).catch(() => [] as (OfflineOperation | undefined)[]) : [];
  const rateOf = new Map(scopedDrafts.map((d, i) => [d.local_session_id, captureOf(firstOps[i])?.usd_to_lbp_rate ?? null] as const));
  for (const d of scopedDrafts) {
    const sent = d.lines.filter((l) => l.sent_round !== null);
    const total = sent.reduce((s, l) => s + (l.base_price + l.modifiers.reduce((m, x) => m + Number(x.price_delta) * Number(x.quantity ?? 1), 0)) * l.quantity, 0);
    const settle = d.settled_operation_id ? settleById.get(d.settled_operation_id) : undefined;
    const settledHere = d.status === "settled" && settle != null && settleStillCovers(settle);
    // 1.0.42 (P0 2026-11-17) — a session Breadee REFUSED (never on any bill) or the operator WITHDREW was listed
    // as "Open · unpaid" here (and so offered Pay / Void / Edit), while its detail panel showed the local
    // "Paid" overlay. It is neither: its own terminal state, never collectible again; any payment it recorded
    // stays on this device in Sync history (do not collect again).
    const refused = d.status === "refused";
    const withdrawn = d.status === "withdrawn";
    out.push({
      id: d.canonical_order_id ?? canonicalOf.get(d.local_session_id) ?? d.local_session_id,
      order_number: `OFF-${d.local_session_id.slice(0, 6).toUpperCase()}`,
      order_type: "dine_in",
      status: refused ? LOCAL_REFUSED_STATUS : withdrawn ? "voided" : settledHere ? "completed" : "sent_to_kitchen",
      payment_status: refused || withdrawn ? "unpaid" : settledHere ? (settle!.operation_type === "on_account_table" ? "on_account" : "paid") : "unpaid",
      payment_method: null,
      // 1.0.64 — DISPLAY ONLY (receipt reprint + payment cell). Never `payment_method`, which a reversal reads
      // for its tender: what a captured settle names is shown, nothing downstream decides on it.
      display_method:
        !refused && !withdrawn && settledHere && settle!.operation_type === "pay_table"
          ? settledMethodFrom(settle, legsFor(d))
          : null,
      subtotal: total,
      discount_amount: 0,
      total_amount: total,
      currency: d.currency === "LBP" ? "LBP" : d.currency === "USD" ? "USD" : null,
      exchange_rate: rateOf.get(d.local_session_id) ?? null,
      table_id: d.table_id,
      customer_id: null,
      customer_name: null,
      customer_phone: null,
      cashier_user_id: d.cashier_user_id,
      staff_name: null,
      notes: d.notes,
      created_at: d.created_at,
      local_pending: true,
    });
  }
  return out;
}

/**
 * Order id (canonical AND local) → the payment state this device knows that a canonical snapshot read at
 * `snapshotAt` may not show. 1.0.38 (BUG 3) — the SAME precedence rule as the floor and the Delivery queue
 * (`settlePrecedence`): a pending local settlement wins over an older snapshot; a settlement synced AFTER
 * the snapshot wins; one synced BEFORE it is already in it (the snapshot stands); a server-refused one is
 * PAYMENT_REFUSED. Covers takeaway cash sales (takeaway_sale + payment_intent) and offline-created orders
 * (local ids resolved to canonical through the entity map / the covered session's round 1).
 */
async function localPaymentOverlay(tenantId: string | null, branchId: string | null, snapshotAt: number | null): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!tenantId) return out;
  const PAY_TYPES = new Set(["pay_order", "on_account_order", "pay_table", "on_account_table", "takeaway_sale"]);
  // Final Foundation (PERF) — BOUNDED: a SYNCED settle at/before the snapshot read is "reflected" by
  // settlePrecedence (skipped below), so only the unsettled / cancelled pay ops (status index) and the synced
  // ones AFTER the snapshot ([status+synced_at] range) are read — never every pay op ever captured. With no
  // snapshot (snapshotAt null) every synced one still counts ("confirmed"), as before.
  const isPay = (o: OfflineOperation) => PAY_TYPES.has(String(o.operation_type));
  const [open, synced] = await Promise.all([
    operationsWithStatus([...UNSETTLED_STATUSES, "cancelled"], isPay),
    (snapshotAt == null
      ? localdb.operations.where("status").equals("synced").toArray()
      : localdb.operations
          .where("[status+synced_at]")
          .between(["synced", new Date(snapshotAt).toISOString()], ["synced", Dexie.maxKey], false, true)
          .toArray()
    ).then((rows) => rows.filter(isPay)),
  ]);
  // The old operation_type-index order (type, then id): a later op of the same order keeps winning.
  const ops = [...open, ...synced].sort((a, b) => {
    const ta = String(a.operation_type), tb = String(b.operation_type);
    return ta < tb ? -1 : ta > tb ? 1 : a.operation_id < b.operation_id ? -1 : a.operation_id > b.operation_id ? 1 : 0;
  });
  // Only the mappings these ops can resolve (bulkGet; tenant-checked as the old tenant-wide read was).
  const locals = new Set<string>();
  for (const o of ops) {
    const p = rec(o.payload);
    if (o.local_entity_id) locals.add(o.local_entity_id);
    if (typeof p.order_local === "string") locals.add(p.order_local);
    const sl = rec(p.covers).session_local;
    if (typeof sl === "string" && sl !== "") locals.add(sl);
  }
  const localIds = [...locals];
  const maps = localIds.length > 0 ? await localdb.entityMap.bulkGet(localIds).catch(() => []) : [];
  const canonicalOf = new Map<string, string>();
  maps.forEach((m) => {
    if (m && m.tenant_id === tenantId) canonicalOf.set(m.local_entity_id, m.canonical_id);
  });
  const resolve = (local: string) => canonicalOf.get(local) ?? null;
  const refused = new Set<string>();
  for (const o of ops) {
    if (o.scope.tenant_id !== tenantId || (o.scope.branch_id ?? null) !== (branchId ?? null)) continue;
    const p = rec(o.payload);
    const ids = new Set<string>();
    if (o.operation_type === "takeaway_sale") {
      if (!p.payment_intent && p.paid !== true) continue; // a send-only sale carries no payment
      for (const id of [o.canonical_entity_id, o.local_entity_id]) if (id) ids.add(id);
      if (o.local_entity_id && resolve(o.local_entity_id)) ids.add(resolve(o.local_entity_id) as string);
    } else if (o.operation_type === "pay_table" || o.operation_type === "on_account_table") {
      for (const id of settleCoveredIds(o, resolve)) ids.add(id);
    } else {
      if (typeof p.order_id === "string") ids.add(p.order_id);
      if (typeof p.order_local === "string") {
        ids.add(p.order_local);
        if (resolve(p.order_local)) ids.add(resolve(p.order_local) as string);
      }
    }
    const prec = settlePrecedence(o, snapshotAt);
    if (prec === "reflected") continue;
    if (prec === "refused") {
      if (o.status !== "cancelled") for (const id of ids) refused.add(id);
      continue;
    }
    const status = o.operation_type.startsWith("on_account") ? "on_account" : "paid";
    for (const id of ids) out.set(id, status);
  }
  // A valid settlement of an order outranks a refused one of the same order (e.g. a refused leg, then Pay).
  for (const id of refused) if (!out.has(id)) out.set(id, PAYMENT_REFUSED);
  return out;
}
