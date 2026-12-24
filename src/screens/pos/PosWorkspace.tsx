// The POS workspace: access gate, shift lifecycle, and the Takeaway route.
//
// Composition only - the business rules live in `lib/pos/*` and the two stores.
// The order of the guards below is the order the server would refuse in, so what
// the cashier sees always matches what would happen if they pressed on anyway.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Card, EmptyState, ErrorState, Skeleton, type Gate } from "@/components/ui";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { ToastProvider, useToast } from "@/components/toast";
import { KeyboardProvider, useShortcuts } from "@/lib/keyboard/provider";
import { ShortcutHelp } from "@/components/pos/ShortcutHelp";
import { PosShell, type PosRoute } from "@/layouts/PosShell";
import { PosStatusBar } from "@/components/pos/PosStatusBar";
import { CategoryNavigation } from "@/components/pos/CategoryNavigation";
import { ALL_CATEGORIES, stepCategory } from "@/lib/pos/categories";
import { MenuItemGrid } from "@/components/pos/MenuItemGrid";
import { CategoryPicker, type CategoryPickerEntry } from "@/components/pos/CategoryPicker";
import { CustomGrid } from "@/components/pos/grid/CustomGrid";
import { readLayout } from "@/lib/pos/grid/storage";
import { isUsableLayout } from "@/lib/pos/grid/model";
import {
  autoPrintCollectionTicket,
  buildCollectionTicket,
  collectionLinesFromReceipt,
  printCollectionTicketNow,
  readCollectionSettings,
} from "@/lib/pos/collectionTicket";
import { CartPanel } from "@/components/pos/CartPanel";
import { ModifierDialog } from "@/components/pos/ModifierDialog";
import { LineNoteDialog } from "@/components/pos/LineNoteDialog";
import { PaymentDialog } from "@/components/pos/PaymentDialog";
import { EndShiftDialog, OpenShiftDialog, ShiftReportDialog } from "@/components/pos/ShiftDialog";
import { TransferDialog } from "@/components/pos/TransferDialog";
import { PendingTransfersBanner } from "@/components/pos/PendingTransfersBanner";
import { TransferCenterModal } from "@/components/pos/TransferCenterModal";
import { ForceEndShiftModal } from "@/components/pos/ForceEndShiftModal";
import { ForceEndShiftBrowser } from "@/components/pos/ForceEndShiftBrowser";
import { ForceEndIncomingBanner } from "@/components/pos/ForceEndIncomingBanner";
import { ReceiptModal } from "@/screens/pos/ReceiptPreview";
import { KitchenTicketLayer } from "@/screens/pos/KitchenTicketPreview";
import { Modal } from "@/components/overlays";
import { CurrentOrderPanel } from "@/components/pos/CurrentOrderPanel";
import { OrdersModal } from "@/components/pos/OrdersModal";
import { OpenTablesModal } from "@/components/pos/OpenTablesModal";
import { selectOpenTables } from "@/lib/pos/openTables";
import { loadFloorLayout, tableSectionMap } from "@/lib/pos/floor";
import { DeliveryModal } from "@/components/pos/DeliveryModal";
import { ReverseOrderDialog } from "@/components/pos/ReverseOrderDialog";
import { hydrateRefundProofs } from "@/lib/pos/refundProofHydration";
import { orderOnAccountOffline, takeawaySaleOpId } from "@/lib/offline/orderOnAccountOffline";
import { useShiftOrders, selectedShiftOrder, notifyPosSettled } from "@/state/shiftOrders";
import {
  DINE_IN_PAY_FROM_TABLE_MESSAGE,
  LOCAL_PAYMENT_CHECK_FAILED_MESSAGE,
  LOCAL_PAYMENT_PENDING_MESSAGE,
  LOCAL_PAYMENT_REFUSED_MESSAGE,
} from "@/lib/pos/orderDue";
import { unresolvedLocalOrderSettle } from "@/lib/offline/payOrderOffline";
import { canSettleOrder, reversalActionFor } from "@/lib/pos/orderActions";
import { buildShiftReportLines, itemReductionsFromReport, type ShiftReportDetail } from "@/lib/pos/shiftReport";
import { paymentSummary } from "@/lib/pos/paymentBreakdown";
import { buildReceipt } from "@/lib/receipt";
import { readOrderReceiptLines, readSettledOrder } from "@/lib/pos/deliverySettlement";
import { readSavedRate } from "@/lib/pos/savedRate";
import type { TableBill } from "@/types/tables";
import { autoPrintRoundSlip, reprintRoundSlip, roundSlipFromBill, type RoundSlipLine } from "@/lib/pos/roundSlip";
import { isNativeAvailable, listPrinters, printReport } from "@/lib/nativePrinting";
import { resolvePrintRouteCached } from "@/lib/pos/printRouteResolver";
import { resolveRouteTarget } from "@/lib/pos/printTarget";
import { formatMoney } from "@/lib/currency";
import type { VoidAction } from "@/lib/pos/deliveryOrderManagement";
import type { ShiftOpenOrder } from "@/lib/pos/shiftOrderSummary";
import { Input, Button } from "@/components/ui";
import { securityReconnect, useSession } from "@/state/session";
import { CAPTURE_LOCK_MESSAGE } from "@/lib/security/captureLock";
import { resolveBranchId } from "@/lib/branch";
import { runReconnectDrain } from "@/lib/offline/reconnectDrain";
import { usePosContext } from "@/state/pos";
import { requireOpenShiftId, useShift } from "@/state/shift";
import { selectItemCount, selectSubtotal, useCart, type CartOwner } from "@/state/cart";
import { OrderCarousel } from "@/components/pos/OrderCarousel";
import { filterItems, loadPosMenu, cacheMenu, readCachedMenu, usableCategories, withSearchIndex, type SearchableItem } from "@/lib/pos/menu";
import { MENU_CHANGED_EVENT } from "@/lib/menu/events";
import { groupsForItem, requiresChoice } from "@/lib/pos/modifiers";
import { hasIngredients, kitchenNoteFor, type ItemOptionsResult } from "@/lib/pos/itemOptions";
import { readPosFeatures } from "@/lib/pos/posFeatures";
import { buildSubmitPayload, cartSubtotal, submitOrder, submitPayloadToCartLines, type SubmitOrderPayload } from "@/lib/pos/orders";
import { payOrder, withDeadline, isAmbiguousOutcome, INTERACTIVE_MONEY_DEADLINE_MS, type PaymentMethod } from "@/lib/pos/payments";
import { takeawayPayOpId, TAKEAWAY_PAY_OP_VERSION } from "@/lib/offline/opIdentity";
import { appDrain } from "@/lib/offline/syncWorker";
import { OFFLINE_DRAINED_EVENT } from "@/lib/offline/reconnectDrain";
import { completePayment, completeOnAccountReceipt, tenderTotalFor } from "@/lib/pos/paymentCompletion";
import { completeOnAccount, createOnAccountLatch, performOnAccount, type OnAccountVerdict } from "@/lib/pos/onAccount";
import { useCustomerPicker } from "@/state/customerPicker";
import { CustomerConflictDialog } from "@/components/pos/CustomerConflictDialog";
import type { DiscountType } from "@/lib/pos/discounts";
import { getShiftExpected } from "@/lib/pos/shifts";
import { classifyError } from "@/lib/pos/errors";
import type { ReceiptData } from "@/lib/receipt";
import { useReceipt, shouldShowReceipt } from "@/state/receipt";
import { useKitchenTicket } from "@/state/kitchenTicket";
import { buildKitchenTicket, type KitchenSourceLine } from "@/lib/pos/kitchenPrinter";
import { autoPrintKitchenTicket, autoPrintReceipt } from "@/lib/pos/autoPrintRun";
import type { ResolverOrderSource } from "@/lib/pos/printRouting";
import { useDineInWorkspace } from "@/screens/pos/DineInWorkspace";
import { dineInBottomBar } from "@/lib/pos/dineInActions";
import { canApproveTransfer, canCancelOrders, canCreateTransfer, canFinalizeForceEndShift, canForceTransfer, canRequestForceEndShift, canViewDelivery, canViewFloor, canViewOrders, canViewTables, canViewTransfers } from "@/lib/pos/access";
import { useDeliveryWorkspace } from "@/screens/pos/DeliveryWorkspace";
import { useTables } from "@/state/tables";
import { prewarmFloorCache, floorPrewarmCached } from "@/state/floor";
import { prewarmDeliveryQueue } from "@/lib/offline/deliveryQueueOffline";
import { isTransportFailure } from "@/lib/offline/posTxnSync";
import { FEATURES, hasFeature } from "@/lib/features";
import { loadOperationalProviders } from "@/lib/pos/deliveryProviderCapture";
import { cacheDeliveryProviders } from "@/lib/offline/db";
import { useCustomers } from "@/state/customers";
import { type CurrencyCode } from "@/lib/currency";
import { readCachedFloor } from "@/lib/offline/db";
import { onDrainRequested, summarizeOperations } from "@/lib/offline/operationLog";
import { useOperationalBranch } from "@/state/operationalBranch";
import { addPosOfflineTxn, getPosOfflineTxnByOp, listResumablePosTxns, pendingPosTxnCount, updatePosOfflineTxn, type PosOfflineTxn } from "@/lib/offline/db";
import { isBackendReachable, lastKnownReachable, subscribeReachability } from "@/lib/offline/reachability";
import { useActivePaymentMethods } from "@/lib/pos/useActivePaymentMethods";
import { isPersistableBranchName, savePosSessionSnapshot } from "@/lib/offline/posSession";
import { canSeeDrawer, loadOfflineDrawerView } from "@/lib/pos/offlineDrawer";
import { currentCustomerScope, hydrateBranchCustomers } from "@/lib/offline/customerCache";
import { drainParkedUsers } from "@/lib/offline/parkedDrain";
import { markStart, recordSince } from "@/lib/perf/timings";
import { isLocalShiftId, resolveOperationalShift } from "@/lib/offline/shiftIdentity";
import { syncPosTxns } from "@/lib/offline/posTxnSync";
import { getDeviceIdentity } from "@/lib/device";
import { evaluateDineinOfflineReady, type DineinScope } from "@/lib/offline/dineinOffline";
import { getFullscreen, restoreWindowState, toggleFullscreen, trackWindowState } from "@/lib/window/state";
import { roleLabel } from "@/lib/permissions";
import { RcDiagnosticStrip } from "@/components/pos/RcDiagnosticStrip";
import { rcDiagnosticsOn, rcLogSnapshot, rcLogNav, rcContextCachePresent, rcAccessInputs, rcSetFloorHydrate, rcFloorHydrate, type RcAccessSnapshot } from "@/lib/rcDiagnostics";
import type { CartLine, DeliveryFeeCashTreatment, MenuData, ModifierGroup, ModifierOption, SelectedModifier, ShiftExpected, ShiftReport, SubmitOrderResult } from "@/types/pos";

const EMPTY_MENU: MenuData = { categories: [], items: [], groups: [], options: [], groupsByItem: {} };

export function PosWorkspace() {
  return (
    <KeyboardProvider>
      <ToastProvider>
        <ErrorBoundary label="POS">
          <PosWorkspaceInner />
        </ErrorBoundary>
        {/* Outside the boundary and the screen's loading states on purpose.
            Both documents are presented at the moment a server call returns,
            while the workspace is busy refreshing what that call changed - the
            exact condition that lost Level 2D's receipt. */}
        <ReceiptLayer />
        <KitchenTicketLayer />
        <ShortcutHelp />
      </ToastProvider>
    </KeyboardProvider>
  );
}

