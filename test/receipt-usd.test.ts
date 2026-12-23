import test from "node:test";
import assert from "node:assert/strict";
import { receiptUsdTotal } from "@/lib/receipt";
import { normalizeTemplate, visibleBlocks, toggleBlock } from "@/lib/pos/receiptTemplate";

test("Customer receipt USD is opt-in, snapshot-only, and hidden on USD invoices", () => {
  const legacy = normalizeTemplate("customer", { blocks: [{ key: "total", show: true }] });
  const enabled = visibleBlocks(toggleBlock(legacy, "total_usd"));
  const invoice = Object.freeze({ currency: "LBP", total: 1800000, exchangeRate: 90000 });
  assert.equal(receiptUsdTotal(invoice, enabled), 20);
  assert.equal(receiptUsdTotal(invoice, visibleBlocks(legacy)), null);
  assert.equal(receiptUsdTotal(invoice, null), null);
  assert.equal(receiptUsdTotal({ ...invoice, currency: "USD" }, enabled), null);
  assert.equal(receiptUsdTotal({ ...invoice, total: 100000 }, enabled), 1.11);
  for (const exchangeRate of [0, null, -1, Infinity, NaN, undefined]) {
    assert.equal(receiptUsdTotal({ ...invoice, exchangeRate }, enabled), null);
  }
  assert.equal(normalizeTemplate("kitchen", null).blocks.some(b => b.key === "total_usd"), false);
});
