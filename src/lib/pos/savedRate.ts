// 1.0.44 (FEATURE-03) - the exchange rate SAVED WITH an order, for the optional "Total in USD" receipt line.
//
// Display only. A receipt that cannot learn its order's own rate leaves the line out: today's rate is never
// used in its place, and a sale never waits long, or fails, because of it.

import { hasValidRate } from "@/lib/currency";

/** The one rate every order of a bill was saved with, or null when they differ or any is unknown. */
export function singleSavedRate(orders: readonly { exchange_rate?: number | null }[]): number | null {
  const first = orders[0]?.exchange_rate;
  if (!hasValidRate(first)) return null;
  return orders.every((o) => o.exchange_rate === first) ? first : null;
}

/** An order's saved rate, read back from the server. Null on any problem or after `timeoutMs`. Never throws. */
export async function readSavedRate(
  orderId: string,
  options: { read?: (id: string) => Promise<{ exchange_rate?: number | null } | null>; timeoutMs?: number } = {},
): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = options.read ?? (await import("@/lib/pos/deliverySettlement")).readSettledOrder;
    const order = await Promise.race([
      read(orderId),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), options.timeoutMs ?? 2500);
      }),
    ]);
    const rate = order?.exchange_rate;
    return hasValidRate(rate) ? rate : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