function PosWorkspaceInner() {
  const navigate = useNavigate();
  const toast = useToast();
  const session = useSession();
  const pos = usePosContext();
  const shiftStore = useShift();
  const cart = useCart();

  const currency: CurrencyCode = session.currency.primary;
  const rate = session.currency.rate;
  // Backend REACHABILITY, not navigator.onLine, is what "online" must mean here:
  // a physical Wi-Fi drop on Windows/WebView2 leaves navigator.onLine === true, so
  // it can never be the deciding authority. Optimistic until the first probe so a
  // healthy terminal never flickers offline on mount; corrected within a probe on
  // a real outage. Gates the Online badge and every server-only affordance.
  const [backendReachable, setBackendReachable] = useState(true);
  const online = session.online && !session.offlineMode && backendReachable;

  // rc.12 — an offline End Shift the server REFUSED (e.g. orders still open): the shift is open again on
  // this device. Tell the operator once, with the server's reason (never a silent re-appearing shift).
  const closeRefused = shiftStore.closeRefused;
  useEffect(() => {
    if (!closeRefused) return;
    useShift.getState().clearCloseRefused();
    toast.push({ tone: "warning", message: "Previous shift is still open", detail: closeRefused.message });
  }, [closeRefused, toast]);

  // --- menu ------------------------------------------------------------------
  const [menu, setMenu] = useState<MenuData>(EMPTY_MENU);
  const [menuState, setMenuState] = useState<"loading" | "ready" | "error">("loading");
  const [menuError, setMenuError] = useState<string | null>(null);
  const [menuStale, setMenuStale] = useState<string | null>(null);
  const [category, setCategory] = useState<string>(ALL_CATEGORIES);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  // Categorized cashier view drill state: false shows the category cards, true
  // shows the chosen category's items. Read ONLY when `categorizedActive` (a
  // terminal-local, default-OFF choice computed below); the default and
  // customized layouts never consult it, so with the switch off nothing here
  // changes what the till renders.
  const [menuDrilled, setMenuDrilled] = useState(false);

  const tenantId = pos.tenantId;
  // Normal-checkout payment methods: the same Phase B catalog Split Bill uses,
  // Cash-only when offline. Fed to PaymentDialog so Takeaway Pay shows the tenant's
  // active methods instead of Cash-only.
  const activePaymentMethods = useActivePaymentMethods(tenantId, online);

  // Offline-first recovery — which tenant|OU menu is on screen, and the latest request (a late reply for
  // an older OU must never replace the current OU's menu).
  const menuShownKey = useRef<string | null>(null);
  const menuRequest = useRef(0);
  const fetchMenu = useCallback(async () => {
    if (!tenantId) return;
    const key = `${tenantId}|${pos.branch.id ?? ""}`;
    const req = ++menuRequest.current;
    const t0 = markStart();
    // LOCAL FIRST: the cached menu (tenant + OU scoped) renders before any network call. A refresh of a
    // menu already on screen (focus / Menu Builder save) never blanks it into a skeleton.
    if (menuShownKey.current !== key) {
      const cached = pos.branch.id ? await readCachedMenu(tenantId, pos.branch.id).catch(() => null) : null;
      if (req !== menuRequest.current) return;
      if (cached) {
        setMenu(cached.menu);
        setMenuStale(cached.cachedAt);
        setMenuError(null);
        setMenuState("ready");
        menuShownKey.current = key;
        recordSince("menu.render", t0);
      } else {
        setMenuError(null);
        setMenuState("loading");
      }
    }
    // A backend already known to be unreachable is not asked at all.
    if (lastKnownReachable() === false) {
      if (menuShownKey.current !== key) {
        setMenuError("This menu has not been downloaded to this device yet. Connect once to load it.");
        setMenuState("error");
      }
      return;
    }
    try {
      // The SELL surface reads the authoritative OU projection (pos_menu) for the
      // operator's branch, so the till only ever offers items this OU can sell.
      const data = await loadPosMenu(pos.branch.id);
      if (req !== menuRequest.current) return;
      const first = menuShownKey.current !== key;
      setMenu(data);
      setMenuStale(null);
      setMenuError(null);
      setMenuState("ready");
      menuShownKey.current = key;
      if (first) recordSince("menu.render", t0);
      if (pos.branch.id) void cacheMenu(data, tenantId, pos.branch.id);
    } catch (e) {
      if (req !== menuRequest.current) return;
      // The cached menu stays on screen; only a till with nothing to show reports the failure.
      if (menuShownKey.current === key) return;
      setMenuError(classifyError(e).message);
      setMenuState("error");
    }
  }, [tenantId, pos.branch.id]);

  // Load on open, and re-run whenever the OU (branch) changes — `fetchMenu`
  // depends on `pos.branch.id`, so switching OU refetches that OU's menu.
  useEffect(() => {
    if (pos.allowed && tenantId) void fetchMenu();
  }, [pos.allowed, tenantId, fetchMenu]);

  // Refresh when the window regains focus / becomes visible (a menu edited on
  // the web or another device appears without a manual reload) and when a local
  // Menu Builder save announces a change. This only replaces the MENU list; it
  // never touches the active cart, selected category, or search.
  useEffect(() => {
    if (!pos.allowed || !tenantId) return;
    const refresh = () => {
      if (document.visibilityState === "visible") void fetchMenu();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener(MENU_CHANGED_EVENT, refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener(MENU_CHANGED_EVENT, refresh);
    };
  }, [pos.allowed, tenantId, fetchMenu]);

  // Pre-hydrate Dine-In operational data (table map + published FLOOR layout) during NORMAL online POS
  // use, so the table List AND the visual Floor Map are offline-ready WITHOUT the operator opening the
  // Map online first. `prewarmFloorCache` AWAITS + confirms the durable write (unlike the store's
  // fire-and-forget), so floorCache=READY is truthful — the rc.4 gap was the operator disconnecting
  // before the async write landed, with no READY signal to wait on. No-op / clean offline.
  const [floorCacheReady, setFloorCacheReady] = useState<boolean | null>(null);
  useEffect(() => {
    if (!pos.allowed || !tenantId || !pos.branch.id) return;
    const ctx = { tenantId, branchId: pos.branch.id };
    let active = true;
    // Reflect the CURRENT durable floor-cache presence (online OR offline / cold restart) for the diagnostic.
    void readCachedFloor(tenantId, pos.branch.id)
      .then((c) => { if (active) setFloorCacheReady(c != null); })
      .catch(() => {});
    if (online) {
      if (canViewTables(pos.access).allowed) void useTables.getState().refresh(ctx);
      if (!canViewFloor(pos.access).allowed) {
        // The floor READ entitlement (pos.tables.view + the pos.floor_map sub-feature) — NOT the
        // designer/manage authority. If this is false the Map toggle is also absent, so there is
        // nothing to pre-hydrate; the diagnostic records WHY rather than silently doing nothing.
        rcSetFloorHydrate("SKIP_ACCESS");
      } else {
        rcSetFloorHydrate("LOADING");
        void (async () => {
          // Retry a TRANSIENT failure (a slow cross-region floor RPC, or one dropped mid-flight as the
          // link degrades) so a single online session reliably reaches a present cache — the operator's
          // "wait for floorCache=READY" is then dependable. Bounded; stops as soon as the cache is present.
          for (let attempt = 0; attempt < 5 && active; attempt++) {
            const r = await prewarmFloorCache(ctx);
            if (!active) return;
            rcSetFloorHydrate(r);
            if (floorPrewarmCached(r)) {
              setFloorCacheReady(true);
              return;
            }
            await new Promise((res) => setTimeout(res, 1500));
          }
        })();
      }
    }
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pos.allowed, tenantId, pos.branch.id, online]);

  // --- shift -----------------------------------------------------------------
  const userId = pos.userId;
  useEffect(() => {
    // Pass the live branch/OU so a pending offline-opened shift is restored on mount
    // ONLY for this exact context (never a sibling branch/OU's pending shift).
    if (pos.allowed && tenantId && userId) {
      const t0 = markStart();
      void shiftStore.refresh(tenantId, userId, pos.branch.id).then(() => recordSince("shift.restore", t0));
    }
    // The store is a stable zustand reference; re-running on it would loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pos.allowed, tenantId, userId, pos.branch.id]);

  const shiftId = requireOpenShiftId(shiftStore.shift);

  // Offline-first recovery (Bug 12) — the provisional local drawer of the ACTIVE shift (no network).
  const loadOfflineDrawer = useCallback(async () => {
    const s = useShift.getState();
    const dev = getDeviceIdentity();
    return loadOfflineDrawerView({
      shiftId: s.shift?.id ?? "",
      pendingLocal: Boolean(s.pendingLocalId),
      openingCashAmount: Number(s.shift?.opening_cash_amount ?? 0),
      openingCurrency: currency,
      openedAt: s.shift?.opened_at ?? null,
      scope: { tenantId: tenantId ?? "", branchId: pos.branch.id, cashierUserId: userId ?? "", deviceId: dev.device_id, terminalId: dev.terminal_id ?? null },
      usdRate: rate,
    });
  }, [currency, tenantId, pos.branch.id, userId, rate]);

  // Pre-hydrate the Delivery ORDERS queue during normal online POS use, so Delivery → Orders is
  // offline-ready WITHOUT the operator opening it online first. MUST use the SAME shiftId the Orders
  // tab reads with, so the snapshot key matches (shift-scoped when a shift is open, else today).
  // Online-only, write-through to the durable snapshot; a no-op offline.
  useEffect(() => {
    if (!pos.allowed || !tenantId || !pos.branch.id || !online) return;
    // Offline-first recovery (Bug 11) — provision the branch's existing customers + addresses for
    // offline search / selection (bounded, once per OU per run, RLS-scoped like the online search).
    void currentCustomerScope().then((scope) => hydrateBranchCustomers(scope)).catch(() => undefined);
    if (!canViewOrders(pos.access).allowed) return;
    void prewarmDeliveryQueue({ tenantId, branchId: pos.branch.id, shiftId, now: new Date() });
    // rc.9 — mirror the branch's AUTHORIZED operational provider catalog (server-gated by feature +
    // permission + exact OU) so a previously-synced provider can be chosen offline. Read-only; a refusal
    // (no permission / feature off) simply caches nothing.
    if (hasFeature(pos.access.features, FEATURES.POS_DELIVERY_PROVIDERS)) {
      const branch = pos.branch.id;
      void loadOperationalProviders(branch)
        .then((rows) => cacheDeliveryProviders(rows, tenantId, branch))
        .catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pos.allowed, tenantId, pos.branch.id, shiftId, online]);

  // --- offline: backend reachability probe (qualifies the Online badge) -------
  // A short, non-mutating probe is the deciding authority for connectivity, never
  // navigator.onLine. Runs on mount, on a slow interval, and on the browser's own
  // online/offline transitions (the latter only as a hint that triggers a probe).
  useEffect(() => {
    let live = true;
    const probe = () => {
      void isBackendReachable().then((r) => {
        if (live) setBackendReachable(r);
      });
    };
    // 1.0.38 (PERF R1) — the poll feeds the SHARED reachability store, and every verdict CHANGE the store
    // publishes (a per-action re-check, a transport error or answer seen by the Supabase client, a browser
    // offline event) reaches the badge and Dine-In's `input.online` at once, not up to one poll later.
    const unsubscribe = subscribeReachability((r) => {
      if (live) setBackendReachable(r);
    });
    probe();
    const id = window.setInterval(probe, 20_000);
    const onOnline = () => probe();
    const onOffline = () => {
      if (live) setBackendReachable(false);
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      live = false;
      unsubscribe();
      window.clearInterval(id);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  // --- offline: durable POS-session snapshot writer ---------------------------
  // Persist the last-known-valid POS session whenever we hold an AUTHORITATIVE
  // online context: a server-confirmed open shift and a resolved, named branch.
  // This is the ONLY writer and it only ever runs online, so the snapshot can
  // never contain anything the server did not confirm. An offline restart then
  // restores exactly this - same shift id, same branch - and nothing else; the
  // shift store drops it again the moment a live read shows no open shift.
  useEffect(() => {
    if (!online) return;
    const shift = shiftStore.shift;
    if (!shift || shift.status !== "open") return;
    // rc.14 (F4) — a shift opened OFFLINE is not server-confirmed: never persist it as one (a later offline
    // restore would present its LOCAL id as canonical, and sales captured under it would replay unmapped).
    if (shiftStore.pendingLocalId) return;
    if (!tenantId || !userId || !pos.branch.id) return;
    if (!isPersistableBranchName(pos.branch.name)) return;
    let live = true;
    void isLocalShiftId(shift.id).then((local) => {
      if (!live || local) return;
      savePosSessionSnapshot({
      version: 1,
      source: "server",
      savedAt: Date.now(),
      device_id: getDeviceIdentity().device_id,
      tenant_id: tenantId,
      cashier_user_id: userId,
      branch_id: pos.branch.id,
      branch_name: pos.branch.name,
      currency,
      shift: {
        id: shift.id,
        status: "open",
        opened_at: shift.opened_at,
        opening_cash_amount: shift.opening_cash_amount,
        branch_id: shift.branch_id,
      },
      });
    });
    return () => {
      live = false;
    };
  }, [online, shiftStore.shift, shiftStore.pendingLocalId, tenantId, userId, pos.branch.id, pos.branch.name, currency]);

  // --- offline: queue state + reconnect replay --------------------------------
  const [offlinePending, setOfflinePending] = useState(0);
  const [resumable, setResumable] = useState<PosOfflineTxn[]>([]);
  const refreshOfflineQueue = useCallback(async () => {
    setOfflinePending(await pendingPosTxnCount().catch(() => 0));
    setResumable(await listResumablePosTxns(tenantId, pos.branch.id, userId).catch(() => []));
  }, [tenantId, pos.branch.id, userId]);

  // The ONE offline-drain path, shared by BOTH reconnect triggers below (the browser
  // `online` event / already-online mount, and the backend-reachability probe). It
  // always replays under the SERVER-AUTHORITATIVE context:
  //   * if we were in offline mode it rehydrates first and STOPS on a failed
  //     rehydration - it never falls through to replay under stale session state;
  //   * it then derives tenant / cashier / branch FRESH from the session store, so an
  //     OU switch or access revocation on reconnect cannot bind offline work to the
  //     old OU (the pre-reconnect closure values are never used for replay).
  // syncPosTxns is single-flight, so two triggers racing coalesce into one safe pass
  // that is already running under fresh context - the loser simply no-ops.
  // 1.0.41 (BUG 03 RC-A) — the drain is owned by the APP-LEVEL sync worker (lib/offline/syncWorker), started
  // once after sign-in, so Settings → Sync Center can sync with the POS closed. This screen only ASKS for that
  // same pass (identical sequence and server-authoritative context: see syncWorker.pass) and re-reads its own
  // queue display when any pass finishes (OFFLINE_DRAINED_EVENT, scoped below to the live context).
  const drainWithFreshContext = useCallback(
    async (trigger: "reconnect" | "backend-returned" | "periodic" | "operator-retry") => {
      await appDrain(trigger);
    },
    [],
  );
  useEffect(() => {
    const onDrained = () => {
      void refreshOfflineQueue();
      // 1.0.44 (BUG-02) - payments taken offline have just reached Breadee: re-read the drawer they belong to.
      void useShift.getState().refreshCashBox().catch(() => undefined);
    };
    window.addEventListener(OFFLINE_DRAINED_EVENT, onDrained);
    return () => window.removeEventListener(OFFLINE_DRAINED_EVENT, onDrained);
  }, [refreshOfflineQueue]);

  useEffect(() => {
    void refreshOfflineQueue();
    const run = () => {
      void drainWithFreshContext("reconnect");
    };
    // Drain on mount when we are already online, and whenever `online` flips true.
    // This covers reopening the app ONLINE after an offline restart (the OS fires no
    // `online` event because connectivity never dropped in this process), so a
    // pending offline-opened shift + its queued sale still sync without a manual
    // action. The drain re-reads fresh context and syncPosTxns is single-flight, so a
    // redundant call racing the reachability effect replays once, under fresh context.
    if (online) run();
    window.addEventListener("online", run);
    return () => window.removeEventListener("online", run);
  }, [online, refreshOfflineQueue, drainWithFreshContext]);

  // Reconnect that the browser's `online` event cannot see: on Windows/WebView2 a
  // backend outage can leave navigator.onLine === true, so "the backend came back"
  // is detected by the reachability probe, not an `online` event. Same drain path.
  const prevReachableRef = useRef(backendReachable);
  useEffect(() => {
    const becameReachable = backendReachable && !prevReachableRef.current;
    prevReachableRef.current = backendReachable;
    if (!becameReachable) return;
    void drainWithFreshContext("backend-returned");
  }, [backendReachable, drainWithFreshContext]);

  // 1.0.38 (C2/D5) operator-retry + 45 s periodic triggers: 1.0.41 moved both into the app-level sync worker
  // (lib/offline/syncWorker.startSyncWorker), unchanged in behaviour, so they also run with the POS closed.

  // --- window ----------------------------------------------------------------
  useEffect(() => {
    void restoreWindowState();
    let dispose: (() => void) | undefined;
    void trackWindowState().then((d) => {
      dispose = d;
    });
    return () => dispose?.();
  }, []);

  // Fullscreen label state. Initialised from the PLATFORM and refreshed from
  // the platform after every toggle - toggleFullscreen() returns the re-read
  // native state, so a denied or failed toggle leaves the label truthful
  // rather than flipping a fiction. Toggling is a pure window operation: no
  // cart, shift, order or printer state is anywhere near this path.
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    let live = true;
    void getFullscreen().then((f) => {
      if (live) setFullscreen(f);
    });
    return () => {
      live = false;
    };
  }, []);
  const doToggleFullscreen = useCallback(() => {
    void toggleFullscreen().then(setFullscreen);
  }, []);

  // --- pending sync badge ----------------------------------------------------
  // 1.0.38 — the operation log is the source of truth (the legacy outbox it used to count is dormant and
  // quarantined, so the badge read 0 while offline work was pending). Scoped to tenant + the operational
  // branch; counts every unsettled state incl. Needs Attention and not-yet-staged legacy captures.
  const [pending, setPending] = useState(0);
  // 1.0.42 (DESK-O4) — work queued on this device for OTHER branches: the footer says so instead of "nothing
  // queued" while the operator looks at a branch whose own queue is empty.
  const [pendingElsewhere, setPendingElsewhere] = useState(0);
  const badgeBranchId = pos.branch.id;
  useEffect(() => {
    if (!tenantId) {
      setPending(0);
      setPendingElsewhere(0);
      return;
    }
    let live = true;
    const tick = () =>
      Promise.all([
        summarizeOperations({ tenantId, branchId: badgeBranchId ?? undefined }, { includeSynced: false }),
        badgeBranchId ? summarizeOperations({ tenantId }, { includeSynced: false }) : Promise.resolve(null),
      ])
        .then(([s, all]) => {
          if (!live) return;
          setPending(s.unsettled);
          setPendingElsewhere(all ? Math.max(0, all.unsettled - s.unsettled) : 0);
        })
        .catch(() => {});
    tick();
    const id = window.setInterval(tick, 15_000);
    return () => {
      live = false;
      window.clearInterval(id);
    };
  }, [tenantId, badgeBranchId]);

  // --- derived menu views ----------------------------------------------------
  const indexed = useMemo(() => withSearchIndex(menu.items), [menu.items]);
  const categories = useMemo(() => usableCategories(menu), [menu]);
  const visibleItems = useMemo(
    () => filterItems(indexed, category === ALL_CATEGORIES ? null : category, query),
    [indexed, category, query],
  );
  const categoryCounts = useMemo(() => {
    const counts: Record<string, number> = { [ALL_CATEGORIES]: menu.items.length };
    for (const item of menu.items) {
      if (item.category_id) counts[item.category_id] = (counts[item.category_id] ?? 0) + 1;
    }
    return counts;
  }, [menu.items]);
  // The category cards for the categorized view. Built from the SAME
  // `categories`/`categoryCounts` the default strip uses - the "All items" card
  // mirrors the strip's leading "All items" chip - so the drill-down can never
  // present a category the strip would not, nor in a different order.
  const categoryPickerEntries = useMemo<CategoryPickerEntry[]>(
    () => [
      { id: ALL_CATEGORIES, name: "All items", count: categoryCounts[ALL_CATEGORIES] ?? menu.items.length },
      ...categories.map((c) => ({ id: c.id, name: c.name, count: categoryCounts[c.id] ?? 0 })),
    ],
    [categories, categoryCounts, menu.items.length],
  );
  const optionsByGroup = useMemo(() => {
    const map: Record<string, ModifierOption[]> = {};
    for (const o of menu.options) (map[o.modifier_group_id] ??= []).push(o);
    return map;
  }, [menu.options]);
  const itemsNeedingChoice = useMemo(() => {
    const set = new Set<string>();
    for (const item of menu.items) {
      if (requiresChoice(item.id, menu.groupsByItem, menu.groups)) set.add(item.id);
    }
    return set;
  }, [menu.items, menu.groupsByItem, menu.groups]);

  // --- the customized cashier layout ------------------------------------------
  //
  // OPT-IN, AND OFF FOR EVERY EXISTING INSTALLATION. `readLayout` returns a
  // disabled layout for a terminal that has never opened the designer, for one
  // whose stored blob cannot be parsed, and for one written by a newer build -
  // so every path that is not "somebody deliberately configured this" lands on
  // the DEFAULT POS, unchanged.
  //
  // `isUsableLayout` is checked here as well as in the designer. The designer
  // refuses to SAVE a broken layout; this refuses to RENDER one, which covers
  // the cases a save-time check cannot - a layout written by an older build, or
  // hand-edited storage. A cashier meets the familiar screen rather than a
  // half-drawn one.
  //
  // Read once per mount. POS is a top-level route outside the app Shell, so
  // leaving for Settings and coming back remounts this component and re-reads -
  // which is exactly the cadence a decision nobody makes during service needs.
  const gridLayout = useMemo(() => readLayout({ tenantId, branchId: pos.branch.id }), [tenantId, pos.branch.id]);
  const customLayoutActive = gridLayout.enabled && isUsableLayout(gridLayout);

  /** The canonical menu by id - what a custom button resolves its price from. */
  const itemsById = useMemo(() => new Map(indexed.map((i) => [i.id, i])), [indexed]);

  /** `menu_items.id` -> `menu_categories.id`, for station routing. */
  const categoryByItemId = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const item of menu.items) map.set(item.id, item.category_id ?? null);
    return map;
  }, [menu.items]);

  const subtotal = useMemo(() => selectSubtotal(cart.lines), [cart.lines]);
  const itemCount = useMemo(() => selectItemCount(cart.lines), [cart.lines]);

  // --- dialogs ---------------------------------------------------------------
  const [pickerItem, setPickerItem] = useState<{ item: SearchableItem; price: number; groups: ModifierGroup[] } | null>(null);
  const [noteKey, setNoteKey] = useState<string | null>(null);
  /**
   * The ORDER-level note for the takeaway order - a whole-order instruction
   * ("Customer picking up at 7", "Call when ready"), DISTINCT from an item's
   * `kitchen_note`. It rides the EXISTING `orderNote -> buildSubmitPayload ->
   * pos_orders.notes` plumbing; delivery already has its own. The ref lets the
   * latched async submit read the current value without a stale closure, exactly
   * as the cart lines are read live via `useCart.getState()`.
   */
  const [orderNote, setOrderNote] = useState("");
  const orderNoteRef = useRef("");
  const editOrderNote = useCallback((value: string) => {
    orderNoteRef.current = value;
    setOrderNote(value);
  }, []);
  /**
   * What a confirmed payment will settle. Null while the dialog is closed.
   *
   * ONE dialog, ONE handler, ONE `pos_pay_order` call - the intent only says
   * WHICH order the money is for, and it is captured when the operator presses
   * Pay rather than read again at confirm time. A second payment surface for
   * "existing orders" would be a second place for the amount, the discount rules
   * and the receipt to be decided, and they must be decided once.
   */
  const [payIntent, setPayIntent] = useState<{ kind: "draft" } | { kind: "order"; order: ShiftOpenOrder } | null>(null);
  const [payError, setPayError] = useState<string | null>(null);
  // Customer Receivables / On Account. The latch stops a double-tap becoming a
  // second receivable; the picker chooses the customer while the dialog is open.
  const onAccountLatch = useRef(createOnAccountLatch());
  // Reachable online, OR offline when a shift is open (the picker then uses the offline-aware
  // cached-customer adapter; confirmOnAccount captures the receivable locally).
  const onAccountReachable = payIntent !== null && pos.gates.takeOnAccount.allowed && (online || Boolean(shiftId));
  const customerPicker = useCustomerPicker({
    access: pos.access,
    branchId: pos.branch.id,
    online,
    enabled: onAccountReachable,
    // Offline customer CREATE needs only the tenant+cashier (+device, from the device identity)
    // scope the capture resolves — no open shift — so readiness here is simply "authenticated".
    offlineReady: Boolean(tenantId && userId),
    onError: (message) => setPayError(message),
  });
  const [openShiftOpen, setOpenShiftOpen] = useState(false);
  const [endShiftOpen, setEndShiftOpen] = useState(false);
  const [shiftError, setShiftError] = useState<string | null>(null);
  // POS Final W5 (Part 6) — Open-Orders Transfer. `endShiftBlocked` flips true when End Shift
  // is refused because open orders remain, so the End-Shift dialog can offer Transfer.
  const [transferOpen, setTransferOpen] = useState(false);
  const [endShiftBlocked, setEndShiftBlocked] = useState(false);
  const [expected, setExpected] = useState<ShiftExpected | null>(null);
  // Receipt presentation is store-owned and atomic - see `state/receipt.ts`.
  const receiptStore = useReceipt();
  // Phase F (GAP 1): after a cold restart the in-memory receipt is gone; restore the last durable
  // snapshot (staged, not shown) so Ctrl+P can reprint the last device-created transaction offline.
  useEffect(() => {
    void useReceipt.getState().restoreLatest(tenantId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId]);
  // Same arrangement for the kitchen ticket, and for the same reason.
  const kitchenStore = useKitchenTicket();

  // The active shift's orders, held once and read by three surfaces: the top
  // bar's "Orders N", its dropdown, and the right-hand Current Order panel.
  const shiftOrders = useShiftOrders();
  const currentOrder = selectedShiftOrder(shiftOrders);

  // Reload whenever the shift changes - including closing one, where the store
  // invalidates before the request so the previous shift is never on screen.
  useEffect(() => {
    void useShiftOrders.getState().refresh({ tenantId, shiftId, branchId: pos.branch.id });
  }, [tenantId, shiftId, pos.branch.id]);

  /**
   * Re-read the shift's orders after something changed one.
   *
   * `preferId` is the "an order was just created" signal: the new order becomes
   * the Current Order with no reload, route switch or manual refresh. Wired to
   * the existing post-transaction call sites rather than a poller - the events
   * that change an order are already the places this app refreshes on.
   */
  const refreshShiftOrders = useCallback(
    (preferId?: string | null) => {
      void useShiftOrders.getState().refresh({ tenantId, shiftId, branchId: pos.branch.id, preferId });
    },
    [tenantId, shiftId, pos.branch.id],
  );

  // --- operations surfaces ---------------------------------------------------
  const [ordersOpen, setOrdersOpen] = useState(false);
  const [openTablesOpen, setOpenTablesOpen] = useState(false);
  // Desktop 1.0.35 (B2) — the Transfer Center surface, opened from the "Transfer" rail entry.
  const [transferCenterOpen, setTransferCenterOpen] = useState(false);
  // R4 (1.0.36) — the Force End Shift surface, opened from the blocked End-Shift dialog.
  const [forceEndOpen, setForceEndOpen] = useState(false);
  // R4 (1.0.36) — the supervisor Force-End-a-shift browser (another cashier's stuck shift), opened
  // from the "Force-End" rail entry (gated on pos.close_other_shifts + select_recipient).
  const [forceEndBrowserOpen, setForceEndBrowserOpen] = useState(false);
  // Best-effort section names from the PUBLISHED floor for the Open Tables list.
  // Open Tables never DEPENDS on the floor: an empty map just means no section.
  const [openTableSections, setOpenTableSections] = useState<Map<string, string>>(new Map());
  // A slow tick so the "open for" badges age while the surface is watched. Runs
  // only while the modal is open - no global timer.
  const [openTablesNow, setOpenTablesNow] = useState(() => Date.now());
  const [deliveryOpen, setDeliveryOpen] = useState(false);
  /** The order a reversal was started for, and which reversal it is. */
  const [reversing, setReversing] = useState<{ order: ShiftOpenOrder; action: VoidAction } | null>(null);
  /** The just-closed shift's orders, kept so its report can describe it. */
  const [closedShiftOrders, setClosedShiftOrders] = useState<ShiftOpenOrder[]>([]);

  /** Start a reversal. The dialog owns the reason and the mutation. */
  const startReverse = useCallback((order: ShiftOpenOrder) => {
    const action = reversalActionFor(order);
    if (!action) return;
    setReversing({ order, action });
  }, []);

  /**
   * Print any shift order through the MANUAL receipt preview.
   *
   * Shared by the Current Order panel, the Orders modal and the Delivery modal,
   * so one lifecycle produces one document. Built from the SERVER's rows and
   * the order's own currency snapshot; an unpaid order prints as Unpaid with
   * no method, tendered or change invented.
   */
  const printShiftOrder = useCallback(
    async (order: ShiftOpenOrder) => {
      // Phase F (GAP 1): a durable local snapshot of this transaction's receipt (a device-created/settled
      // order), so a locally-known receipt still reprints offline + after restart.
      const presentSnapshot = async (): Promise<boolean> => {
        try {
          const { readReceiptSnapshot } = await import("@/lib/offline/db");
          const snap = (await readReceiptSnapshot(order.order_number ?? order.id.slice(0, 8))) ?? (await readReceiptSnapshot(order.id));
          if (snap?.data) {
            receiptStore.present(snap.data as ReceiptData);
            return true;
          }
        } catch {
          /* fall through */
        }
        return false;
      };
      // 1.0.38 (PERF C4) — offline-first: when the shared reachability store already knows the backend is
      // unreachable, the local snapshot is read FIRST (no request that could hang the reprint). Online is
      // unchanged: the server's rows first, the snapshot only when that read fails.
      if (lastKnownReachable() === false && (await presentSnapshot())) return;
      try {
        // 1.0.42 (P0) — a bill held on this device (offline Dine-In session) reprints from its own captured lines;
        // an unreachable server read falls back to them. Through 1.0.41 a device-only bill could not be reprinted.
        const { readLocalOrderLines } = await import("@/lib/offline/ordersHistoryOffline");
        const own = order.local_pending ? await readLocalOrderLines(order.id).catch(() => null) : null;
        const lines =
          own && own.length > 0
            ? own
            : await readOrderReceiptLines(order.id).catch(async (e) => {
                const l = await readLocalOrderLines(order.id).catch(() => null);
                if (l && l.length > 0) return l;
                throw e;
              });
        const source = (["takeaway", "dine_in", "delivery"].includes(order.order_type)
          ? order.order_type
          : "takeaway") as "takeaway" | "dine_in" | "delivery";
        receiptStore.present(
          buildReceipt({
            businessName: pos.tenantName,
            branchName: pos.branch.name,
            orderType: source === "dine_in" ? "Dine-In" : source === "delivery" ? "Delivery" : "Takeaway",
            orderSource: source,
            staffName: order.staff_name ?? pos.userName,
            orderNumber: order.order_number ?? order.id.slice(0, 8),
            at: order.created_at ? new Date(order.created_at).toLocaleString() : new Date().toLocaleString(),
            paid: order.payment_status === "paid",
            // Reprint the method the order was actually settled with (Part 3).
            // Passing null made the renderer print "Paid - cash" for every
            // reprinted order, including paid card/online/COD sales.
            // 1.0.64 — a device-held Dine-In bill names the method its captured settle recorded (display only).
            method: order.payment_status === "paid" ? order.payment_method ?? order.display_method ?? null : null,
            currency: (order.currency ?? currency) as CurrencyCode,
            lines,
            subtotal: order.subtotal ?? order.total_amount ?? 0,
            discount: order.discount_amount,
            total: order.total_amount ?? 0,
            savedRate: order.exchange_rate ?? null,
            shiftRef: shiftId ? shiftId.slice(0, 8) : null,
            // Read at call time rather than closed over: the table store is
            // declared below this callback, and a name looked up now is the
            // name the map actually holds when the operator pressed Print.
            tableName: order.table_id ? (useTables.getState().map.tables.find((t) => t.id === order.table_id)?.name ?? null) : null,
            customerName: order.order_type === "delivery" ? order.customer_name : null,
          }),
        );
      } catch {
        // Phase F (GAP 1): the server read failed (offline). Fall back to the durable local snapshot.
        // Only a server-only historical order with no local snapshot asks for a reconnect.
        if (await presentSnapshot()) return;
        toast.push({ tone: "warning", message: "This receipt isn't available offline.", detail: "Reconnect to reprint an order that wasn't created on this device." });
      }
    },
    [currency, pos.branch.name, pos.tenantName, pos.userName, receiptStore, shiftId, toast],
  );

  /**
   * Print the end-of-shift report as ONE document.
   *
   * Goes through the same native path as the receipt and the kitchen ticket -
   * one more DOCUMENT, not one more printing system - and is routed by the
   * branch's receipt route. Every figure was already on screen; nothing is
   * recomputed for the paper. A failure is reported and cannot touch the shift,
   * which the server has already closed by this point.
   */
  const printShiftReport = useCallback(
    async (report: ShiftReport, detail: ShiftReportDetail) => {
      if (!isNativeAvailable()) {
        toast.push({ tone: "warning", message: "Printing is available only in the installed Desktop app." });
        return;
      }
      if (!pos.branch.id) {
        toast.push({ tone: "warning", message: "No branch is resolved, so the report cannot be routed." });
        return;
      }
      const [installed, route] = await Promise.all([
        listPrinters(),
        // 1.0.38 (PERF C2) — cache-backed, so the End-Shift report still prints after an OFFLINE close.
        resolvePrintRouteCached({ branchId: pos.branch.id, purpose: "receipt", orderSource: "takeaway" }),
      ]);
      const resolution = route
        ? resolveRouteTarget({ route, installed: installed.ok ? installed.value : [] })
        : ({ kind: "blocked", block: { reason: "no_route" } } as const);
      if (resolution.kind !== "single") {
        toast.push({ tone: "warning", message: "No receipt printer route is configured." });
        return;
      }
      const result = await printReport({
        printerName: resolution.target.windowsName,
        paperWidth: resolution.target.paperWidth,
        copies: 1,
        report: {
          title: "END OF SHIFT REPORT",
          lines: buildShiftReportLines({
            businessName: pos.tenantName,
            branchName: pos.branch.name,
            staffName: pos.userName,
            shiftRef: report.shift_id ? report.shift_id.slice(0, 8) : null,
            openedAt: report.opened_at ? new Date(report.opened_at).toLocaleString() : null,
            closedAt: report.closed_at ? new Date(report.closed_at).toLocaleString() : null,
            currency,
            money: {
              orders: report.orders,
              grossSales: report.gross_sales,
              discounts: report.discounts,
              netSales: report.net_sales,
              cashSales: report.cash_sales,
              cashUsd: report.cash_usd,
              cashLbpOriginal: report.cash_lbp_original,
              openingCash: report.opening_cash,
              cashPayouts: report.cash_payouts,
              expectedCash: report.expected_cash,
              actualCash: report.actual_cash,
              difference: report.difference,
            },
            detail,
            // Phase C — dynamic payment breakdown for the printed PAYMENTS block.
            payments: paymentSummary(report),
            // Part 1 — items reduced/cancelled this shift (null on pre-Part-1 reports).
            itemReductions: itemReductionsFromReport(report.item_reductions),
            note: report.notes,
            fmt: formatMoney,
          }),
        },
      });
      if (result.ok) {
        toast.push({ tone: "success", message: "Print job accepted by Windows.", detail: "Check the printer." });
      } else {
        toast.push({ tone: "warning", message: "The shift is closed. Only the report failed to print.", detail: result.error.message });
      }
    },
    [currency, pos.branch.id, pos.branch.name, pos.tenantName, pos.userName, toast],
  );

  /**
   * THE kitchen-ticket call site. All three routes go through it.
   *
   * One implementation rather than three, for the reason every shared POS
   * decision in this app is shared: three copies would agree today and diverge
   * the first time one of them learned something - and the thing they would
   * diverge about is whether a kitchen is told what to cook.
   *
   * SEPARATE FROM THE SUBMISSION, ON PURPOSE. It runs only after the server has
   * accepted, and it cannot fail its caller: `autoPrintKitchenTicket` has no
   * failure channel at all - every outcome, a native throw included, comes back
   * as a status to display. The lines are the ones that were SUBMITTED, passed
   * in by the caller from a snapshot, never re-read from a bill: on a dine-in
   * table a re-read would put round 1 on round 2's ticket.
   *
   * Declared HERE, above the dine-in and delivery hooks, because both take it as
   * an argument. Order of declaration is load-bearing in a component.
   */
  const printKitchenFor = useCallback(
    async (input: {
      source: ResolverOrderSource;
      orderId: string;
      orderNumber: string;
      batchNo?: number | null;
      tableName?: string | null;
      customerName?: string | null;
      orderNote?: string | null;
      lines: KitchenSourceLine[];
    }) => {
      const ticket = buildKitchenTicket({
        businessName: pos.tenantName,
        branchName: pos.branch.name,
        staffName: pos.userName,
        orderNumber: input.orderNumber,
        source: input.source,
        at: new Date().toLocaleString(),
        // THE CATEGORY IS RESOLVED HERE, ONCE, for all three routes.
        //
        // Each route hands over the lines it submitted and the canonical item id
        // on each of them; the CATEGORY comes from the menu this workspace has
        // already loaded. Resolving it in each route instead would mean three
        // lookups against three menus, and what they would eventually disagree
        // about is which station cooks a dish.
        lines: input.lines.map((line) => ({
          ...line,
          categoryId: line.menuItemId ? categoryByItemId.get(line.menuItemId) ?? null : null,
        })),
        tableName: input.tableName,
        batchNo: input.batchNo,
        customerName: input.customerName,
        orderNote: input.orderNote,
      });
      if (ticket.lines.length === 0) return;

      // ONE PRESENTATION PER BATCH, which is a different question from one
      // PRINT per batch. The print latch lives in `autoPrint.ts` and is keyed on
      // the same event, but it is only claimed when a print is actually
      // attempted - so with automatic printing switched off it never fires, and
      // a second call would put the ticket modal back on screen.
      //
      // That is not hypothetical: paying an order that was already sent calls
      // this path again (deliberately - see `confirmPayment`), and in RC
      // acceptance the ticket modal reappeared ON TOP of the receipt at exactly
      // the moment the cashier needed to read the receipt.
      const eventKey = `${input.orderId}:${input.batchNo ?? 1}`;
      if (presentedTickets.current.has(eventKey)) return;
      presentedTickets.current.add(eventKey);

      // A submitted batch is new shift activity, whichever route sent it - and
      // for dine-in and delivery this is the call site the order arrives on.
      refreshShiftOrders(input.orderId);

      const status = await autoPrintKitchenTicket({
        branchId: pos.branch.id,
        tenantId: tenantId ?? "",
        access: pos.access,
        source: input.source,
        orderId: input.orderId,
        batchNo: input.batchNo ?? 1,
        ticket,
      });

      // A ticket that printed by itself is already withheld by the store, which
      // is where that rule lives. The change in 1.0.4 is the FAILURE case: it
      // used to raise the full ticket modal, which stops a cashier mid-service
      // to tell them about a printer. The order is committed either way, so it
      // becomes a notice they can read and dismiss without leaving the till.
      if (status.kind === "auto_failed") {
        kitchenStore.stage(ticket, status);
        toast.push({
          tone: "warning",
          message: "Order sent. The kitchen ticket was not printed.",
          detail: status.message,
        });
        return;
      }
      kitchenStore.present(ticket, status);
    },
    [categoryByItemId, kitchenStore, pos.access, pos.branch.id, pos.branch.name, pos.tenantName, pos.userName, refreshShiftOrders, tenantId, toast],
  );

  /**
   * 1.0.44 (FEATURE-02) - the Dine-In round slip, automatic and on request.
   *
   * Never awaited by the round: whatever the printer does, the round is already sent. A failure is a notice that
   * says so and where the slip can be printed again.
   */
  const slipFrame = useCallback(
    () => ({ businessName: pos.tenantName, branchName: pos.branch.name, staffName: pos.userName, at: new Date().toLocaleString() }),
    [pos.branch.name, pos.tenantName, pos.userName],
  );
  const printRoundSlip = useCallback(
    (round: { roundId: string; orderRef: string; round: string; tableName: string; lines: RoundSlipLine[] }) => {
      const { roundId, ...content } = round;
      void autoPrintRoundSlip({
        roundId,
        scope: { tenantId, branchId: pos.branch.id },
        access: pos.access,
        slip: { ...slipFrame(), ...content },
      }).then((status) => {
        if (status.kind !== "failed") return;
        toast.push({
          tone: "warning",
          message: "Round sent. Only its round slip was not printed.",
          detail: `${status.message} To print it, open the table's bill and press Print slip on that round.`,
        });
      });
    },
    [pos.access, pos.branch.id, slipFrame, tenantId, toast],
  );
  const reprintRound = useCallback(
    async (input: { bill: TableBill; batch: number; tableName: string }) => {
      const slip = roundSlipFromBill(input.bill, input.batch, { ...slipFrame(), tableName: input.tableName });
      if (!slip) return;
      const status = await reprintRoundSlip({ scope: { tenantId, branchId: pos.branch.id }, access: pos.access, slip });
      if (status.kind === "sent") toast.push({ tone: "success", message: "Round slip sent to the printer.", detail: status.printer });
      if (status.kind === "failed") toast.push({ tone: "warning", message: "The round slip was not printed.", detail: status.message });
    },
    [pos.access, pos.branch.id, slipFrame, tenantId, toast],
  );

  /**
   * THE receipt presentation call site, for all three routes.
   *
   * AUTO PRINT ON IS SILENT (1.0.4). Until now the preview was raised for every
   * payment and paper came out behind it, so a busy cashier had to dismiss a
   * window after every sale to get back to the till - on a lunch rush that is
   * hundreds of dismissals for information already printed. The receipt is now
   * STAGED rather than shown, and the preview is raised only when nothing was
   * printed automatically. The data is stored either way, so Ctrl+P reopens it
   * and a failed print still has something to retry from.
   *
   * The decision is the print result, not a settings read of our own: whatever
   * `autoPrintReceipt` decided IS what happened to the paper, and asking a
   * second source would let the screen and the printer disagree.
   */
  /**
   * Turn a settled receipt into the customer's collection ticket.
   *
   * Built from the RECEIPT rather than from the cart, so the docket lists the
   * same lines the customer just paid for even when the settlement came from a
   * saved order the buffer never held. `collectionLinesFromReceipt` is where
   * every money field is dropped, once and by name.
   */
  const collectionTicketFor = useCallback(
    (receipt: ReceiptData) => {
      const source = receipt.orderSource;
      if (!source) return null;
      return {
        source,
        ticket: buildCollectionTicket({
          businessName: pos.tenantName,
          branchName: pos.branch.name,
          orderNumber: receipt.orderNumber,
          source,
          at: receipt.at,
          lines: collectionLinesFromReceipt(receipt.lines),
          tableName: receipt.tableName ?? null,
          customerName: receipt.customerName ?? null,
        }),
      };
    },
    [pos.branch.name, pos.tenantName],
  );

  const presentReceipt = useCallback(
    (receipt: ReceiptData) => {
      receiptStore.stage(receipt);
      // A settlement changes an order's lifecycle, so the shift list and its
      // count follow it. Every route presents its receipt through here, which
      // makes this the one place a payment has to be reflected.
      refreshShiftOrders();
      void autoPrintReceipt({
        branchId: pos.branch.id,
        tenantId: tenantId ?? "",
        access: pos.access,
        receipt,
        paidAt: receipt.at,
      }).then((printed) => {
        if (printed.kind === "sent") return; // Paper is coming; stay on the POS.
        if (printed.kind === "failed") {
          // Never reopen the preview on failure: the sale is done, and a modal
          // in the cashier's way is the thing this release is removing. A toast
          // says what happened and Ctrl+P still opens the receipt.
          toast.push({
            tone: "warning",
            message: "The payment succeeded. Only the receipt failed to print.",
            detail: printed.message,
          });
          return;
        }
        // `manual`: nothing was printed automatically, so the preview IS the
        // path to paper and has to be on screen.
        receiptStore.present(receipt);
      });

      // THE COLLECTION TICKET IS A SEPARATE, INDEPENDENT DOCUMENT.
      //
      // Deliberately not chained onto the receipt's promise: it is off by
      // default, it may go to a different printer, and whether the customer's
      // FINANCIAL receipt printed is not a reason to withhold - or to send - the
      // docket they carry to the counter. Its own latch, keyed on this
      // settlement, is what stops a second one. A failure is a toast; the sale
      // is finished either way.
      const collection = collectionTicketFor(receipt);
      if (collection) {
        void autoPrintCollectionTicket({
          tenantId: tenantId ?? "",
          branchId: pos.branch.id,
          access: pos.access,
          source: collection.source,
          ticket: collection.ticket,
          paidAt: receipt.at,
        }).then((printed) => {
          if (printed.kind !== "failed") return;
          toast.push({
            tone: "warning",
            message: "The order ticket did not print.",
            detail: `${printed.message} The payment and the receipt are unaffected.`,
          });
        });
      }
    },
    [collectionTicketFor, pos.access, pos.branch.id, receiptStore, refreshShiftOrders, tenantId, toast],
  );
  const [cartDrawerOpen, setCartDrawerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  /** Open while confirming that a SENT, unpaid order may be walked away from. */
  const [clearConfirm, setClearConfirm] = useState(false);
  /**
   * Batches whose ticket has already been put on screen this session.
   *
   * A ref rather than state: nothing renders from it, and it must be readable
   * and writable synchronously inside the callback that decides whether to
   * present - a `setState` would be read stale by a second call in the same
   * tick, which is the case it exists to stop.
   */
  const presentedTickets = useRef<Set<string>>(new Set());

  // Which order type the workspace is showing. Takeaway and Dine-in share one
  // shell instance, so this is a mode rather than a router route.
  const [mode, setMode] = useState<"takeaway" | "dine_in" | "delivery">("takeaway");
  const tablesGate = canViewTables(pos.access);
  const dineInActive = mode === "dine_in" && tablesGate.allowed;
  const deliveryGate = canViewDelivery(pos.access);
  const deliveryActive = mode === "delivery" && deliveryGate.allowed;
  // Transfer Center rail gate: offered when the operator can do ANY transfer action (send/force,
  // approve incoming, or view/manage). Per-tab gating + the server still decide what is possible.
  const transferRailAllowed =
    canCreateTransfer(pos.access).allowed ||
    canForceTransfer(pos.access).allowed ||
    canApproveTransfer(pos.access).allowed ||
    canViewTransfers(pos.access).allowed;
  // R4 (1.0.36) — Force End Shift gates. The SELF variants (isOwnShift = true) gate the own-shift path
  // reached from the blocked End-Shift dialog, matching the request/finalize RPCs.
  const forceEndRequestGate = canRequestForceEndShift(pos.access, true);
  const forceEndFinalizeGate = canFinalizeForceEndShift(pos.access, true);
  // The supervisor Force-End browser (another cashier's stuck shift) is gated on the OTHER variant
  // (close_other_shifts + select_recipient). Fail-closed: without it the rail entry is not shown.
  const forceEndBrowserAllowed = canRequestForceEndShift(pos.access, false).allowed;

  // --- TEMPORARY offline-access RC diagnostics (1.0.37) -----------------------
  // A non-sensitive snapshot (counts + the four section gate results) surfaced
  // on-screen (RcDiagnosticStrip) and traced to the console, so ONE native
  // reproduction reveals the first divergence: which build is running, whether
  // pos.access is populated offline, and which gate (if any) refuses. No-op in
  // every non-RC build (gated on env.RC_DIAGNOSTICS).
  const rcSnapshot: RcAccessSnapshot = useMemo(
    () => ({
      at: new Date().toISOString(),
      reason: "render",
      online,
      offlineMode: session.offlineMode,
      backendReachable,
      navigatorOnline: typeof navigator !== "undefined" ? navigator.onLine : true,
      contextCached: rcContextCachePresent(),
      permissionsCount: Object.keys(pos.access.permissions ?? {}).length,
      featuresCount: Object.keys(pos.access.features ?? {}).length,
      membership: !!pos.access.membership,
      contextLoaded: pos.ready,
      mode,
      gates: {
        dineIn: tablesGate.allowed,
        delivery: deliveryGate.allowed,
        transfer: transferRailAllowed,
        forceEnd: forceEndBrowserAllowed,
      },
      inputs: rcAccessInputs(pos.access),
      floorCache: floorCacheReady,
      floorHydrate: rcFloorHydrate(),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [online, session.offlineMode, backendReachable, pos.access, pos.ready, mode, tablesGate.allowed, deliveryGate.allowed, transferRailAllowed, forceEndBrowserAllowed, floorCacheReady],
  );
  const rcPrevPostureRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (!rcDiagnosticsOn) return;
    // Trace on mount and on every online<->offline flip — the precise transition
    // the native test exercises (mid-session disconnect AND cold offline start).
    if (rcPrevPostureRef.current === online) return;
    rcPrevPostureRef.current = online;
    rcLogSnapshot({ ...rcSnapshot, reason: online ? "online" : "offline-transition" });
  }, [online, rcSnapshot]);

  const tableStore = useTables();
  const refreshTables = useCallback(
    () => void useTables.getState().refresh({ tenantId, branchId: pos.branch.id }),
    [tenantId, pos.branch.id],
  );
  const openOpenTables = useCallback(() => {
    setOpenTablesOpen(true);
    refreshTables();
  }, [refreshTables]);
  // A row leaves the lens and enters the canonical Dine-in workspace with this
  // table already selected. No settlement, clone or state change happens here -
  // the existing bill panel owns everything the operator does next.
  const openTableInService = useCallback(
    (tableId: string) => {
      setOpenTablesOpen(false);
      setMode("dine_in");
      void useTables.getState().select(tableId, { tenantId, branchId: pos.branch.id });
    },
    [tenantId, pos.branch.id],
  );
  // Section labels are best-effort: only when the surface is open AND the tenant
  // is entitled to the floor. A branch with no published floor, or a load failure,
  // yields no sections and Open Tables still works in full.
  const floorEntitled = canViewFloor(pos.access).allowed;
  useEffect(() => {
    if (!openTablesOpen || !floorEntitled || !pos.branch.id) {
      setOpenTableSections(new Map());
      return;
    }
    let live = true;
    loadFloorLayout(pos.branch.id)
      .then((layout) => {
        if (live) setOpenTableSections(tableSectionMap(layout));
      })
      .catch(() => {
        if (live) setOpenTableSections(new Map());
      });
    return () => {
      live = false;
    };
  }, [openTablesOpen, floorEntitled, pos.branch.id]);
  useEffect(() => {
    if (!openTablesOpen) return;
    setOpenTablesNow(Date.now());
    const id = window.setInterval(() => setOpenTablesNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [openTablesOpen]);
  const roundMenu = useMemo(
    () => ({ groupsByItem: menu.groupsByItem, groups: menu.groups, options: menu.options, items: menu.items }),
    [menu.groupsByItem, menu.groups, menu.options, menu.items],
  );
  // Phase C — offline Dine-In readiness + the ONE immutable capture scope. The scope MUST
  // match the drain scope (same tenant/branch/cashier/device/terminal the reconnect drain
  // uses) so captured Dine-In ops replay in this session. hasFloor/hasTableMap are served by
  // the floor/tables stores' own offline caches; readiness here gates on what the shell owns
  // (an open shift, menu, branch, pricing). Readiness is evaluated regardless of connectivity;
  // the Dine-In gates only ACT on it when the backend is unreachable.
  const offlineReadiness = useMemo(
    () =>
      evaluateDineinOfflineReady({
        tenantId,
        branchId: pos.branch.id,
        hasFloor: true,
        hasTableMap: true,
        hasMenu: menu.items.length > 0,
        hasOpenShift: Boolean(shiftId),
        hasPricingConfig: rate != null,
        needsPrinter: false,
        hasPrinterRouting: true,
      }),
    [tenantId, pos.branch.id, menu.items.length, shiftId, rate],
  );
  const offlineScope = useMemo<DineinScope | undefined>(
    () =>
      tenantId && userId
        ? {
            tenantId,
            branchId: pos.branch.id,
            cashierUserId: userId,
            deviceId: getDeviceIdentity().device_id,
            terminalId: getDeviceIdentity().terminal_id,
            shiftId,
          }
        : undefined,
    [tenantId, pos.branch.id, userId, shiftId],
  );

  // Phase D — while ONLINE, write through refund-proofs for this shift's paid orders so a later
  // offline refund can prove the original order + refundable balance (fail-closed otherwise).
  // Best-effort and side-effect-free for the UI: a failure just leaves those orders online-only.
  useEffect(() => {
    if (!online || !shiftId || !offlineScope) return;
    void hydrateRefundProofs(
      {
        tenantId: offlineScope.tenantId,
        branchId: offlineScope.branchId,
        cashierUserId: offlineScope.cashierUserId,
        deviceId: offlineScope.deviceId,
        terminalId: offlineScope.terminalId,
      },
      shiftId,
    ).catch(() => undefined);
  }, [online, shiftId, offlineScope, shiftOrders.orders.length]);

  const dineIn = useDineInWorkspace({
    pos,
    hasOpenShift: Boolean(shiftId),
    shiftId,
    active: dineInActive,
    online,
    offlineReady: offlineReadiness.ready,
    offlineReadyMissing: offlineReadiness.missing,
    offlineScope,
    menu: roundMenu,
    createOrders: pos.gates.createOrders,
    currency,
    cartLines: cart.lines,
    cartSelectedKey: cart.selectedKey,
    onSelectLine: cart.select,
    onAdjustLine: cart.adjustQuantity,
    onRemoveLine: (key) => removeLine(key),
    onEditNote: setNoteKey,
    onOpenShift: () => setOpenShiftOpen(true),
    onBillDrawerOpen: () => setCartDrawerOpen(true),
    // Leaves the POS workspace the same way Close does, landing on the settings
    // page that owns capacity - rather than telling the operator to go and find
    // the web app, which is what 1.0.3 did.
    onConfigureTables: () => navigate("/settings/pos#tables"),
    rate,
    // The receipt goes to the same store-owned layer takeaway uses, which is
    // mounted outside this component's loading states on purpose.
    onPresentReceipt: presentReceipt,
    // "Print the bill before payment" uses the MANUAL preview layer - the same
    // one takeaway's saved-order Print and the Orders modal use - so an UNPAID
    // bill never reaches the automatic settlement path.
    onPreviewReceipt: (receipt) => receiptStore.present(receipt),
    // The kitchen ticket goes through the one shared call site, so a dine-in
    // round and a delivery order get the same document, the same routing and
    // the same duplicate protection as a takeaway order.
    onKitchenBatch: printKitchenFor,
    onRoundSlip: printRoundSlip,
    onReprintRoundSlip: reprintRound,
    // Authoritative cash-box re-read after a table payment. Same call takeaway
    // makes; the desktop never adds the cash to the drawer itself.
    refreshCashBox: () => shiftStore.refreshCashBox(),
  });
  // Open Tables is a lens over the SAME effective floor the Dine-in workspace renders (1.0.38 native Bug 6:
  // through the first 1.0.38 build it read the RAW cached map, so a bill opened / moved / merged on this
  // device showed occupied on the Floor and "All tables are settled" here). The rail count is derived from
  // state already in memory - no fetch of its own.
  const effectiveTables = dineIn.effectiveTables;
  const openTablesCount = useMemo(() => selectOpenTables(effectiveTables).length, [effectiveTables]);
  /** Add Items borrows the menu; the cart buffer then belongs to that table. */
  const addingToTable = dineInActive && dineIn.view === "add_items";

  // Level 3B. Delivery now takes ORDERS, so it needs the same shift, menu and
  // cart wiring Dine-in does - but still no payment argument of any kind.
  const delivery = useDeliveryWorkspace({
    pos,
    active: deliveryActive,
    online,
    shiftId,
    createOrders: pos.gates.createOrders,
    currency,
    // R2 — delivery item editing reuses the shared POS menu (modifier editing on a sent line).
    menu: roundMenu,
    cartLines: cart.lines,
    cartSelectedKey: cart.selectedKey,
    onSelectLine: cart.select,
    onAdjustLine: cart.adjustQuantity,
    onRemoveLine: (key) => removeLine(key),
    onEditNote: setNoteKey,
    onOpenShift: () => setOpenShiftOpen(true),
    // Level 3C settlement. The receipt goes to the same store-owned layer
    // takeaway and dine-in use, and the cash box is RE-READ rather than
    // incremented here.
    takePayments: pos.gates.takePayments,
    applyDiscounts: pos.gates.applyDiscounts,
    // Delivery Management: the internal ops editor and the read-only report,
    // gated server-side by pos.delivery.manage and pos.reports.view respectively.
    manageDelivery: pos.gates.manageDelivery,
    viewDeliveryReport: pos.gates.viewDeliveryReport,
    // Delivery Settlement WS7B: post-close cost resolution gate (owner/admin default;
    // manager/cashier off). The DeliveryReport "Resolve cost" action reads this; the
    // pos_delivery_resolve_cost RPC re-enforces it server-side.
    reconcileDeliverySettlements: pos.gates.reconcileDeliverySettlements,
    rate,
    onPresentReceipt: presentReceipt,
    // The kitchen ticket goes through the one shared call site, so a dine-in
    // round and a delivery order get the same document, the same routing and
    // the same duplicate protection as a takeaway order.
    onKitchenBatch: printKitchenFor,
    refreshCashBox: () => shiftStore.refreshCashBox(),
  });
  /** Delivery Add Items borrows the shell's menu, exactly as Dine-in does. */
  const addingToDelivery = deliveryActive && delivery.view === "add_items";

  // Table state is tenant/branch scoped; drop it when the operator leaves POS.
  useEffect(() => () => tableStore.reset(), []); // eslint-disable-line react-hooks/exhaustive-deps
  // The shift's orders belong to the shift, and the panel that browses them
  // belongs to this workspace. Dropped on the way out for the same reason the
  // table map and the customer book are: the next person to open this till must
  // not walk up to somebody else's order already selected on screen.
  useEffect(() => () => useShiftOrders.getState().reset(), []);
  // Same for the customer book: a delivery customer must not survive the POS.
  useEffect(() => () => useCustomers.getState().reset(), []);

  // Synchronous latch: three fast clicks must not reach the server three times.
  // The server is still the authority (m224); this only avoids the round trips.
  const inFlight = useRef(false);
  // 1.0.41 (F-WRITE) — the stable pos_pay_order client_op_id per EXISTING order being settled from the
  // Current Order panel: a press of Confirm after an unconfirmed attempt re-sends the SAME id, which the
  // server answers with the recorded result instead of charging again. Cleared once the payment is confirmed.
  const existingPayOps = useRef(new Map<string, string>());

  // --- actions ---------------------------------------------------------------

  /**
   * Who the shared buffer belongs to right now. Claimed before every add, so a
   * takeaway line can never end up inside a table's round (or the reverse) -
   * there is one cart, and it serves one context at a time.
   */
  const claimBuffer = useCallback((): boolean => {
    // rc.10 — Delivery Add Items with no customer chosen must never fall back to claiming the buffer
    // as TAKEAWAY (the delivery basket would then hide those lines and the next add would refuse).
    if (addingToDelivery && !delivery.cartOwner) {
      toast.push({ tone: "warning", message: "Choose the customer first", detail: "Pick the delivery customer before adding items." });
      return false;
    }
    // Delivery's owner carries the CUSTOMER, so a basket built for one caller
    // can never be claimed - and therefore never sent - for another.
    const owner: CartOwner =
      addingToDelivery && delivery.cartOwner
        ? delivery.cartOwner
        : addingToTable && dineIn.selected
          ? { kind: "table", tableId: dineIn.selected.id }
          : { kind: "takeaway" };
    if (useCart.getState().claim(owner)) {
      // Adding to the takeaway buffer IS starting a new order, so the column
      // goes back to the draft. Without this the operator would add items while
      // a saved order filled the panel - the same class of confusion between a
      // basket and an order that the slot tabs caused.
      if (owner.kind === "takeaway") setViewingSavedOrder(false);
      return true;
    }
    // rc.10 — say WHOSE unsent work holds the buffer (each workspace hides another owner's lines, so
    // the generic message looked like a lock on an empty cart).
    const held = useCart.getState();
    const where =
      held.owner?.kind === "table"
        ? `an unsent round for ${useTables.getState().map.tables.find((t) => t.id === (held.owner as { tableId: string }).tableId)?.name ?? "another table"}`
        : held.owner?.kind === "delivery"
          ? "an unsent delivery basket"
          : "an unsent takeaway order";
    toast.push({
      tone: "warning",
      message: "The cart is in use",
      detail: `It holds ${held.lines.length} item${held.lines.length === 1 ? "" : "s"} in ${where}. Send or clear it there first.`,
    });
    return false;
  }, [addingToDelivery, delivery.cartOwner, addingToTable, dineIn.selected, toast]);

  // Terminal-local POS switches (localStorage, default OFF). Read once; opening
  // Settings and coming back remounts this component and re-reads, which is the
  // right cadence for a decision nobody makes mid-service.
  const features = useMemo(() => readPosFeatures(), []);

  // Categorized cashier view (terminal-local, default OFF). It is a NAVIGATION
  // layer over the DEFAULT menu, so it is ignored while the customized grid is
  // active - that layout has its own category keys. When off, every menu branch
  // below renders exactly as it does today.
  const categorizedActive = features.categorizedMenu && !customLayoutActive;
  // Open a category from the picker: reuse the EXISTING `category` state (so the
  // same `filterItems`/`visibleItems` path drives the grid, and Alt+Left/Right
  // keep working) and switch the drill view to the items.
  const pickCategory = useCallback((id: string) => {
    setCategory(id);
    setMenuDrilled(true);
  }, []);
  // The open category's name for the Back bar. Derived from `category` (the
  // single source of truth), so a keyboard step of the category updates the
  // label and the items together.
  const drilledCategoryLabel =
    category === ALL_CATEGORIES ? "All items" : categories.find((c) => c.id === category)?.name ?? "Category";

  const addItem = useCallback(
    (item: SearchableItem, price: number) => {
      const groups = groupsForItem(item.id, menu.groupsByItem, menu.groups);
      // The dialog opens when there is a QUESTION TO ASK - a modifier group or,
      // when this terminal enables it, an ingredient list to edit. With the
      // switch off and no groups, a plain tap still goes straight into the cart.
      const offersIngredients = features.ingredientCustomization && hasIngredients(item);
      if (groups.length > 0 || offersIngredients) {
        setPickerItem({ item, price, groups });
        return;
      }
      if (!claimBuffer()) return;
      cart.addLine({ menuItemId: item.id, name: item.name, basePrice: price });
    },
    [cart, claimBuffer, features.ingredientCustomization, menu.groupsByItem, menu.groups],
  );

  const confirmPicker = useCallback(
    (input: ItemOptionsResult) => {
      if (!pickerItem) return;
      if (!claimBuffer()) return;
      cart.addLine({
        menuItemId: pickerItem.item.id,
        name: pickerItem.item.name,
        basePrice: pickerItem.price,
        quantity: input.quantity,
        modifiers: input.modifiers,
        // Removals lead the kitchen note so "NO TOMATO" cannot be pushed off the
        // end of a thermal line by a longer free-text note - and they are ALSO
        // carried structurally on the line, which is what reaches the order
        // payload. The note is what a cook reads; the array is what the system
        // stores.
        note: kitchenNoteFor({ removed: input.removedIngredients, note: input.note }),
        removedIngredients: input.removedIngredients,
      });
      setPickerItem(null);
    },
    [cart, claimBuffer, pickerItem],
  );

  const removeLine = useCallback(
    (key: string) => {
      const line = cart.lines.find((l) => l.key === key);
      cart.removeLine(key);
      if (line) {
        toast.push({
          tone: "info",
          message: `${line.name} removed`,
          action: { label: "Undo", run: () => useCart.getState().undoRemove() },
        });
      }
    },
    [cart, toast],
  );

  const newOrder = useCallback(() => {
    cart.reset();
    setPayIntent(null);
    setPayError(null);
    // The order note belongs to the order just cleared, not the next one.
    orderNoteRef.current = "";
    setOrderNote("");
    // Back to the draft panel: "new order" means the thing being built now.
    setViewingSavedOrder(false);
  }, [cart]);

  // When an all-branches operator switches the operational branch, the per-branch menu re-fetches, so an
  // UNSENT cart built against the previous branch must not carry across — otherwise items/prices resolved for
  // one branch could be submitted under another. A server-ACCEPTED unpaid order is deliberately NOT dropped
  // (dropping its reference is what once made an order uncollectable); it stays for the operator to resolve.
  // Guarded by a ref so this never fires on the initial branch resolution, only on a genuine change.
  const prevOperationalBranchRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevOperationalBranchRef.current;
    const next = pos.branch.id;
    prevOperationalBranchRef.current = next;
    if (prev && next && prev !== next && !useCart.getState().savedOrder) {
      newOrder();
    }
  }, [pos.branch.id, newOrder]);

  /**
   * Create the order if it does not exist yet, reusing the SAME client_op_id for
   * any retry. Returns the saved order, or null when the server refused.
   */
  const ensureOrder = useCallback(async (): Promise<SubmitOrderResult | null> => {
    const existing = useCart.getState().savedOrder;
    if (existing) return existing;
    if (!shiftId) {
      toast.push({ tone: "warning", message: "Open a shift before sending an order.", detail: "Orders must belong to an open shift." });
      return null;
    }
    const opId = useCart.getState().ensureOpId();
    const payload = buildSubmitPayload({
      branchId: pos.branch.id,
      shiftId,
      orderType: "takeaway",
      clientOpId: opId,
      lines: useCart.getState().lines,
      // The order-level note, read live so a latched retry is never stale.
      // buildSubmitPayload trims/normalises it into `notes` (pos_orders.notes);
      // an empty note is sent as null and produces the pre-existing payload.
      orderNote: orderNoteRef.current.trim() ? orderNoteRef.current.trim() : null,
    });
    const saved = await submitOrder(payload);
    useCart.getState().setSavedOrder(saved);
    return saved;
  }, [pos.branch.id, shiftId, toast]);

  /**
   * Takeaway's shape of the shared kitchen-ticket call.
   *
   * The shift-order refresh lives inside `printKitchenFor`, which every route
   * goes through - so a takeaway order is picked up there exactly like a
   * dine-in round or a delivery order, and there is one place that says "a
   * batch was submitted".
   */
  const ticketForOrder = useCallback(
    (saved: SubmitOrderResult, lines: CartLine[]) =>
      printKitchenFor({
        source: "takeaway",
        orderId: saved.order_id,
        orderNumber: saved.order_number,
        batchNo: saved.batch_no ?? 1,
        // The order-level note prints once for the whole ticket (existing
        // plumbing), never per line - item notes ride `l.kitchen_note` below.
        orderNote: orderNoteRef.current.trim() ? orderNoteRef.current.trim() : null,
        lines: lines.map((l) => ({
          name: l.name,
          qty: l.quantity,
          modifiers: l.modifiers.map((m) => ({ name: m.name, quantity: m.quantity })),
          note: l.kitchen_note,
          // The canonical item the cart line was built from. Station routing
          // resolves against THIS, never against the button that added it -
          // which is what makes the default grid and a custom key produce the
          // same ticket on the same printer.
          menuItemId: l.menu_item_id,
        })),
      }),
    [printKitchenFor],
  );

  /**
   * Hand a just-created order over to the Current Order carousel.
   *
   * The order becomes the selection and the cart is freed for the next
   * customer - but ONLY once the refreshed list actually contains it. That
   * condition is the whole point of this function. In 1.0.2 the cart was reset
   * unconditionally after a submit, and because the only route back to a payable
   * order was `cart.savedOrder`, a takeaway order that had been sent to the
   * kitchen became uncollectable from this app; order 260814-0001 is the real
   * one that happened to. Here the carousel is the route back, so the reset is
   * safe exactly when the carousel can see the order - and when the refresh
   * failed (offline, RLS, a slow replica) nothing moves and the till keeps the
   * 1.0.3 behaviour, with the order still in the cart and Pay still working.
   *
   * Returns whether the handover happened, for the caller to reason about.
   */
  const adoptCreatedOrder = useCallback(
    async (orderId: string): Promise<boolean> => {
      await useShiftOrders.getState().refresh({ tenantId, shiftId, branchId: pos.branch.id, preferId: orderId });
      const found = useShiftOrders.getState().orders.some((o) => o.id === orderId);
      if (!found) return false;
      setViewingSavedOrder(true);
      useCart.getState().reset();
      return true;
    },
    [shiftId, tenantId, pos.branch.id],
  );

  // --- offline service layer (adapter) ---------------------------------------
  // These are the ONLY offline entry points the Takeaway handlers call. They keep
  // Send and a later Pay as ONE logical order (upsert by the cart's stable
  // client_op_id), commit durably BEFORE the cart is cleared, and show a
  // provisional OFF- reference - never a fabricated server number. Replay
  // (posTxnSync) settles them exactly-once against the canonical server path.

  /** A provisional order stand-in for the LOCAL kitchen ticket only (never the server's). */
  const provisionalResult = useCallback(
    (localId: string, ref: string, total: number): SubmitOrderResult => ({
      order_id: localId,
      order_number: ref,
      subtotal: total,
      total,
      batch_no: 1,
      appended: false,
      idempotent: false,
    }),
    [],
  );

  const buildOfflinePayload = useCallback(
    (opId: string, lines: CartLine[], activeShiftId: string): SubmitOrderPayload =>
      buildSubmitPayload({
        branchId: pos.branch.id,
        shiftId: activeShiftId,
        orderType: "takeaway",
        clientOpId: opId,
        lines,
        orderNote: orderNoteRef.current.trim() ? orderNoteRef.current.trim() : null,
      }),
    [pos.branch.id],
  );

  /** Offline Send to kitchen: one durable txn (sent, unpaid) + a local ticket; cart kept. */
  const saveOfflineSend = useCallback(
    async (lines: CartLine[]) => {
      // Capture the active shift id AND its pending-dependency marker from ONE
      // atomic store read. The payload's shift_id and pending_shift_local_id must
      // be a matched pair: reading them separately lets a reconnect canonicalization
      // interleave and persist a LOCAL shift id with no dependency marker (orphan).
      const shiftSnap = useShift.getState();
      const capturedShiftId = requireOpenShiftId(shiftSnap.shift);
      if (!capturedShiftId || !tenantId || !userId) {
        toast.push({ tone: "warning", message: "Open a shift before sending an order." });
        return;
      }
      // rc.14 — the ONE shift-identity contract, decided from the captured id itself (never from the
      // store's pendingLocalId flag, which a restored snapshot can drop — rc.13 native F4).
      const shiftRef = await resolveOperationalShift(capturedShiftId);
      const activeShiftId = (shiftRef.shift_id ?? shiftRef.shift_local) as string;
      const pendingLocalId = shiftRef.shift_local;
      const opId = useCart.getState().ensureOpId();
      const dev = getDeviceIdentity();
      const payload = buildOfflinePayload(opId, lines, activeShiftId);
      const total = cartSubtotal(lines);
      const existing = await getPosOfflineTxnByOp(opId);
      const localId = existing?.local_txn_id ?? crypto.randomUUID();
      if (existing) {
        await updatePosOfflineTxn(existing.local_txn_id, { sent_to_kitchen: true, order_payload: payload, total, status: "queued", shift_id: activeShiftId, pending_shift_local_id: pendingLocalId });
      } else {
        await addPosOfflineTxn({
          local_txn_id: localId,
          client_op_id: opId,
          tenant_id: tenantId,
          branch_id: pos.branch.id,
          device_id: dev.device_id,
          terminal_id: dev.terminal_id,
          cashier_user_id: userId,
          cashier_user_name: pos.userName,
          shift_id: activeShiftId,
          created_at: new Date().toISOString(),
          order_payload: payload,
          payment_intent: null,
          sent_to_kitchen: true,
          currency,
          total,
          status: "queued",
          attempts: 0,
          // When the active shift was opened offline (Case 2) its id is a LOCAL id;
          // the replay engine opens the shift once on reconnect and remaps this.
          // Captured from the SAME snapshot as shift_id above, so the pair is atomic.
          pending_shift_local_id: pendingLocalId,
        });
      }
      const ref = `OFF-${localId.slice(0, 6).toUpperCase()}`;
      // Local kitchen ticket is best-effort: an offline print hiccup must never
      // undo a durably-committed sale.
      try {
        await ticketForOrder(provisionalResult(localId, ref, total), lines);
      } catch {
        /* offline print is non-fatal */
      }
      void refreshOfflineQueue();
      toast.push({ tone: "success", message: "Saved offline - sent to kitchen", detail: `Ref ${ref}. It will sync when the connection returns.` });
      // Cart is kept so the operator can Pay the SAME order next. rc.10 — but it is now DURABLY saved
      // (resumable from the offline queue), so it no longer locks the cart against Dine-In / Delivery.
      useCart.getState().markDurable();
    },
    [buildOfflinePayload, currency, pos.branch.id, pos.userName, provisionalResult, refreshOfflineQueue, tenantId, ticketForOrder, toast, userId],
  );

  /** Offline Cash Pay of a draft: upsert the SAME txn with the payment intent; cart cleared. */
  const saveOfflineCashPayment = useCallback(
    async (
      lines: CartLine[],
      input: { currency: CurrencyCode; discount: Record<string, unknown> },
      // 1.0.41 — set when an ONLINE attempt of this same sale got no confirmed answer: the cash is in hand, the
      // sale is kept durably under the SAME op ids, and the operator is told it is pending confirmation.
      opts: { afterUnconfirmedOnline?: boolean } = {},
    ) => {
      // One atomic shift snapshot: shift_id and pending_shift_local_id are a matched
      // pair (see saveOfflineSend) - reading them separately risks an orphan on a
      // reconnect canonicalization that interleaves between the two reads.
      const shiftSnap = useShift.getState();
      const capturedShiftId = requireOpenShiftId(shiftSnap.shift);
      if (!capturedShiftId || !tenantId || !userId) {
        toast.push({ tone: "warning", message: "Open a shift before taking payment." });
        return;
      }
      if (lines.length === 0) return;
      // rc.14 — the ONE shift-identity contract (see saveOfflineSend).
      const shiftRef = await resolveOperationalShift(capturedShiftId);
      const activeShiftId = (shiftRef.shift_id ?? shiftRef.shift_local) as string;
      const pendingLocalId = shiftRef.shift_local;
      const opId = useCart.getState().ensureOpId();
      const dev = getDeviceIdentity();
      const payload = buildOfflinePayload(opId, lines, activeShiftId);
      const total = cartSubtotal(lines);
      const intent = {
        method: "cash" as const,
        currency: input.currency,
        ...(input.discount && Object.keys(input.discount).length > 0 ? { discount: input.discount } : {}),
        // 1.0.41 — the replay pays with takeawayPayOpId(opId): one payment with any online attempt of this sale.
        pay_op_v: TAKEAWAY_PAY_OP_VERSION,
      };
      const existing = await getPosOfflineTxnByOp(opId);
      const localId = existing?.local_txn_id ?? crypto.randomUUID();
      if (existing) {
        await updatePosOfflineTxn(existing.local_txn_id, { payment_intent: intent, order_payload: payload, total, sent_to_kitchen: true, status: "queued", paid: false, shift_id: activeShiftId, pending_shift_local_id: pendingLocalId });
      } else {
        await addPosOfflineTxn({
          local_txn_id: localId,
          client_op_id: opId,
          tenant_id: tenantId,
          branch_id: pos.branch.id,
          device_id: dev.device_id,
          terminal_id: dev.terminal_id,
          cashier_user_id: userId,
          cashier_user_name: pos.userName,
          shift_id: activeShiftId,
          created_at: new Date().toISOString(),
          order_payload: payload,
          payment_intent: intent,
          sent_to_kitchen: true,
          currency,
          total,
          status: "queued",
          attempts: 0,
          // When the active shift was opened offline (Case 2) its id is a LOCAL id;
          // the replay engine opens the shift once on reconnect and remaps this.
          // Captured from the SAME snapshot as shift_id above, so the pair is atomic.
          pending_shift_local_id: pendingLocalId,
        });
      }
      const ref = `OFF-${localId.slice(0, 6).toUpperCase()}`;
      // 1.0.41 (BUG 02 R5) — the payment is recorded: every order surface re-reads, even when the kitchen latch
      // below returns early (through 1.0.40 the Orders list kept the sale "unpaid" until another transaction).
      notifyPosSettled();
      // Takeaway pay still tells the kitchen; the ticket is latched so a prior
      // offline Send for the same order never double-prints.
      try {
        await ticketForOrder(provisionalResult(localId, ref, total), lines);
      } catch {
        /* offline print is non-fatal */
      }
      // Phase F (GAP 1): present (and durably persist) a PROVISIONAL receipt for the offline sale,
      // so the operator gets a receipt now and can reprint it offline + after a cold restart. The ref
      // is clearly provisional (OFF-...); the server figures become authoritative on sync.
      try {
        const receiptLines = lines.map((l) => {
          const mods = (l.modifiers ?? []).map((m) => ({ name: m.name, price_delta: Number(m.price_delta) || 0, quantity: Number(m.quantity) || 1 }));
          const unit = Number(l.base_price) + mods.reduce((s, m) => s + m.price_delta * m.quantity, 0);
          return { name: l.name, qty: l.quantity, unitPrice: unit, lineTotal: unit * l.quantity, modifiers: mods, note: l.kitchen_note ?? null };
        });
        // 1.0.42 (P0 2026-11-17) — through the ONE receipt pipeline (presentReceipt → autoPrintReceipt), exactly as
        // an online settlement: Customer Auto Print ON prints the paper offline too (it is a local Windows printer),
        // a print failure is a toast (the sale is already durable), and `manual` opens the preview. Through 1.0.41
        // this path called receiptStore.present directly, so an offline cash sale NEVER auto-printed. Both paths
        // persist the receipt snapshot, so offline reprint after a restart is unchanged.
        presentReceipt(
          buildReceipt({
            businessName: pos.tenantName,
            branchName: pos.branch.name,
            orderType: "Takeaway",
            orderSource: "takeaway",
            staffName: pos.userName,
            orderNumber: ref,
            at: new Date().toLocaleString(),
            paid: true,
            method: "cash",
            // 1.0.42 — the lines and totals are in the ORDER's currency; the cash was taken in the TENDER currency
            // (converted at the tenant rate, as on the online receipt). Through 1.0.41 the order's LBP total
            // printed under the tender's "$" sign ($320000.00 for a 320,000 LBP sale paid in USD).
            currency,
            tenderCurrency: input.currency,
            tenderTotal: tenderTotalFor(total, currency, input.currency, rate ?? null),
            exchangeRate: input.currency !== currency ? (rate ?? null) : null,
            // The rate held at capture: the same one stamped on this sale and replayed with it.
            savedRate: rate ?? null,
            lines: receiptLines,
            subtotal: total,
            discount: 0,
            total,
            shiftRef: activeShiftId ? activeShiftId.slice(0, 8) : null,
          }),
        );
      } catch {
        /* the receipt is best-effort; the sale is already durably captured */
      }
      void refreshOfflineQueue();
      // Durable commit is done; only now clear the cart and close the dialog.
      setPayIntent(null);
      newOrder();
      if (opts.afterUnconfirmedOnline) {
        toast.push({
          tone: "warning",
          message: "Payment saved on this device - awaiting Breadee confirmation",
          detail: `Ref ${ref}. Breadee did not confirm this payment in time. Do not collect it again: it is kept on this device and confirmed exactly once when the connection is healthy.`,
        });
      } else {
        toast.push({ tone: "success", message: "Saved offline - cash sale queued", detail: `Ref ${ref}. It will sync when the connection returns.` });
      }
    },
    [buildOfflinePayload, currency, newOrder, pos.branch.id, pos.branch.name, pos.tenantName, pos.userName, presentReceipt, provisionalResult, rate, receiptStore, refreshOfflineQueue, tenantId, ticketForOrder, toast, userId],
  );

  /** Resume an offline order that was sent to the kitchen but not yet paid. */
  const resumeOfflineOrder = useCallback(
    (txn: PosOfflineTxn) => {
      const payload = txn.order_payload as SubmitOrderPayload;
      useCart.getState().restore({
        lines: submitPayloadToCartLines(payload.items),
        selectedKey: null,
        clientOpId: txn.client_op_id,
        savedOrder: null,
        owner: { kind: "takeaway" },
      });
      toast.push({ tone: "info", message: `Resumed offline order OFF-${txn.local_txn_id.slice(0, 6).toUpperCase()}`, detail: "Press Pay to settle it. It will sync when the connection returns." });
    },
    [toast],
  );

  const sendToKitchen = useCallback(async () => {
    if (inFlight.current || cart.lines.length === 0) return;
    inFlight.current = true;
    setBusy(true);
    // Snapshotted BEFORE the await, so a reset cannot empty the ticket.
    const submitted = useCart.getState().lines;
    try {
      // Offline gate: a known-unreachable backend (probed, never navigator.onLine)
      // means the order is committed DURABLY to the SAME offline transaction a
      // later Pay settles, with a local kitchen ticket - never an online submit
      // that would fail with "Failed to fetch".
      // Also force the offline path while the active shift was opened offline and
      // has no canonical server id yet: an online submit would carry a LOCAL shift
      // id the server would reject. Reconnect reconciles the shift, then online
      // resumes normally.
      if (useShift.getState().pendingLocalId != null || !(await isBackendReachable())) {
        await saveOfflineSend(submitted);
        return;
      }
      const saved = await ensureOrder();
      if (saved) {
        toast.push({
          tone: "success",
          message: saved.idempotent ? `Order ${saved.order_number} already sent` : `Order ${saved.order_number} sent to kitchen`,
          detail: saved.idempotent
            ? "The same submission was replayed - no second order was created."
            : "Not paid yet - press Pay when the customer settles.",
        });
        await ticketForOrder(saved, submitted);
        // THE ORDER STAYS ON SCREEN - as the REAL order it now is.
        //
        // 1.0.2 kept it by leaving it in the cart, because `cart.savedOrder` was
        // the only handle a payment had. The carousel is that handle now, so the
        // order moves to where it belongs: `adoptCreatedOrder` selects it, the
        // panel switches to `CurrentOrderPanel` showing its real number, and Pay
        // there settles THAT order. If the handover could not be confirmed the
        // cart keeps the order and nothing is lost - see `adoptCreatedOrder`.
        await adoptCreatedOrder(saved.order_id);
      }
    } catch (e) {
      const c = classifyError(e);
      toast.push({ tone: c.expected ? "warning" : "error", message: c.message, detail: c.hint });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, [adoptCreatedOrder, cart.lines.length, ensureOrder, saveOfflineSend, ticketForOrder, toast]);

  /**
   * Clearing the cart, with one question when money is at stake.
   *
   * An unsent cart is scratch and is dropped without ceremony. A cart whose
   * order the SERVER has already accepted is different: discarding the reference
   * is what made order 260814-0001 uncollectable, so the operator is told the
   * order number and asked. Refusing outright would be worse - a cashier must
   * always be able to move on to the next customer.
   */
  const sentButUnpaid = cart.savedOrder;
  const clearOrder = useCallback(() => {
    if (useCart.getState().savedOrder) {
      setClearConfirm(true);
      return;
    }
    newOrder();
  }, [newOrder]);

  // --- the takeaway Current Order (1.0.4) -------------------------------------
  //
  // WHAT THIS REPLACED. The side column used to hold three parked cart snapshots
  // labelled `Order 1`, `Order 2`, `Order 3`. Those numbers were the till's own
  // invention: no order in the business was ever called any of them, so a
  // cashier had one name on the screen, a different one on the paper and a third
  // in the Orders list for the same sale - and the buttons underneath acted on
  // whichever of them the slot happened to hold. In production that is the
  // ingredient of paying the wrong order.
  //
  // THERE IS NOW ONE SOURCE OF ORDERS AND IT IS THE SERVER'S. `useShiftOrders`
  // already held every order this shift produced, already knew which one was
  // selected, and was already what the top bar counts and the Orders modal
  // lists. The carousel walks THAT collection; nothing is cloned into a local
  // slot, and no second order model exists to disagree with it.
  //
  // THE ONE THING THAT IS NOT AN ORDER IS THE DRAFT. A cart being built has no
  // order number because the server has not been told about it yet. So the
  // column shows exactly one of two things, and which one is this single flag:
  //
  //   * `false` - the live cart, via `CartPanel`, destructive action "Clear cart"
  //   * `true`  - the selected REAL order, via `CurrentOrderPanel`, "Delete / Void"
  //
  // Every transition below is an explicit gesture; nothing infers the mode from
  // whether the cart happens to be empty, which is what made the panel disappear
  // underneath cashiers in 1.0.3.
  const [viewingSavedOrder, setViewingSavedOrder] = useState(false);

  /**
   * Show a real order, from wherever it was chosen.
   *
   * The Orders dropdown, the Orders modal and the carousel all land here, so
   * "select an order" means one thing. It is a SELECTION and nothing else: no
   * submit, no payment, no clone, no cart write - `useShiftOrders.select` moves
   * an index over rows that are already loaded.
   */
  const showSavedOrder = useCallback(
    (orderId: string) => {
      useShiftOrders.getState().select(orderId);
      setViewingSavedOrder(true);
      // The Current Order lives in the takeaway column, so an order picked while
      // a table map or the delivery queue is on screen has somewhere to appear.
      setMode("takeaway");
      setOrdersOpen(false);
    },
    [],
  );

  /** The arrows. Stepping is browsing: it selects, and changes nothing else. */
  const stepSavedOrder = useCallback((direction: 1 | -1) => {
    useShiftOrders.getState().step(direction);
    setViewingSavedOrder(true);
  }, []);

  /** Back to the unsaved cart. The saved order is left exactly as it was. */
  const showDraft = useCallback(() => setViewingSavedOrder(false), []);

  /**
   * Manual print of the SELECTED order.
   *
   * Goes to `printShiftOrder` - the EXISTING manual receipt path, shared with
   * the Orders modal and the delivery modal, which presents through the
   * store-owned preview and deliberately does NOT auto-print. It takes no
   * payment and routes nothing to a kitchen.
   *
   * The order is looked up in the shift store by the id the SERVER returned for
   * this slot, so the document is built from the server's rows rather than from
   * the buffer on screen.
   */
  const [printingOrder, setPrintingOrder] = useState(false);
  const printCurrentOrder = useCallback(async () => {
    const saved = useCart.getState().savedOrder;
    if (!saved || printingOrder) return;
    setPrintingOrder(true);
    try {
      const found = useShiftOrders.getState().orders.find((o) => o.id === saved.order_id);
      if (!found) {
        toast.push({
          tone: "warning",
          message: "This order is still being saved.",
          detail: "Try Print again in a moment.",
        });
        refreshShiftOrders(saved.order_id);
        return;
      }
      await printShiftOrder(found);
    } finally {
      setPrintingOrder(false);
    }
  }, [printingOrder, printShiftOrder, refreshShiftOrders, toast]);

  /** Pay the DRAFT: `ensureOrder` creates the order, then settles it. */
  const openPayment = useCallback(() => {
    if (cart.lines.length === 0) {
      toast.push({ tone: "warning", message: "The order is empty." });
      return;
    }
    if (!shiftId) {
      toast.push({ tone: "warning", message: "Open a shift before taking payment." });
      return;
    }
    if (!pos.gates.takePayments.allowed) {
      toast.push({ tone: "warning", message: pos.gates.takePayments.reason ?? "Payment is not permitted." });
      return;
    }
    setPayError(null);
    setPayIntent({ kind: "draft" });
  }, [cart.lines.length, shiftId, pos.gates.takePayments, toast]);

  /**
   * Pay an order that ALREADY EXISTS, from the Current Order panel.
   *
   * The same dialog and the same handler as the draft; only the target differs.
   * `canSettleOrder` is the shared lifecycle rule the panel already used to
   * decide whether to render the button at all, checked again here because a
   * list can refresh between a render and a press - and the one thing this must
   * never do is take a customer's money for a second time.
   */
  const openPaymentForOrder = useCallback(
    async (order: ShiftOpenOrder) => {
      if (!canSettleOrder(order)) {
        toast.push({ tone: "warning", message: `Order ${order.order_number ?? ""} can no longer be paid.`.trim() });
        return;
      }
      // 1.0.41 (BUG 02 Money A) — a TABLE order is paid on its table: the table path deducts what split payments
      // already collected (and pins the bill). From this list it would be shown — and collected — at its gross total.
      if (order.order_type === "dine_in" && order.table_id) {
        toast.push({ tone: "warning", message: DINE_IN_PAY_FROM_TABLE_MESSAGE });
        return;
      }
      // 1.0.41 (BUG 02 Money B) — this order (or its payment) was recorded on this device and is not confirmed by
      // Breadee yet: paying it again here would take the money twice.
      if (order.local_pending === true) {
        toast.push({ tone: "warning", message: LOCAL_PAYMENT_PENDING_MESSAGE });
        return;
      }
      // 1.0.41 (F-COD-2, native QA on Staging 1.0.56) — a Breadee order whose payment was collected on this
      // terminal and REFUSED (e.g. PAY_AMOUNT_CHANGED) shows as the server's "Open · unpaid": the list carries no
      // local overlay for it. The same queue rule the Delivery panel uses: never open a second collection.
      const held = await unresolvedLocalOrderSettle([order.id]).then(
        (o) => ({ ok: true as const, o }),
        () => ({ ok: false as const, o: null }),
      );
      if (!held.ok) {
        toast.push({ tone: "warning", message: LOCAL_PAYMENT_CHECK_FAILED_MESSAGE });
        return;
      }
      if (held.o) {
        toast.push({ tone: "warning", message: held.o.status === "needs_attention" ? LOCAL_PAYMENT_REFUSED_MESSAGE : LOCAL_PAYMENT_PENDING_MESSAGE });
        return;
      }
      if (!shiftId) {
        toast.push({ tone: "warning", message: "Open a shift before taking payment." });
        return;
      }
      if (!pos.gates.takePayments.allowed) {
        toast.push({ tone: "warning", message: pos.gates.takePayments.reason ?? "Payment is not permitted." });
        return;
      }
      setPayError(null);
      setPayIntent({ kind: "order", order });
    },
    [pos.gates.takePayments, shiftId, toast],
  );

  const confirmPayment = useCallback(
    async (input: {
      method: PaymentMethod;
      currency: CurrencyCode;
      discount: Record<string, unknown>;
      tendered: number | null;
    }) => {
      const intent = payIntent;
      if (!intent) return;
      if (inFlight.current) return;
      inFlight.current = true;
      setBusy(true);
      setPayError(null);
      const lines = useCart.getState().lines;
      const existing = intent.kind === "order";
      try {
        // Offline gate (DRAFT + CASH only): a known-unreachable backend means the
        // sale is committed DURABLY offline under the cart's stable op id (shared
        // with any prior offline Send), never an online submit/pay. An EXISTING
        // server order is never rerouted offline - it settles online or not at all.
        if (intent.kind === "draft" && input.method === "cash" && (useShift.getState().pendingLocalId != null || !(await isBackendReachable()))) {
          await saveOfflineCashPayment(lines, { currency: input.currency, discount: input.discount });
          return;
        }
        // 1.0.41 (approved Server Off policy) — only cash is ever recorded as collected without Breadee. A card or
        // other method needs its authorisation online; refuse it up front instead of attempting an online
        // payment that cannot complete (1.0.40 then showed "Nothing was lost" although nothing was saved).
        if (intent.kind === "draft" && input.method !== "cash" && (useShift.getState().pendingLocalId != null || !(await isBackendReachable()))) {
          setPayError("Breadee is not reachable, so only cash can be taken right now. Card and other payment methods need a confirmed connection. Nothing was charged.");
          return;
        }
        // ONE settlement, whichever the target was. A draft has its order
        // created first (under the cart's own `client_op_id`, so a retry never
        // makes a second one); an existing order is already identified, and
        // `ensureOrder` is deliberately not reached on that path - it would
        // submit the cart's unrelated draft.
        //
        // 1.0.41 (F-WRITE) — both calls are BOUNDED (the cashier is never left on an endless "Charging...") and
        // both carry a stable idempotency id: the cart op id for the order, takeawayPayOpId(cart op id) for the
        // payment (an existing order keeps one id per order while it is unsettled). A resend after an
        // unconfirmed attempt therefore returns the recorded result instead of charging again.
        // 1.0.41 (F-COD-2) — re-checked at Confirm: a settle captured here may have been refused while the dialog was open.
        if (intent.kind === "order") {
          const held = await unresolvedLocalOrderSettle([intent.order.id]).then(
            (o) => ({ ok: true as const, o }),
            () => ({ ok: false as const, o: null }),
          );
          if (!held.ok || held.o) {
            setPayError(!held.ok ? LOCAL_PAYMENT_CHECK_FAILED_MESSAGE : held.o!.status === "needs_attention" ? LOCAL_PAYMENT_REFUSED_MESSAGE : LOCAL_PAYMENT_PENDING_MESSAGE);
            return;
          }
        }
        const draft =
          intent.kind === "draft" ? await withDeadline(ensureOrder(), INTERACTIVE_MONEY_DEADLINE_MS, "pos_submit_order") : null;
        if (intent.kind === "draft" && !draft) return;
        const orderId = intent.kind === "order" ? intent.order.id : (draft as SubmitOrderResult).order_id;
        const orderNumber =
          intent.kind === "order"
            ? (intent.order.order_number ?? intent.order.id.slice(0, 8))
            : (draft as SubmitOrderResult).order_number;
        let payOpId: string;
        if (intent.kind === "draft") {
          payOpId = takeawayPayOpId(useCart.getState().ensureOpId());
        } else {
          payOpId = existingPayOps.current.get(orderId) ?? crypto.randomUUID();
          existingPayOps.current.set(orderId, payOpId);
        }

        const result = await payOrder({ orderId, method: input.method, currency: input.currency, discount: input.discount, clientOpId: payOpId, deadlineMs: INTERACTIVE_MONEY_DEADLINE_MS });
        existingPayOps.current.delete(orderId);
        // 1.0.44 (BUG-02) - the drawer is re-read the moment the payment is confirmed, not after the receipt is
        // assembled (which may wait up to 2.5 s for the order's saved rate on a slow link).
        void shiftStore.refreshCashBox();

        // An existing order's lines come from the SERVER: there is no cart
        // behind it, and a receipt assembled from whatever the buffer happens to
        // hold would describe a different customer's food. Best-effort, because
        // the money has already changed hands by this point - a receipt with no
        // line detail is recoverable, refusing to show one is not.
        const receiptLines = existing ? await readOrderReceiptLines(orderId).catch(() => []) : null;

        // The completion sequence is deterministic and lives in one pure module:
        // present the receipt (data + visibility atomically) BEFORE the dialog
        // closes and the cart resets, so neither can race the receipt.
        const completion = completePayment({
          result,
          lines,
          receiptLines,
          existingOrder: existing,
          fallbackOrderNumber: orderNumber,
          tenantName: pos.tenantName,
          branchName: pos.branch.name,
          operatorName: pos.userName,
          primaryCurrency: currency,
          tenderCurrency: input.currency,
          rate,
          tenderedInput: input.tendered,
          // An LBP payment answers with the order's own rate; any other tender does not carry it.
          savedRate:
            currency !== "LBP" ? null : input.currency === "LBP" ? result.exchange_rate : await readSavedRate(orderId),
          shiftId,
          at: new Date().toLocaleString(),
        });

        for (const step of completion.steps) {
          if (step === "present-receipt") presentReceipt(completion.receipt);
          else if (step === "close-payment-dialog") setPayIntent(null);
          else if (step === "reset-cart") newOrder();
        }

        toast.push({ tone: "success", message: `Paid - order ${result.order_number}` });

        // Paying without having pressed Send is a normal takeaway flow, and the
        // kitchen still has to be told. The latch makes this safe to call
        // unconditionally: if Send already produced this order's ticket, the key
        // is spent and nothing is printed a second time.
        //
        // An EXISTING order is deliberately excluded. It was submitted, routed
        // and ticketed when it was created, minutes or hours ago; re-sending its
        // ticket on settlement would put a second copy of already-cooked food in
        // front of the kitchen. Paying is the only thing that just happened.
        if (draft) void ticketForOrder(draft, lines);

        // The settled order becomes - or stays - the Current Order, so the
        // receipt on screen and the order behind the buttons are the same sale.
        await adoptCreatedOrder(orderId);
      } catch (e) {
        // 1.0.41 (F-WRITE) — an UNCONFIRMED outcome (no answer in time, dropped link, 5xx) is never presented
        // as "nothing happened" and never turned into a second, independent payment:
        //   - a new cash sale: the cash is in hand, so the sale is kept DURABLY on this device under the SAME
        //     op ids (cart op id + takeawayPayOpId) — its replay is applied once, or returns the recorded
        //     result if the online attempt did commit;
        //   - anything else: the same payment id is kept for this order, and the operator is told not to
        //     collect again; pressing Confirm re-sends that id (the server returns the recorded result).
        if (isAmbiguousOutcome(e)) {
          if (intent.kind === "draft" && input.method === "cash") {
            try {
              await saveOfflineCashPayment(lines, { currency: input.currency, discount: input.discount }, { afterUnconfirmedOnline: true });
              return;
            } catch {
              // The durable save itself failed: fall through to the unconfirmed message; nothing is cleared.
            }
          }
          setPayError(
            "Breadee has not confirmed this payment yet. Do NOT collect again. Press Confirm to check the same payment - Breadee applies it at most once.",
          );
          return;
        }
        const c = classifyError(e);
        // The saved order is deliberately KEPT so a retry pays this same order.
        setPayError(c.hint ? `${c.message} ${c.hint}` : c.message);
      } finally {
        inFlight.current = false;
        setBusy(false);
      }
    },
    [
      adoptCreatedOrder,
      currency,
      ensureOrder,
      newOrder,
      payIntent,
      pos.branch.name,
      pos.tenantName,
      pos.userName,
      presentReceipt,
      rate,
      saveOfflineCashPayment,
      shiftId,
      shiftStore,
      ticketForOrder,
      toast,
    ],
  );

  /**
   * Put the DRAFT or an existing order ON ACCOUNT.
   *
   * The same spine as `confirmPayment` - ensureOrder for a draft, then a
   * single state-guarded RPC, then the deterministic completion - but the money
   * call is `pos_complete_on_account` and the receipt is a receivable. ONLINE
   * ONLY: a receivable is never enqueued to the offline outbox, so this refuses
   * with a message rather than queueing when offline. A customer is REQUIRED.
   */
  const confirmOnAccount = useCallback(
    async (input: {
      mode: "account" | "partial";
      amountNow: number;
      customerId: string;
      method: PaymentMethod;
      discountType: DiscountType;
      discountValue: string;
    }) => {
      const intent = payIntent;
      if (!intent) return;

      // Phase D — OFFLINE Takeaway/order on-account CAPTURE: capture the order (saveOfflineSend)
      // then chain an on_account_order receivable that settles after the order syncs. No server
      // RPC offline. The ONLINE path below is unchanged.
      if (!online) {
        if (!input.customerId) {
          setPayError("Choose a customer before putting a sale on account.");
          return;
        }
        if (!offlineScope || !shiftId) {
          setPayError("On-account sales need a connection. Reconnect before putting a sale on account.");
          return;
        }
        if (inFlight.current) return;
        inFlight.current = true;
        setBusy(true);
        setPayError(null);
        try {
          const ordScope = {
            tenantId: offlineScope.tenantId,
            branchId: offlineScope.branchId,
            cashierUserId: offlineScope.cashierUserId,
            deviceId: offlineScope.deviceId,
            terminalId: offlineScope.terminalId,
          };
          const offDiscount =
            input.discountType !== "none" && input.discountValue.trim() !== ""
              ? { discount_type: input.discountType, discount_value: Number(input.discountValue) }
              : undefined;
          if (intent.kind === "draft") {
            const lines = useCart.getState().lines;
            if (lines.length === 0) {
              setPayError("Add items before putting a sale on account.");
              return;
            }
            // 1.0.42 (P0 2026-11-17, #2123) — this cart's sale may ALREADY carry an offline cash payment (Pay was
            // pressed first; the cart is kept). Chaining an on-account behind it replays as a CASH sale on Breadee
            // and the receivable is refused — two tenders for one sale. Fail closed before anything is written.
            {
              const prior = await getPosOfflineTxnByOp(useCart.getState().ensureOpId());
              if (prior?.payment_intent) {
                setPayError("This sale already has a cash payment recorded on this device, so it cannot also be put on account. Start a new sale for the on-account order — don't collect again.");
                return;
              }
            }
            await saveOfflineSend(lines); // durable order capture (posOfflineTxns → takeaway_sale)
            const opId = useCart.getState().ensureOpId();
            const txn = await getPosOfflineTxnByOp(opId);
            if (!txn) {
              setPayError("Could not capture the order offline. Reconnect and retry.");
              return;
            }
            await orderOnAccountOffline({
              scope: ordScope,
              orderId: null,
              orderLocal: txn.local_txn_id,
              migOpId: takeawaySaleOpId(txn.local_txn_id),
              customerId: input.customerId,
              amount: input.amountNow,
              method: input.method,
              discount: offDiscount,
            });
            useCart.getState().reset();
          } else {
            // An existing shown order: only a hydrated canonical order id can be put on account
            // offline; a stale/offline order replays to a server conflict → needs_attention.
            const ord = intent.order;
            await orderOnAccountOffline({
              scope: ordScope,
              orderId: ord.id,
              orderLocal: null,
              migOpId: null,
              customerId: input.customerId,
              amount: input.amountNow,
              method: input.method,
              orderNumber: ord.order_number ?? null,
              discount: offDiscount,
            });
          }
          setPayIntent(null);
          toast.push({
            tone: "success",
            message: "Put on account offline",
            detail: "Recorded on this device — it will sync automatically when you reconnect.",
          });
        } catch (e) {
          const c = classifyError(e);
          setPayError(c.hint ? `${c.message} ${c.hint}` : c.message);
        } finally {
          inFlight.current = false;
          setBusy(false);
        }
        return;
      }

      if (!input.customerId) {
        setPayError("Choose a customer before putting a sale on account.");
        return;
      }
      if (inFlight.current) return;
      inFlight.current = true;
      setBusy(true);
      setPayError(null);
      const lines = useCart.getState().lines;
      const existing = intent.kind === "order";
      const discountFields =
        input.discountType !== "none" && input.discountValue.trim() !== ""
          ? { discountType: input.discountType as "percent" | "amount", discountValue: Number(input.discountValue) }
          : {};
      try {
        const draft = intent.kind === "draft" ? await ensureOrder() : null;
        if (intent.kind === "draft" && !draft) return;
        const orderId = intent.kind === "order" ? intent.order.id : (draft as SubmitOrderResult).order_id;
        const orderNumber =
          intent.kind === "order"
            ? (intent.order.order_number ?? intent.order.id.slice(0, 8))
            : (draft as SubmitOrderResult).order_number;

        const outcome = await performOnAccount({
          latch: onAccountLatch.current,
          submit: () =>
            completeOnAccount({
              orderId,
              customerId: input.customerId,
              amount: input.amountNow,
              method: input.method,
              ...discountFields,
            }),
          // Authoritative re-read used ONLY on a lost response: an on-account
          // completion moves the order to `completed`, so status decides it.
          reread: async (): Promise<OnAccountVerdict> => {
            const o = await readSettledOrder(orderId);
            if (!o) return "ambiguous";
            return o.status === "completed" ? "committed" : "open";
          },
        });

        if (!outcome.ok) throw outcome.error;

        let result = outcome.result;
        if (!result) {
          // Recovered: the server booked it but the response was lost. Best-effort
          // provisional figures for the receipt; the ledger on the server is truth.
          const o = await readSettledOrder(orderId).catch(() => null);
          const total = o?.total_amount ?? input.amountNow;
          const paidNow = input.mode === "partial" ? input.amountNow : 0;
          result = {
            payment_status: input.mode === "partial" ? "partial" : "unpaid",
            paid_usd: paidNow,
            outstanding_usd: Math.max(0, total - paidNow),
            order_number: o?.order_number ?? orderNumber,
            subtotal: total,
            discount: 0,
            // Operational figures for the receipt. On this recovered best-effort
            // path they are the read-back order total in its own currency (the
            // delivery fee is already inside `total`; its own line is omitted).
            total,
            outstanding: Math.max(0, total - paidNow),
            delivery_fee: 0,
          };
        }

        const receiptLines = existing ? await readOrderReceiptLines(orderId).catch(() => []) : null;

        const completion = completeOnAccountReceipt({
          result,
          lines,
          receiptLines,
          existingOrder: existing,
          fallbackOrderNumber: orderNumber,
          method: input.method,
          tenantName: pos.tenantName,
          branchName: pos.branch.name,
          operatorName: pos.userName,
          primaryCurrency: currency,
          savedRate: currency === "LBP" ? await readSavedRate(orderId) : null,
          shiftId,
          at: new Date().toLocaleString(),
        });

        for (const step of completion.steps) {
          if (step === "present-receipt") presentReceipt(completion.receipt);
          else if (step === "close-payment-dialog") setPayIntent(null);
          else if (step === "reset-cart") newOrder();
        }

        void shiftStore.refreshCashBox();
        toast.push({
          tone: "success",
          message: outcome.recovered
            ? `Order ${result.order_number} was already on account`
            : result.payment_status === "partial"
              ? `Partly paid - order ${result.order_number} on account`
              : `On account - order ${result.order_number}`,
        });

        if (draft) void ticketForOrder(draft, lines);
        await adoptCreatedOrder(orderId);
      } catch (e) {
        const c = classifyError(e);
        setPayError(c.hint ? `${c.message} ${c.hint}` : c.message);
      } finally {
        inFlight.current = false;
        setBusy(false);
      }
    },
    [
      adoptCreatedOrder,
      currency,
      ensureOrder,
      newOrder,
      online,
      payIntent,
      pos.branch.name,
      pos.tenantName,
      pos.userName,
      presentReceipt,
      shiftId,
      shiftStore,
      ticketForOrder,
      toast,
      offlineScope,
      saveOfflineSend,
    ],
  );

  const doOpenShift = useCallback(
    async (openingCash: number) => {
      if (!tenantId || !userId) return;
      setBusy(true);
      setShiftError(null);
      try {
        const result = await shiftStore.open({ tenantId, userId, branchId: pos.branch.id, openingCash, currency });
        setOpenShiftOpen(false);
        const pendingOpen = useShift.getState().pendingLocalId != null;
        // rc.12 — the server handed back the PREVIOUS shift because it refused that shift's offline close:
        // never "Shift opened" for an old shift (the closeRefused effect shows the reason).
        if (result?.continuedPrevious) return;
        toast.push({
          tone: "success",
          message: pendingOpen ? "Shift opened offline" : "Shift opened",
          detail: pendingOpen ? "It will sync to the server when the connection returns." : undefined,
        });
      } catch (e) {
        const c = classifyError(e);
        setShiftError(c.hint ? `${c.message} ${c.hint}` : c.message);
      } finally {
        setBusy(false);
      }
    },
    [currency, pos.branch.id, shiftStore, tenantId, toast, userId],
  );

  // rc.10 — set while the End Shift dialog is open OFFLINE: the server computes the expected cash and
  // the difference when the close syncs (pos_end_shift), so no fabricated local "expected" is shown.
  const [endShiftOfflineNote, setEndShiftOfflineNote] = useState<string | null>(null);
  const END_SHIFT_OFFLINE_NOTE =
    "Offline — the expected cash and the difference are calculated by the server when this close syncs. Count the drawer and enter the cash counted.";

  const startEndShift = useCallback(async () => {
    if (!shiftId) return;
    setShiftError(null);
    setEndShiftBlocked(false);
    setExpected(null);
    setEndShiftOfflineNote(null);
    setEndShiftOpen(true);
    // rc.10 — OFFLINE (or an offline-opened shift that has no server shift yet): no server read at all —
    // the rc.9 raw "TypeError: Failed to fetch" came from this pos_shift_expected call.
    if (!online || useShift.getState().pendingLocalId) {
      setEndShiftOfflineNote(END_SHIFT_OFFLINE_NOTE);
      return;
    }
    try {
      setExpected(await getShiftExpected(shiftId));
    } catch (e) {
      if (isTransportFailure(e)) {
        setEndShiftOfflineNote(END_SHIFT_OFFLINE_NOTE);
        return;
      }
      const c = classifyError(e);
      setShiftError(c.hint ? `${c.message} ${c.hint}` : c.message);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shiftId, online]);

  const doEndShift = useCallback(
    async (input: { actual: number; notes: string | null; treatment: DeliveryFeeCashTreatment }) => {
      setBusy(true);
      setShiftError(null);
      // Snapshotted BEFORE the close. Closing clears the active shift and the
      // order store follows it, so the report would otherwise describe an empty
      // shift - the one thing an end-of-shift report must not do.
      const closing = useShiftOrders.getState().orders;
      // rc.10 — OFFLINE End Shift: capture the durable end_shift op (barrier over every op of this shift
      // → the canonical close replays LAST) through the already-certified engine; never the live RPC.
      const closeOffline = async () => {
        if (!offlineScope) throw new Error("Ending the shift offline needs this device's offline session. Reconnect to end the shift.");
        const ended = await shiftStore.closeOffline({
          scope: offlineScope,
          actualCashCounted: input.actual,
          notes: input.notes,
          deliveryFeeCashTreatment: input.treatment,
        });
        setClosedShiftOrders(closing);
        setEndShiftOpen(false);
        setEndShiftOfflineNote(null);
        newOrder();
        toast.push({
          tone: "success",
          message: "Shift ended offline",
          detail:
            ended.dependencyCount > 0
              ? `It will close on the server after this shift's ${ended.dependencyCount} pending operation${ended.dependencyCount === 1 ? "" : "s"} sync.`
              : "It will close on the server when the connection returns.",
        });
      };
      try {
        if (!online || useShift.getState().pendingLocalId) {
          await closeOffline();
          return;
        }
        try {
          await shiftStore.close({
            actualCashCounted: input.actual,
            notes: input.notes,
            deliveryFeeCashTreatment: input.treatment,
          });
        } catch (e) {
          // The connection dropped between the dialog and the close: capture it offline instead of a
          // raw transport error (pos_end_shift is replay-safe; a duplicate would dedupe on client_op_id).
          if (isTransportFailure(e)) {
            await closeOffline();
            return;
          }
          throw e;
        }
        setClosedShiftOrders(closing);
        setEndShiftOpen(false);
        newOrder();
      } catch (e) {
        const c = classifyError(e);
        setShiftError(c.hint ? `${c.message} ${c.hint}` : c.message);
        // Part 6 — End Shift refused because open orders remain: offer the Transfer action.
        if (c.kind === "open_orders_block") setEndShiftBlocked(true);
      } finally {
        setBusy(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [newOrder, shiftStore, online, offlineScope, toast],
  );

  // --- keyboard --------------------------------------------------------------
  const categoryIds = useMemo(() => [ALL_CATEGORIES, ...categories.map((c) => c.id)], [categories]);

  // Route switching, shift and window controls stay live in BOTH modes.
  useShortcuts({
    routeTakeaway: () => setMode("takeaway"),
    routeDineIn: () => tablesGate.allowed && setMode("dine_in"),
    routeDelivery: () => deliveryGate.allowed && setMode("delivery"),
    openShift: () => !shiftId && setOpenShiftOpen(true),
    endShift: () => shiftId && void startEndShift(),
    fullscreen: doToggleFullscreen,
  });

  // Menu + buffer bindings. Live whenever the MENU is on screen - Takeaway, or
  // Dine-in Add Items - because in both cases these keys edit the same buffer.
  // Disabled on the table map so the arrows drive the grid instead: one binding,
  // one owner, decided by what the operator can actually see. Delivery excluded
  // outright: it shows no menu and holds no buffer, so a key that edited one
  // would be editing something invisible.
  useShortcuts(
    {
      // The menu Search Bar is intentionally hidden on the POS routes, so its
      // Ctrl+K / "/" shortcut was removed entirely (binding + handler) - there is
      // no "search" id in the keyboard model any more, so nothing focuses the
      // sr-only field and nothing advertises a dead shortcut in the F1 help. The
      // menu is browsed by category instead.
      prevCategory: () => setCategory((c) => stepCategory(categoryIds, c, -1)),
      nextCategory: () => setCategory((c) => stepCategory(categoryIds, c, 1)),
      lineUp: () => cart.moveSelection(-1),
      lineDown: () => cart.moveSelection(1),
      qtyUp: () => cart.selectedKey && cart.adjustQuantity(cart.selectedKey, 1),
      qtyDown: () => cart.selectedKey && cart.adjustQuantity(cart.selectedKey, -1),
      removeLine: () => cart.selectedKey && removeLine(cart.selectedKey),
    },
    // Live wherever the MENU is: Takeaway, Dine-in Add Items, and now Delivery
    // Add Items. Still off on the Delivery customer half, where the arrows and
    // Ctrl+K belong to the customer search rather than a menu that is not shown.
    (!dineInActive || addingToTable) && (!deliveryActive || addingToDelivery),
  );

  // Takeaway-only. New order, payment and the receipt belong to a takeaway
  // order; a dine-in round has none of them in Level 2B, and Delivery has no
  // order at all in Level 3A - F4 must not be able to open a payment there.
  useShortcuts(
    {
      newOrder,
      openPayment,
      print: () => receiptStore.reopen(),
    },
    !dineInActive && !deliveryActive,
  );

  // --- gates -----------------------------------------------------------------
  const noShiftGate: Gate = shiftId
    ? { allowed: true, reason: null }
    : { allowed: false, reason: "Open a shift before sending orders or taking payment." };
  const createGate: Gate = pos.gates.createOrders.allowed ? noShiftGate : pos.gates.createOrders;
  const payGate: Gate = pos.gates.takePayments.allowed ? noShiftGate : pos.gates.takePayments;

  // --- access ----------------------------------------------------------------
  if (!pos.ready || session.loading) {
    return (
      <div className="h-full space-y-3 p-6">
        <Skeleton className="h-14 w-full" />
        <div className="grid h-[70vh] grid-cols-[1fr_360px] gap-3">
          <Skeleton className="h-full" />
          <Skeleton className="h-full" />
        </div>
      </div>
    );
  }

  if (!pos.allowed) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <Card className="max-w-md p-8">
          <EmptyState
            title="POS is not available for this account"
            hint={pos.denialReason ?? "You are not allowed to use POS."}
            action={
              <Button variant="ghost" onClick={() => navigate("/dashboard")}>
                Back to dashboard
              </Button>
            }
          />
        </Card>
      </div>
    );
  }

  // The FOUR POS routes, and only those four. Settings, Reports and Customers
  // are Desktop surfaces reached by leaving the workspace through Close; putting
  // them in this rail would make the till a place to administer the business
  // from, which is a different job done by a different person.
  const routes: PosRoute[] = [
    {
      key: "takeaway",
      label: "Takeaway",
      icon: "takeaway",
      to: "/pos",
      enabled: true,
      active: mode === "takeaway" && !ordersOpen && !openTablesOpen,
      onSelect: () => setMode("takeaway"),
    },
    {
      key: "dine_in",
      label: "Dine-in",
      icon: "dine-in",
      to: "/pos",
      enabled: tablesGate.allowed,
      reason: tablesGate.reason,
      active: mode === "dine_in" && !ordersOpen && !openTablesOpen,
      onSelect: () => {
        rcLogNav("dine_in", tablesGate.allowed, "setMode(dine_in)");
        setMode("dine_in");
      },
    },
    {
      key: "delivery",
      label: "Delivery",
      icon: "delivery",
      to: "/pos",
      enabled: deliveryGate.allowed,
      reason: deliveryGate.reason,
      active: mode === "delivery" && !ordersOpen && !openTablesOpen,
      onSelect: () => {
        rcLogNav("delivery", deliveryGate.allowed, "setMode(delivery)");
        setMode("delivery");
      },
    },
    {
      // Open Tables: a read-only lens over the dine-in table map showing every
      // table that still owes money. Gated EXACTLY like Dine-in (`canViewTables`,
      // which is what `pos_table_map` itself demands) - viewing outstanding tables
      // is viewing tables by another presentation, so it needs no new permission.
      // A count-only badge; a row opens the canonical bill in Dine-in.
      key: "open_tables",
      label: "Open Tables",
      icon: "open-tables",
      to: "/pos",
      enabled: tablesGate.allowed,
      reason: tablesGate.reason,
      active: openTablesOpen,
      badge: openTablesCount,
      onSelect: openOpenTables,
    },
    {
      // Desktop 1.0.35 (B2) — Transfer Center. Opens the consolidated transfer surface (Send /
      // Incoming / Manage). Gated on having ANY transfer capability; per-tab + server enforce the rest.
      key: "transfer",
      label: "Transfer",
      icon: "transfer",
      to: "/pos",
      enabled: transferRailAllowed,
      reason: transferRailAllowed ? undefined : "You do not have permission to use transfers.",
      active: transferCenterOpen,
      onSelect: () => {
        rcLogNav("transfer", transferRailAllowed, "openTransferCenter");
        setTransferCenterOpen(true);
      },
    },
    ...(forceEndBrowserAllowed
      ? [
          {
            // R4 (1.0.36) — supervisor Force-End browser. Lists the branch's OPEN shifts and force-ends
            // another cashier's stuck shift. Gated on pos.close_other_shifts + select_recipient; the
            // server (and pos_shifts_list's own owner/view_all_shifts gate) re-enforce everything.
            key: "force_end",
            label: "Force-End",
            icon: "clock" as const,
            to: "/pos",
            enabled: true,
            active: forceEndBrowserOpen,
            onSelect: () => {
              rcLogNav("force_end", forceEndBrowserAllowed, "openForceEndBrowser");
              setForceEndBrowserOpen(true);
            },
          },
        ]
      : []),
    {
      // The EXISTING orders workspace, given the rail entry the approved design
      // puts it in. It opens the same modal the status bar used to, with the
      // same shift-order collection, the same manual print and the same reversal
      // dialog behind it - one surface, reached from a more obvious place.
      key: "orders",
      label: "Orders",
      icon: "orders",
      to: "/pos",
      enabled: true,
      active: ordersOpen,
      onSelect: () => setOrdersOpen(true),
    },
  ];

  return (
    <>
      {/* TEMPORARY RC-only offline-access readout. Renders nothing in a normal build. */}
      <RcDiagnosticStrip snapshot={rcSnapshot} />
      <PosShell
        routes={routes}
        /* CLOSE returns to the Desktop main page. It is a route change and
           nothing else: no sign-out, no shift close, no cart reset, no table or
           delivery state discarded beyond the unmount cleanups this component
           already declares. */
        onExit={() => navigate("/dashboard")}
        onToggleFullscreen={doToggleFullscreen}
        isFullscreen={fullscreen}
        tenantName={pos.tenantName}
        /* The footer reads the build's own version; nothing is passed for it. */
        ready={menuState === "ready"}
        online={online}
        pendingSync={pending}
        pendingElsewhere={pendingElsewhere}
        cartDrawerOpen={cartDrawerOpen}
        onCartDrawerChange={setCartDrawerOpen}
        /* Left or right, in the customized layout only. The DEFAULT layout is
           pinned to `right` regardless of what a stored layout says, so a
           terminal that switches back to Default gets the production screen
           exactly as it was - down to which side the order is on. */
        cartSide={customLayoutActive ? gridLayout.orderPanel : "right"}
        cartTitle={deliveryActive ? "Customer" : dineInActive ? "Table bill" : "Current order"}
        /* Delivery passes NO summary, so the drawer-width bottom bar - Pay
           included - is not rendered at all. Level 3A has no order to settle,
           and a disabled Pay would still suggest there is one. */
        cartSummary={
          deliveryActive
            ? undefined
            : dineInActive
            ? {
                // The disabled state is decided in `lib/pos/dineInActions.ts`,
                // not by a literal here - and it is derived from the SAME
                // `payTableGate` result the bill panel and F4 use, so the bottom
                // bar cannot hold a different opinion about whether this bill may
                // be settled. `onPay` opens the dialog; it never charges.
                ...dineInBottomBar({ summary: dineIn.summary, payGate: dineIn.payGate }),
                currency,
                onPay: dineIn.requestPay,
              }
            : {
                itemCount,
                subtotal,
                currency,
                onPay: openPayment,
                payDisabled: cart.lines.length === 0 || busy || !shiftId,
              }
        }
        statusBar={(layout) => (
          <PosStatusBar
            tenantName={pos.tenantName}
            branchName={pos.branch.name}
            allBranches={pos.allBranches}
            tenantId={tenantId}
            branchId={pos.branch.id}
            branchOptions={pos.branchOptions}
            onSelectBranch={pos.setOperationalBranch}
            operatorName={pos.userName}
            roleLabel={roleLabel(pos.role)}
            shift={shiftStore.shift}
            cashBox={shiftStore.cashBox}
            drawerVisible={canSeeDrawer(session.permissions, shiftStore.shift?.status === "open")}
            loadOfflineDrawer={loadOfflineDrawer}
            currency={currency}
            online={online}
            offlineMode={session.offlineMode || shiftStore.offlineRestored || !backendReachable}
            pendingSync={pending}
            layout={layout}
            onOpenShift={() => setOpenShiftOpen(true)}
            onEndShift={() => void startEndShift()}
            canOpenShift={pos.gates.openShift.allowed}
            openShiftReason={pos.gates.openShift.reason}
            /* The SAME collection the right panel renders - one array, so the
               count beside End shift cannot disagree with the list. */
            shiftOrders={shiftOrders.orders}
            selectedOrderId={currentOrder?.id ?? null}
            /* Choosing an order here loads it into the Current Order panel and
               nothing more: no submit, no clone, no payment state touched. */
            onSelectOrder={showSavedOrder}
            onOpenOrders={() => setOrdersOpen(true)}
            onOpenDelivery={() => setDeliveryOpen(true)}
          />
        )}
        /* One menu implementation, used by Takeaway, Dine-in Add Items AND
           Delivery Add Items. A second menu would be a second place for prices
           to drift. */
        work={(layout) => (
          <div className="flex h-full min-h-0 flex-col">
            {deliveryActive && !addingToDelivery ? (
              /* Customer half of Delivery: no menu grid is reachable from here. */
              delivery.work(layout)
            ) : dineInActive && dineIn.view === "map" ? (
              dineIn.work(layout)
            ) : (
            <>
              <div className="mb-3 flex shrink-0 items-center gap-2">
                {addingToTable && (
                  <span className="rounded-lg bg-brand-soft px-3 py-2 text-xs font-extrabold text-brand-dark">
                    Adding to {dineIn.selected?.name}
                  </span>
                )}
                {addingToDelivery && (
                  <>
                    <Button variant="ghost" onClick={delivery.requestLeaveAddItems}>
                      Back to customer
                    </Button>
                    {/* WHO this order is for, pinned above the menu. Without it
                        the one screen where items are chosen is also the one
                        screen that never says whose delivery they are for. */}
                    {delivery.identity}
                  </>
                )}
                {/* The visible menu Search Bar is intentionally hidden on the
                    POS routes (product request) to reclaim vertical space and
                    declutter. The field stays in the DOM but visually hidden
                    (sr-only) so the query state/filtering plumbing is NOT
                    deleted; the Ctrl+K / "/" shortcut that used to focus it has
                    been removed from the keyboard model entirely (see
                    useShortcuts above and lib/keyboard/shortcuts.ts), so nothing
                    can focus this invisible field. The menu is browsed by
                    category instead. */}
                <div className="sr-only">
                  <Input
                    ref={searchRef}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search the menu (Ctrl+K)"
                    className="max-w-md"
                  />
                </div>
                {!online && (
                  <span className="rounded-lg bg-amber-100 px-3 py-2 text-xs font-bold text-amber-900">
                    Offline - Takeaway cash sales are saved here and sync when the connection returns
                    {offlinePending > 0 ? ` (${offlinePending} pending)` : ""}
                  </span>
                )}
                {menuStale && (
                  <span className="rounded-lg bg-slate-100 px-3 py-2 text-xs font-semibold text-sub">
                    Cached menu from {new Date(menuStale).toLocaleTimeString()}
                  </span>
                )}
                {/* Offline orders sent to the kitchen but not yet paid, resumable
                    after a restart (the in-memory cart is gone, the order is
                    durable). Offered only when the cart is empty so it never
                    competes with an order being built. */}
                {resumable.length > 0 && cart.lines.length === 0 && (
                  <button
                    type="button"
                    onClick={() => resumeOfflineOrder(resumable[0])}
                    className="rounded-lg bg-brand-soft px-3 py-2 text-xs font-bold text-brand-dark hover:bg-brand-soft/80"
                    title="Rebuild this offline order in the cart so you can take payment"
                  >
                    Resume &amp; pay offline order OFF-{resumable[0].local_txn_id.slice(0, 6).toUpperCase()}
                    {resumable.length > 1 ? ` (+${resumable.length - 1} more)` : ""}
                  </button>
                )}
              </div>

              {/* The category strip belongs to the DEFAULT presentation. In the
                  customized layout the operator's own category keys are the
                  navigation, and a second row of categories above them would be
                  two ways to mean one thing. It is also stood down in the
                  categorized view, where the category CARDS are the navigation. */}
              {!customLayoutActive && !categorizedActive && (
                <div className="mb-3">
                  <CategoryNavigation categories={categories} counts={categoryCounts} selected={category} onSelect={setCategory} />
                </div>
              )}

              {/* Categorized view: a Back control returns from a category's items
                  to the category cards. Shown only while a category is open; on
                  the cards themselves the cards ARE the navigation. */}
              {categorizedActive && menuDrilled && (
                <div className="mb-3 flex shrink-0 items-center gap-3">
                  <button
                    type="button"
                    onClick={() => setMenuDrilled(false)}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-line bg-white px-4 text-sm font-semibold text-ink transition hover:border-brand/40 hover:bg-brand-soft/40"
                  >
                    <span aria-hidden className="text-base leading-none rtl:rotate-180">←</span>
                    Categories
                  </button>
                  <span className="text-sm font-bold text-ink">{drilledCategoryLabel}</span>
                </div>
              )}

              {menuState === "loading" && (
                <div className="grid flex-1 grid-cols-3 content-start gap-3">
                  {Array.from({ length: 9 }).map((_, i) => (
                    <Skeleton key={i} className="h-[104px]" />
                  ))}
                </div>
              )}

              {menuState === "error" && (
                <ErrorState title="The menu could not be loaded" message={menuError ?? ""} onRetry={() => void fetchMenu()} />
              )}

              {/* ONE ENGINE, TWO PRESENTATIONS.
                  Both branches call the SAME `addItem` with the SAME canonical
                  item and the SAME resolved price, so everything downstream -
                  the cart, modifiers, notes, discounts, payment, kitchen
                  routing, stock and reporting - is identical whichever is on
                  screen. Nothing below this point knows which one was used.

                  SEARCH STAYS LIVE IN BOTH. When a cashier types, the customized
                  grid gives way to the searchable menu, because "the customer
                  wants something that is not on a key" must never be a dead end.
                  With the field empty the custom grid is back, and it does not
                  scroll. */}
              {menuState === "ready" &&
                (customLayoutActive && query.trim() === "" ? (
                  <CustomGrid
                    layout={gridLayout}
                    itemsById={itemsById}
                    currency={currency}
                    rate={rate}
                    itemsNeedingChoice={itemsNeedingChoice}
                    onPick={addItem}
                  />
                ) : categorizedActive && !menuDrilled && query.trim() === "" ? (
                  /* Categorized view, first screen: the category cards. Choosing
                     one sets the existing `category` and drills into the SAME
                     item grid every other presentation uses. */
                  <CategoryPicker entries={categoryPickerEntries} onPick={pickCategory} />
                ) : visibleItems.length === 0 ? (
                  <EmptyState title="No items match" hint="Try a different category, or clear the search." />
                ) : (
                  <MenuItemGrid
                    items={visibleItems}
                    columns={layout.menuColumns}
                    currency={currency}
                    rate={rate}
                    itemsNeedingChoice={itemsNeedingChoice}
                    onPick={addItem}
                  />
                ))}
            </>
            )}
          </div>
        )}
        cart={(layout) =>
          deliveryActive ? (
            /* The side panel is Delivery's own: the customer, then the cart,
               then the order that was sent. It mounts `CartPanel` WITHOUT a
               `payGate`, so Pay is not rendered at all rather than disabled. */
            delivery.panel(layout)
          ) : dineInActive ? (
            dineIn.view === "add_items" ? (
              dineIn.roundPanel(layout)
            ) : (
              dineIn.bill(layout)
            )
          ) : (
            /* TAKEAWAY. Exactly two things can occupy this column, and which one
               is an explicit gesture rather than "is the cart empty" - a panel
               that swaps itself out when a cashier clears a line is a panel that
               disappears at the worst moment.

                 * a SAVED order - real number, real state, and actions bound to
                   that order;
                 * the DRAFT - the live cart, with no order number because the
                   server has not been told about it yet.

               There is no third thing, and in particular no invented `Order 1`. */
            viewingSavedOrder ? (
              <section className="flex h-full min-h-0 flex-col border-l border-line bg-white" aria-label="Current order">
                <CurrentOrderPanel
                  order={currentOrder}
                  count={shiftOrders.orders.length}
                  position={shiftOrders.index + 1}
                  hasShift={Boolean(shiftId)}
                  loading={shiftOrders.loading}
                  error={shiftOrders.error}
                  tenantName={pos.tenantName}
                  branchName={pos.branch.name}
                  staffName={pos.userName}
                  shiftId={shiftId}
                  fallbackCurrency={currency}
                  tableName={
                    currentOrder?.table_id
                      ? (tableStore.map.tables.find((t) => t.id === currentOrder.table_id)?.name ?? null)
                      : null
                  }
                  onStep={stepSavedOrder}
                  /* The MANUAL layer - receiptStore.present and never
                     presentReceipt, so reviewing an order cannot auto-print. */
                  onPresentReceipt={(receipt) => receiptStore.present(receipt)}
                  onPay={openPaymentForOrder}
                  payGate={payGate}
                  payBusy={busy}
                  onNewOrder={showDraft}
                  onReverse={startReverse}
                  onOpenOrder={showSavedOrder}
                />
              </section>
            ) : (
              /* The ORDER-level note now lives INSIDE the panel header as a
                 compact control (see CartPanel `orderNote`/`onOrderNoteChange`),
                 reclaiming the ~64px the standalone field used to cost above the
                 list. Same `orderNote` state, same `editOrderNote` handler, same
                 orderNote -> pos_orders.notes plumbing - only the placement
                 changed, and the panel is once again the sole child of the
                 column. */
              <CartPanel
                lines={cart.lines}
                selectedKey={cart.selectedKey}
                currency={currency}
                subtotal={subtotal}
                shiftOpen={Boolean(shiftId)}
                busy={busy}
                savedOrderNumber={cart.savedOrder?.order_number ?? null}
                createGate={createGate}
                payGate={payGate}
                onSelect={cart.select}
                onAdjust={cart.adjustQuantity}
                onRemove={removeLine}
                onEditNote={setNoteKey}
                onSendToKitchen={() => void sendToKitchen()}
                onPay={openPayment}
                onOpenShift={() => setOpenShiftOpen(true)}
                onNewOrder={clearOrder}
                orderNote={orderNote}
                onOrderNoteChange={editOrderNote}
                /* An unsaved draft is scratch. The saved-order status already
                   shows in the header, and clearing a sent order is guarded by
                   its own confirm, so the destructive label stays short. */
                clearLabel="Clear cart"
                orderCarousel={
                  <OrderCarousel
                    orderNumber={null}
                    count={shiftOrders.orders.length}
                    position={shiftOrders.index + 1}
                    draft
                    draftItemCount={itemCount}
                    onStep={stepSavedOrder}
                  />
                }
                onPrint={() => void printCurrentOrder()}
                printBusy={printingOrder}
              />
            )
          )
        }
      />

      {dineInActive && dineIn.dialogs}
      {deliveryActive && delivery.dialogs}

      {/* Open Tables: a read-only lens over the dine-in map. It reads the same
          shared table store the workspace uses and settles nothing itself - a row
          hands the table to the canonical Dine-in bill panel. */}
      <OpenTablesModal
        open={openTablesOpen}
        onClose={() => setOpenTablesOpen(false)}
        tables={effectiveTables}
        loading={tableStore.loading}
        error={tableStore.error}
        onRetry={refreshTables}
        sectionFor={(id) => openTableSections.get(id) ?? null}
        now={openTablesNow}
        onSelectTable={openTableInService}
      />

      {/* Operations surfaces. All three read the ONE shift-order store and all
          three reverse through the ONE dialog, so no screen can hold its own
          opinion about what an order's state permits. */}
      <OrdersModal
        open={ordersOpen}
        onClose={() => setOrdersOpen(false)}
        tenantId={tenantId}
        branchId={pos.branch.id}
        shiftId={shiftId}
        currency={currency}
        tableNameFor={(id) => (id ? (tableStore.map.tables.find((t) => t.id === id)?.name ?? null) : null)}
        shiftOrders={shiftOrders.orders}
        shiftOffline={shiftOrders.offline ? { limited: shiftOrders.limited } : null}
        selectedOrderId={currentOrder?.id ?? null}
        /* View closes the modal and loads that exact order into the Current
           Order panel behind it - the one place an order is acted on. It is a
           selection: no submit RPC, no clone, no change of payment state. */
        onSelectOrder={showSavedOrder}
        onPrintOrder={(o) => void printShiftOrder(o)}
        onReverseOrder={startReverse}
        /* The same panel, as a read-only preview beside the table. It is
           deliberately given no Pay and no New order here: settlement belongs
           beside the till's Current Order, not inside a browsing surface where
           the operator is comparing rows. */
        detail={
          <CurrentOrderPanel
            order={currentOrder}
            count={shiftOrders.orders.length}
            position={shiftOrders.index + 1}
            hasShift={Boolean(shiftId)}
            loading={shiftOrders.loading}
            error={shiftOrders.error}
            tenantName={pos.tenantName}
            branchName={pos.branch.name}
            staffName={pos.userName}
            shiftId={shiftId}
            fallbackCurrency={currency}
            tableName={currentOrder?.table_id ? (tableStore.map.tables.find((t) => t.id === currentOrder.table_id)?.name ?? null) : null}
            onStep={stepSavedOrder}
            /* The MANUAL layer - deliberately receiptStore.present and not
               presentReceipt, so reviewing an order can never auto-print. */
            onPresentReceipt={(receipt) => receiptStore.present(receipt)}
            onReverse={startReverse}
            onOpenOrder={showSavedOrder}
          />
        }
      />

      <DeliveryModal
        open={deliveryOpen}
        onClose={() => setDeliveryOpen(false)}
        shiftId={shiftId}
        currency={currency}
        shiftOrders={shiftOrders.orders}
        onSelectOrder={showSavedOrder}
        onPrintOrder={(o) => void printShiftOrder(o)}
        onReverseOrder={startReverse}
      />

      <ReverseOrderDialog
        order={reversing?.order ?? null}
        action={reversing?.action ?? null}
        onClose={() => setReversing(null)}
        /* Authoritative re-read: the reversed order's new state, its removal
           from the open counts, and the drawer are all read back rather than
           patched locally. */
        onDone={() => {
          refreshShiftOrders();
          void shiftStore.refreshCashBox();
        }}
        /* Phase-D offline reversal: online this is ignored (byte-identical live path); when the
           backend is unreachable it CAPTURES the reversal locally, but only for an order whose
           refund-proof was hydrated while online (fail-closed → otherwise "reconnect required"). */
        offline={{
          online,
          offlineReady: offlineReadiness.ready,
          // 1.0.42 (P0) — a never-sent local sale is voided on this device; it needs the SAME authority the
          // server's void enforces (pos.cancel_orders), checked here because no server call is made.
          canCancelOrders: canCancelOrders(pos.access).allowed,
          scope: offlineScope
            ? {
                tenantId: offlineScope.tenantId,
                branchId: offlineScope.branchId,
                cashierUserId: offlineScope.cashierUserId,
                deviceId: offlineScope.deviceId,
                terminalId: offlineScope.terminalId,
              }
            : null,
        }}
      />

      {/* Walking away from an order the kitchen is already cooking.
          The order NUMBER is named, because that is the only thing the cashier
          can use to find the money again - and right now finding it means the
          web app, which this dialog says rather than implying. */}
      <Modal
        open={clearConfirm}
        title="Leave this order unpaid?"
        size="sm"
        onClose={() => setClearConfirm(false)}
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setClearConfirm(false)}>
              Keep it
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                setClearConfirm(false);
                newOrder();
              }}
            >
              Leave it unpaid
            </Button>
          </div>
        }
      >
        <div className="space-y-2 text-sm">
          <p>
            Order <strong>{sentButUnpaid?.order_number}</strong> has been sent to the kitchen and has not been paid.
          </p>
          <p className="text-sub">
            Clearing here does not cancel it. It stays open on the server, it cannot be paid from this terminal
            afterwards, and it will stop this shift from being closed until someone settles or cancels it in the
            Breadee web app.
          </p>
          <p className="text-sub">Press Pay instead if the customer is settling now.</p>
        </div>
      </Modal>

      {/* R6 (1.0.36): the on-account customer picker's verify-and-link prompt. Driven by the
          picker's exposed conflict surface so a same-OU phone clash is operator-verified, never
          silently linked. */}
      <CustomerConflictDialog
        open={customerPicker.conflict.open}
        existingName={customerPicker.conflict.existingName}
        incomingName={customerPicker.conflict.incomingName}
        saving={customerPicker.conflict.saving}
        error={customerPicker.conflict.error}
        onUseExisting={customerPicker.conflict.onUseExisting}
        onClose={customerPicker.conflict.onCancel}
      />

      <ModifierDialog
        open={Boolean(pickerItem)}
        item={pickerItem?.item ?? null}
        basePrice={pickerItem?.price ?? 0}
        groups={pickerItem?.groups ?? []}
        optionsByGroup={optionsByGroup}
        currency={currency}
        rate={rate}
        ingredientCustomization={features.ingredientCustomization}
        onCancel={() => setPickerItem(null)}
        onConfirm={confirmPicker}
      />

      <LineNoteDialog
        open={Boolean(noteKey)}
        lineName={cart.lines.find((l) => l.key === noteKey)?.name ?? ""}
        initialNote={cart.lines.find((l) => l.key === noteKey)?.kitchen_note ?? null}
        onCancel={() => setNoteKey(null)}
        onSave={(note) => {
          if (noteKey) cart.setNote(noteKey, note);
          setNoteKey(null);
        }}
      />

      {/* ONE payment dialog for both targets. The figure it opens on is the
          target's own subtotal - the cart's while drafting, the SERVER's stored
          subtotal for a saved order - and every figure that reaches the receipt
          afterwards is `pos_pay_order`'s response, never either of these. */}
      <PaymentDialog
        open={payIntent !== null}
        busy={busy}
        subtotal={
          payIntent?.kind === "order"
            ? (payIntent.order.subtotal ?? payIntent.order.total_amount ?? 0)
            : subtotal
        }
        primaryCurrency={currency}
        rate={rate}
        discountGate={pos.gates.applyDiscounts}
        payGate={payGate}
        paymentMethods={activePaymentMethods}
        orderNumber={
          payIntent?.kind === "order"
            ? (payIntent.order.order_number ?? null)
            : (cart.savedOrder?.order_number ?? null)
        }
        error={payError}
        // rc.10 — On Account / Partial OFFLINE: the capture engine (saveOfflineSend → orderOnAccountOffline,
        // replay-safe pos_complete_on_account) already exists; rc.9 still hard-gated these props on
        // `online`, so both modes were always locked offline. Offline they need what confirmOnAccount
        // needs: this device's offline scope + an open shift (a customer is then chosen from the cache).
        onAccountDisabledReason={
          !pos.gates.takeOnAccount.allowed
            ? pos.gates.takeOnAccount.reason
            : online || (offlineScope != null && Boolean(shiftId))
              ? null
              : "Open a shift on this device to put sales on account offline."
        }
        onAccount={
          pos.gates.takeOnAccount.allowed && (online || (offlineScope != null && Boolean(shiftId)))
            ? {
                enabled: true,
                customer: customerPicker.selected,
                search: customerPicker.searchProps,
                onClearCustomer: customerPicker.clearSelection,
                onConfirmAccount: (v) => void confirmOnAccount(v),
              }
            : undefined
        }
        onCancel={() => setPayIntent(null)}
        onConfirm={(input) => void confirmPayment(input)}
      />

      <OpenShiftDialog
        open={openShiftOpen}
        busy={busy}
        branchName={pos.branch.name}
        currency={currency}
        gate={pos.gates.openShift}
        error={shiftError}
        onCancel={() => setOpenShiftOpen(false)}
        onConfirm={(cash) => void doOpenShift(cash)}
      />

      <EndShiftDialog
        open={endShiftOpen}
        busy={busy}
        expected={expected}
        offlineNote={endShiftOfflineNote}
        currency={currency}
        gate={pos.gates.endOwnShift}
        error={shiftError}
        onCancel={() => setEndShiftOpen(false)}
        onConfirm={(input) => void doEndShift(input)}
        onTransferOpenOrders={
          endShiftBlocked && canCreateTransfer(pos.access).allowed
            ? () => {
                setEndShiftOpen(false);
                setTransferOpen(true);
              }
            : undefined
        }
        onForceEndShift={
          endShiftBlocked && forceEndRequestGate.allowed
            ? () => {
                setEndShiftOpen(false);
                setForceEndOpen(true);
              }
            : undefined
        }
      />

      {/* POS Final W5 (Part 6) — sender's Transfer flow, opened from the blocked End-Shift dialog. */}
      <TransferDialog
        open={transferOpen}
        shiftId={shiftId}
        branchId={pos.branch.id}
        onCancel={() => setTransferOpen(false)}
        onCreated={(res) => {
          setTransferOpen(false);
          setEndShiftBlocked(false);
          toast.push({
            tone: "success",
            message: `Transfer created — ${res.orderCount} order${res.orderCount === 1 ? "" : "s"} sent for approval.`,
            detail: "The orders stay yours until the recipient approves, so End Shift stays blocked until then.",
          });
        }}
      />

      {/* POS Final W5 (Part 6) — incoming transfers to this operator, shown on Open Shift (§6.7).
          Fixed, top-centered, below modals; self-hides when there is no open shift or nothing pending. */}
      <div className="pointer-events-none fixed inset-x-0 top-2 z-40 flex justify-center px-4">
        <div className="pointer-events-auto w-full max-w-2xl space-y-2">
          {/* Final Foundation (SEC) — capture lock: new sales paused, recorded work still syncs. */}
          {session.captureLock && (
            <div role="alert" data-testid="capture-lock-banner" className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-900">
              {CAPTURE_LOCK_MESSAGE[session.captureLock]}
            </div>
          )}
          <PendingTransfersBanner
            openShiftId={shiftId}
            onApproved={() => {
              void refreshShiftOrders();
              void shiftStore.refreshCashBox();
              void useTables.getState().refresh({ tenantId, branchId: pos.branch.id });
            }}
          />
          {/* R4 (1.0.36) — Force End Shift hand-overs addressed to this operator (accept/reject). */}
          <ForceEndIncomingBanner
            userId={pos.userId}
            onAccepted={() => {
              void refreshShiftOrders();
              void shiftStore.refreshCashBox();
              void useTables.getState().refresh({ tenantId, branchId: pos.branch.id });
            }}
          />
        </div>
      </div>

      {/* Desktop 1.0.35 (B2) — Transfer Center: Send (Standard/Force) · Incoming · Manage. */}
      <TransferCenterModal
        open={transferCenterOpen}
        online={online}
        shiftId={shiftId}
        branchId={pos.branch.id}
        userId={pos.userId}
        access={pos.access}
        onClose={() => setTransferCenterOpen(false)}
        onChanged={() => {
          void refreshShiftOrders();
          void shiftStore.refreshCashBox();
          void useTables.getState().refresh({ tenantId, branchId: pos.branch.id });
        }}
      />

      {/* R4 (1.0.36) — Force End Shift: hand this shift's open orders to a colleague, then finalize
          to close it. Opened from the blocked End-Shift dialog; self-shift only on the desktop. */}
      <ForceEndShiftModal
        open={forceEndOpen}
        online={online}
        shiftId={shiftId}
        branchId={pos.branch.id}
        userId={pos.userId}
        currency={currency}
        requestGate={forceEndRequestGate}
        finalizeGate={forceEndFinalizeGate}
        onClose={() => setForceEndOpen(false)}
        onChanged={() => {
          void refreshShiftOrders();
          void shiftStore.refreshCashBox();
        }}
        onFinalized={(result) => {
          setForceEndOpen(false);
          // The source shift (this operator's own) is now closed server-side — re-read so the UI
          // reflects "no open shift" rather than a stale open one, and drop the local cart/order view.
          if (tenantId && userId) void shiftStore.refresh(tenantId, userId, pos.branch.id);
          newOrder();
          void useTables.getState().refresh({ tenantId, branchId: pos.branch.id });
          toast.push({
            tone: "success",
            message: `Shift force-ended — ${result.ordersMoved} order${result.ordersMoved === 1 ? "" : "s"} moved to the recipient.`,
            detail: "The shift was closed and sent for manager review.",
          });
        }}
      />

      {/* R4 (1.0.36) — supervisor Force-End browser: list the branch's open shifts and force-end
          ANOTHER cashier's stuck shift (isOwnShift = false inside). Gated on pos.close_other_shifts. */}
      <ForceEndShiftBrowser
        open={forceEndBrowserOpen}
        online={online}
        branchId={pos.branch.id}
        userId={pos.userId}
        currency={currency}
        access={pos.access}
        onClose={() => setForceEndBrowserOpen(false)}
        onChanged={() => {
          void refreshShiftOrders();
          void shiftStore.refreshCashBox();
          void useTables.getState().refresh({ tenantId, branchId: pos.branch.id });
        }}
      />

      {/* The orders are captured BEFORE the close cleared the active shift, so
          the report's route and reversal detail describes the shift it is
          reporting on rather than the empty one that replaced it. */}
      <ShiftReportDialog
        report={shiftStore.lastReport}
        currency={currency}
        shiftOrders={closedShiftOrders}
        onPrint={
          shiftStore.lastReport
            ? (detail) => void printShiftReport(shiftStore.lastReport as ShiftReport, detail)
            : undefined
        }
        onClose={() => shiftStore.clearReport()}
      />

    </>
  );
}

/**
 * The receipt preview is mounted OUTSIDE PosWorkspaceInner on purpose.
 *
 * PosWorkspaceInner early-returns a loading skeleton whenever the POS context is
 * momentarily not ready; anything rendered inside it disappears for that window.
 * A completed receipt is the one thing that must never be lost to a transient
 * loading state, so it is rendered from the store at the workspace root.
 */
function ReceiptLayer() {
  const receipt = useReceipt((s) => s.receipt);
  const visible = useReceipt((s) => s.visible);
  const hide = useReceipt((s) => s.hide);
  if (!shouldShowReceipt({ receipt, visible })) return null;
  return <ReceiptModal data={receipt as ReceiptData} onClose={hide} />;
}

