import { saleInstantMs } from "./derive";
import { AUTO_TIE_MS, AUTO_TIE_UNSEEN_MS, nearestMark, nearestSale, planTie, saleOnOrder, selfTieOk, type TiePlan } from "./register-tie";
import { getStore, type OrderPayment, type SquareSale, type WorkroomOrder } from "./store";

/**
 * THE SAME MONEY, TIED BY ITSELF: the doing half of register-tie.ts
 * AUTO_TIE_MS. Two callers, one for each order things can happen in:
 *
 *   the pay route    "Paid another way" is tapped and the register sale is
 *                    already here: the sale is tied as the payment and no
 *                    mark is written (saleForMark, then tieBySelf "pay").
 *   the webhook      the mark was made first and the sale arrives after
 *                    it: the mark is swapped for the sale (orderForSale,
 *                    then tieBySelf "mark").
 *
 * The writes are the rings route's own, in its order: the claim on the
 * sale first, so two screens cannot tie one sale to two orders, then the
 * order, compare-and-swap. Whatever goes wrong, the answer is "not tied"
 * and the caller carries on as it did before this existed, so the worst
 * case is the old one (a mark beside a walk-in, with the swap link under
 * it), never a lost payment.
 */
type Store = ReturnType<typeof getStore>;
type Tied = Extract<TiePlan, { ok: true }>;

/** How far back the store is asked for sales: the hour, with room for a
    notice that was stored late. nearestSale holds the real line. */
const LOOK_DAYS = 1;
const LOOK_MAX = 50;

/** The register sale a by-hand mark of `cents`, made now, would double. */
export async function saleForMark(store: Store, order: WorkroomOrder, cents: number): Promise<SquareSale | null> {
  if (!Number.isInteger(cents) || cents <= 0 || !selfTieOk(order)) return null;
  // A TIE THAT STARTED AND DID NOT FINISH comes first: a sale this order
  // has claimed and does not carry (the order's write failed after the
  // claim, and it could not be read back to let the sale go). It is no
  // longer "unlinked", so the look below would pass it by and the retry
  // would write a mark beside it, or tie a second same-priced sale and
  // leave this one on no sheet. The same tap again finishes it (the rings
  // route's rule for its own list).
  const apart = new Set(order.apart ?? []);
  const started = (await store.listHandTiedSquareSales(order.id)).find((s) => s.totalCents === cents && !saleOnOrder(order, s.id) && !apart.has(s.id));
  if (started) return started;
  const sales = await store.listUnlinkedSquareSales(LOOK_DAYS, LOOK_MAX, cents);
  return nearestSale(order, sales, cents, Date.now());
}

/** The order whose bare mark a register sale that just came in doubles. */
export async function orderForSale(store: Store, sale: SquareSale): Promise<WorkroomOrder | null> {
  if (sale.workroomOrderId || !Number.isInteger(sale.totalCents) || sale.totalCents <= 0) return null;
  const at = saleInstantMs(sale.paidAt, sale.createdAt);
  // Only a sale rung lately. Square writes again about old payments (a
  // refund in its dashboard days later), and a day already closed must
  // not change by itself: that is the swap link's business, by hand.
  if (Math.abs(Date.now() - at) > 2 * AUTO_TIE_MS) return null;
  return nearestMark(await store.listBareMarkOrders(sale.totalCents, at - AUTO_TIE_UNSEEN_MS), sale);
}

/** What became of it. "no": nothing was written, carry on as before.
    "unsure": the order could not be read back, so nobody knows whether it
    carries the sale; the caller must not write a second record. */
export type SelfTie = { state: "tied"; payment: OrderPayment; kind: Tied["kind"] | "known" } | { state: "no" } | { state: "unsure" };

/** Tie this sale to this order by itself. */
export async function tieBySelf(store: Store, order: WorkroomOrder, sale: SquareSale, as: "pay" | "mark"): Promise<SelfTie> {
  if (!planTie(order, sale, as, true).ok) return { state: "no" };
  // THE CLAIM. Lost to another screen (or another order): not ours.
  if (!(await store.linkSquareSale(sale.id, order.id).catch(() => false))) return { state: "no" };
  try {
    const plan = await store.tieRegisterPayment(order.id, sale, as, true);
    if (plan.ok) return { state: "tied", payment: plan.payment, kind: plan.kind };
  } catch (err) {
    console.error(`[devine] register sale ${sale.id} not tied by itself to ${order.number}:`, err);
  }
  // Refused at the write, or unknown. Read the order as it stands: if it
  // carries the sale, the tie is made (the write landed, or another tap
  // made it). The sale is let go only when the order is seen NOT to carry
  // it (the rings route's rule): a sale held by an order that does not
  // carry it is on no sheet at all.
  const fresh = await store.getOrder(order.id).catch(() => null);
  if (!fresh) return { state: "unsure" };
  const on = [fresh.payment, ...(fresh.topUps ?? [])].find((p) => !!p && p.squarePaymentId === sale.id);
  if (on) return { state: "tied", payment: on, kind: "known" };
  await store.unlinkSquareSale(sale.id, order.id).catch(() => false);
  return { state: "no" };
}
