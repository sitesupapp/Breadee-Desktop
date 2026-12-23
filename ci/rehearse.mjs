// Upgrade 1.0.43 -> 1.0.44 and rollback on a throwaway Windows machine. CI ONLY, never merged.
// Uses the published 1.0.43 installer, invented data only, and no route to Breadee's servers.
import { spawn, execFileSync } from "node:child_process";
import { writeFileSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

const [, , OLD, NEW] = process.argv; // NEW = "probe": only prove that the window can be reached
const LOCAL = process.env.LOCALAPPDATA;
const APPDIR = join(LOCAL, "Breadee");
const DATA = join(LOCAL, "app.breadee.desktop");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = [];
const say = (ok, what) => { log.push(`${ok ? "ok  " : "FAIL"} ${what}`); console.log(log.at(-1)); if (!ok) process.exitCode = 1; };
const ps = (c) => execFileSync("pwsh", ["-NoProfile", "-Command", c], { encoding: "utf8" }).trim();
const exe = () => readdirSync(APPDIR).filter((f) => f.endsWith(".exe") && !/uninstall/i.test(f)).map((f) => join(APPDIR, f))[0];
const version = () => ps(`(Get-Item '${exe()}').VersionInfo.ProductVersion`);

async function install(file, label, want) {
  execFileSync(file, ["/S"], { stdio: "inherit", timeout: 240000 });
  await wait(4000);
  say(version().startsWith(want), `${label}: installed version is ${version()}`);
}

// WebView2 ignores the environment variable in an elevated process, which everything on this machine is; the policy counts.
const ARGS = "--remote-debugging-port=9222 --remote-allow-origins=*";
for (const h of ["HKLM", "HKCU"]) ps(`New-Item -Force '${h}:/Software/Policies/Microsoft/Edge/WebView2/AdditionalBrowserArguments' | Out-Null; Set-ItemProperty '${h}:/Software/Policies/Microsoft/Edge/WebView2/AdditionalBrowserArguments' -Name 'breadee-desktop.exe' -Value '${ARGS}'`);

async function open() {
  const child = spawn(exe(), [], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=9222 --remote-allow-origins=*" }, stdio: "ignore" });
  let page;
  for (let i = 0; i < (NEW === "probe" ? 45 : 120) && !page; i++) {
    await wait(1000);
    try { page = (await (await fetch("http://127.0.0.1:9222/json")).json()).find((t) => t.type === "page" && /tauri\.localhost/.test(t.url)); } catch { /* not up yet */ }
  }
  if (!page) {
    let seen = "no debugging port"; try { seen = await (await fetch("http://127.0.0.1:9222/json")).text(); } catch { /* none */ }
    console.log("exit code", child.exitCode, "| targets", seen);
    try { console.log(execFileSync("pwsh", ["-NoProfile", "-File", "ci/look.ps1"], { encoding: "utf8" })); } catch (e) { console.log(String(e)); }
    throw new Error("the app window did not appear");
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let n = 0; const waiting = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); waiting.get(d.id)?.(d); };
  const send = (method, params) => new Promise((r) => { const id = ++n; waiting.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  const run = async (fn, arg) => {
    const d = await send("Runtime.evaluate", { expression: `(${fn})(${JSON.stringify(arg ?? null)})`, awaitPromise: true, returnByValue: true });
    if (d.result?.exceptionDetails) throw new Error(JSON.stringify(d.result.exceptionDetails.exception?.description ?? d.result.exceptionDetails));
    return d.result.result.value;
  };
  await wait(8000); // let the app finish its own start
  return {
    run,
    shot: async (name) => { const d = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(join("rehearsal", name + ".png"), Buffer.from(d.result.data, "base64")); },
    close: async () => {
      ws.close();
      try { execFileSync("taskkill", ["/PID", String(child.pid)]); } catch { /* fall through */ }
      for (let i = 0; i < 20 && child.exitCode === null; i++) await wait(500);
      if (child.exitCode === null) { try { execFileSync("taskkill", ["/F", "/T", "/PID", String(child.pid)]); } catch { /* gone */ } }
      await wait(4000);
      return child.exitCode;
    },
  };
}

const seed = async () => {
  const T = "00000000-0000-4000-8000-000000000001", B = "00000000-0000-4000-8000-000000000002", U = "00000000-0000-4000-8000-000000000003";
  const scope = { tenant_id: T, branch_id: B, device_id: "dev-rehearsal", terminal_id: "T1", cashier_user_id: U };
  const op = (i, type, status, payload) => ({ operation_id: "op-" + i, operation_type: type, schema_version: 1, scope, created_at: "2026-12-23T10:0" + i + ":00.000Z", client_op_id: "00000000-0000-4000-8000-00000000010" + i, local_entity_id: "local-" + i, canonical_entity_id: null, dependency_ids: i ? ["op-" + (i - 1)] : [], depends_on_local_entities: [], payload, status, retry_count: 0, last_attempt_at: null, last_error_code: null, last_error_message: null, result_meta: null, synced_at: null });
  const rows = {
    operations: [op(0, "open_shift", "pending", { opening_float: 50 }), op(1, "dine_in_round", "pending", { items: [{ name: "بيتزا", qty: 2, unit_price: 12.5 }] }), op(2, "pay_order", "pending", { amount: 25, method: "cash" })],
    dineDrafts: [{ local_session_id: "sess-1", tenant_id: T, branch_id: B, table_id: "t-4", status: "open", cashier_user_id: U, device_id: "dev-rehearsal", updated_at: "2026-12-23T10:05:00.000Z", items: [{ name: "Cola", qty: 1 }] }],
    pendingShifts: [{ local_shift_id: "local-0", client_op_id: "c-0", tenant_id: T, branch_id: B, status: "pending", cashier_user_id: U, opened_at: "2026-12-23T10:00:00.000Z" }],
    posOfflineTxns: [{ local_txn_id: "txn-1", client_op_id: "c-9", tenant_id: T, branch_id: B, status: "pending", created_at: "2026-12-23T10:06:00.000Z", cashier_user_id: U, total: 9.75 }],
    snapshots: [{ key: "menu:" + B, tenant_id: T, branch_id: B, data: { items: 3 }, saved_at: "2026-12-23T09:00:00.000Z" }],
    printRoutes: [{ key: B + ":kitchen", branch_id: B, purpose: "kitchen", order_source: "dine_in", cached_at: Date.now(), printer: "Kitchen 80" }],
    receipts: [{ ref: "R-1", tenant_id: T, branch_id: B, created_at: "2026-12-23T10:06:00.000Z", total: 9.75 }],
  };
  const db = await new Promise((r, j) => { const q = indexedDB.open("breadee-desktop"); q.onsuccess = () => r(q.result); q.onerror = () => j(q.error); });
  await new Promise((r, j) => {
    const tx = db.transaction(Object.keys(rows), "readwrite");
    for (const [s, list] of Object.entries(rows)) for (const x of list) tx.objectStore(s).put(x);
    tx.oncomplete = r; tx.onerror = () => j(tx.error); tx.onabort = () => j(tx.error);
  });
  db.close();
  localStorage.setItem("breadee-desktop-printers", JSON.stringify({ printers: [{ id: "p1", name: "XP-80", connection: "system", paper: "80mm", role: "cashier", is_default: true }, { id: "p2", name: "Kitchen 58", connection: "network", address: "10.0.0.9:9100", paper: "58mm", role: "kitchen", is_default: false }], categoryRouting: { drinks: "bar" }, itemOverrides: { m1: "p2" } }));
  localStorage.setItem("breadee.operationalBranch.v1", JSON.stringify({ rehearsal: B }));
  localStorage.setItem("breadee.desktop.posGrid.rehearsal", "5");
  await window.__TAURI_INTERNALS__.invoke("seal_secret", { name: "offline-vault", value: JSON.stringify({ v: 1, users: { [U]: { userId: U, email: "rehearsal@example.invalid", tenantId: T, tenantName: "Rehearsal", context: {}, verifier: null, parkedSession: null, parkedEntitlement: "x", parkedEntitlementReceivedAtMs: 1, failedAttempts: 0, lockedUntilMs: 0, updatedAt: 1 } } }) });
  return true;
};

const read = async () => {
  const db = await new Promise((r, j) => { const q = indexedDB.open("breadee-desktop"); q.onsuccess = () => r(q.result); q.onerror = () => j(q.error); });
  const stores = {};
  for (const s of [...db.objectStoreNames]) stores[s] = await new Promise((r, j) => { const q = db.transaction(s).objectStore(s).getAll(); q.onsuccess = () => r(q.result); q.onerror = () => j(q.error); });
  const v = db.version; db.close();
  const inv = window.__TAURI_INTERNALS__.invoke;
  return { v, stores, local: { ...localStorage }, vault: await inv("unseal_secret", { name: "offline-vault" }), key: await inv("device_public_key"), app: await inv("plugin:app|version"), text: document.body.innerText.slice(0, 400), printers: (await inv("list_printers")).length };
};

// Written by the app itself on every start; everything else has to be identical.
const VOLATILE = /timings|window|last-crash|whats|time-guard/i;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function compare(label, was, now) {
  say(/sign in/i.test(now.text), `${label}: ${now.app} really runs, its sign-in screen is up`);
  say(was.v === now.v, `${label}: local database version ${now.v}, unchanged`);
  for (const s of Object.keys(was.stores)) {
    if (s === "audit" || s === "syncHistory") { say(now.stores[s].length >= was.stores[s].length, `${label}: ${s} kept`); continue; }
    if (was.stores[s].length || now.stores[s]?.length) say(same(was.stores[s], now.stores[s]), `${label}: ${s} identical (${was.stores[s].length} rows)`);
  }
  const keys = Object.keys(was.local).filter((k) => !VOLATILE.test(k));
  const lost = keys.filter((k) => was.local[k] !== now.local[k]);
  say(lost.length === 0, `${label}: ${keys.length} saved settings identical${lost.length ? " EXCEPT " + lost.join(", ") : ""} (printers, unit, grid, device identity)`);
  say(!!was.vault && was.vault === now.vault, `${label}: sealed sign-in vault still opens and is identical`);
  say(same(was.key, now.key), `${label}: device key unchanged`);
}
const files = () => existsSync(join(DATA, "secure")) ? readdirSync(join(DATA, "secure")).map((f) => f + ":" + statSync(join(DATA, "secure", f)).size).join(" ") : "none";
const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");

console.log("1.0.43 installer", sha(OLD), ps(`(Get-AuthenticodeSignature '${OLD}').Status`));

await install(OLD, "start", "1.0.43");
if (NEW === "probe") { const p = await open(); console.log("PROBE", await p.run(() => location.href + " " + document.body.innerText.slice(0, 120))); await p.close(); process.exit(0); }
console.log("1.0.44 installer", sha(NEW), ps(`(Get-AuthenticodeSignature '${NEW}').Status`));
let a = await open(); await a.run(seed); await a.shot("1-old"); await a.close();
a = await open(); const base = await a.run(read); await a.close();
say(base.app === "1.0.43" && base.stores.operations.length === 3 && /sign in/i.test(base.text), `1.0.43 runs with ${base.stores.operations.length} unsynchronized operations saved (${files()})`);

await install(NEW, "upgrade", "1.0.44");
a = await open(); const up = await a.run(read); await a.shot("2-new");
say(up.app === "1.0.44" && /sign in/i.test(up.text), `1.0.44 starts and shows its screen: ${JSON.stringify(up.text.slice(0, 90))}`);
compare("upgrade", base, up);
// What only 1.0.44 writes, so the rollback meets it.
await a.run(() => { localStorage.setItem("breadee.pos.check_bill.v1:rehearsal", JSON.stringify({ t1: { orders: ["A1"], at: 1 } })); localStorage.setItem("breadee.pos.round_slip.v1", JSON.stringify({ r1: 1 })); return true; });
await a.close();
a = await open(); const up2 = await a.run(read); await a.close();

await install(OLD, "rollback", "1.0.43");
a = await open(); const back = await a.run(read); await a.shot("3-rollback");
say(back.app === "1.0.43" && /sign in/i.test(back.text), "1.0.43 starts again after the rollback");
compare("rollback", up2, back);
say(same(base.stores.operations, back.stores.operations), "rollback: the unsynchronized operations are the ones from the start");
await a.close();

await install(NEW, "upgrade again", "1.0.44");
a = await open(); compare("upgrade again", back, await a.run(read)); await a.close();

// The windowed installer may remove the installed version first, so prove that route as well.
const un = readdirSync(APPDIR).find((f) => /uninstall/i.test(f));
execFileSync(join(APPDIR, un), ["/S"], { stdio: "inherit" }); await wait(8000);
say(!existsSync(APPDIR) || !readdirSync(APPDIR).some((f) => f.endsWith(".exe")), "1.0.44 removed (data left in place)");
await install(OLD, "rollback by removing first", "1.0.43");
a = await open(); compare("rollback by removing first", back, await a.run(read)); await a.close();

writeFileSync("rehearsal/result.txt", log.join("\n") + "\n");
console.log(process.exitCode ? "REHEARSAL FAILED" : `REHEARSAL PASS ${log.length} checks`);
process.exit(process.exitCode ?? 0);
