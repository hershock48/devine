import "server-only";
import { after } from "next/server";
import { accountEmailFor, ownEmail } from "@/lib/workroom/account-email";
import { sendPaymentReceipt } from "@/lib/workroom/receipt-mail";
import { getStore, type DeliveredWhy, type OrderPayment, type WorkroomOrder } from "@/lib/workroom/store";

/**
 * THE PAYMENT RECEIPT, decided and sent (Katy, 2026-12-01). Called by
 * whatever wrote a payment onto orders: the pay route (the board, the
 * Accounts tab's check) and the Square webhook (a ring at the register).
 * Only the writer calls it, and each payment is written once. Each order's
 * receipt for a payment is also claimed in one statement before anything
 * is sent (store claimPaymentReceipt), so two callers at once, or a retried
 * request, send it once.
 *
 * WHICH PAYMENTS: money in, on an order that is on account or carries an
 * email (Katy's second note the same day: "Can there be something on each
 * order that allows us to send them an email of their receipt? We are
 * getting a lot of requests for this. I think it would be great if when
 * there is a payment made it automatically sends a receipt."). Not credit
 * moved from another order (no new money came in), not a $0 settling
 * record, not an order canceled or removed. A website order's own card
 * payment is recorded at checkout, which sends its own email, so this
 * never sends a second one for it.
 *
 * TO WHOM: the order's own email, else the account's email on file (the
 * delivered note's rule). Orders paid by one payment that go to one
 * address share one email.
 */

/** One payment's identity on an order: its Square payment, or for a
    by-hand mark (no Square id) the instant it was recorded. */
export const paymentKey = (p: { at: number; squarePaymentId?: string }): string => p.squarePaymentId || `at:${p.at}`;

export type ReceiptOutcome = { to: string; via: "order" | "account"; tried?: string; why?: DeliveredWhy; numbers: string[]; cents: number; pending?: true };

export async function sendReceiptsFor(ids: string[], key: string, opts: { again?: boolean } = {}): Promise<ReceiptOutcome[]> {
  const store = getStore();
  const found: { o: WorkroomOrder; p: OrderPayment }[] = [];
  for (const id of [...new Set(ids)]) {
    const o = await store.getOrder(id);
    if (!o || o.voided || o.status === "canceled") continue;
    // Any order with an email of its own, and every account order (it has
    // the account's email on file to fall back on, and says so when it does
    // not). A walk-in with no email is passed over without a word.
    if (!o.account && !ownEmail(o)) continue;
    const p = [o.payment, ...(o.topUps ?? [])].find((q): q is OrderPayment => !!q && paymentKey(q) === key);
    if (!p || p.via === "credit" || p.totalCents - p.feeCents <= 0) continue;
    // Claimed before anything is sent: of two callers at once, one goes on.
    // Sent again by hand: allowed for a payment already receipted, but not
    // while one is going out or within ten seconds of one that went (a
    // double tap, or two screens).
    // What the customer paid, a website order's convenience fee included,
    // as the receipt says it (the card statement shows the same).
    const pending = { at: Date.now(), for: key, cents: p.totalCents, to: "", pending: true as const };
    const claimed = opts.again ? await store.claimPaymentResend(o.id, pending, Date.now() - 10_000) : await store.claimPaymentReceipt(o.id, pending);
    if (!claimed) continue;
    found.push({ o, p });
  }
  if (!found.length) return [];

  type Group = { to: string; via: "order" | "account"; why?: DeliveredWhy; items: { o: WorkroomOrder; p: OrderPayment }[] };
  const groups = new Map<string, Group>();
  // One lookup per account, not per order: a check across twenty orders
  // of one business reads the contacts once.
  const lookups = new Map<string, Promise<string>>();
  const lookup = (o: WorkroomOrder) => {
    const k = (o.business ?? "").trim().toLowerCase() || `phone:${o.phone.replace(/[^0-9]/g, "").slice(-10)}`;
    if (!lookups.has(k)) lookups.set(k, accountEmailFor(o));
    return lookups.get(k)!;
  };
  for (const x of found) {
    let to = ownEmail(x.o);
    let via: "order" | "account" = "order";
    let why: DeliveredWhy | undefined;
    if (!to) {
      via = "account";
      try {
        to = await lookup(x.o);
      } catch (err) {
        console.error(`[devine] payment receipt for ${x.o.number}: the account's email could not be read`, err);
        why = "lookup";
      }
    }
    if (!to && !why) why = "none";
    const k = to ? `to:${to.toLowerCase()}` : `why:${why}:${via}`;
    const g = groups.get(k) ?? { to, via, why, items: [] };
    g.items.push(x);
    groups.set(k, g);
  }

  const out: ReceiptOutcome[] = [];
  for (const g of groups.values()) {
    const sent = g.to ? await sendPaymentReceipt({ to: g.to, items: g.items }) : null;
    const went = sent === "sent";
    const why: DeliveredWhy | undefined = went ? undefined : g.to ? (sent === "unconfigured" ? "mail-off" : "refused") : g.why;
    const at = Date.now();
    for (const x of g.items) {
      await store.settlePaymentReceipt(x.o.id, {
          at,
          for: key,
          cents: x.p.totalCents,
          to: went ? g.to : "",
          via: g.via,
          ...(g.to && !went ? { tried: g.to } : {}),
          ...(why ? { why } : {}),
        })
        .catch((err: unknown) => console.error(`[devine] payment receipt for ${x.o.number}: the record was not written`, err));
    }
    out.push({
      to: went ? g.to : "",
      via: g.via,
      ...(g.to && !went ? { tried: g.to } : {}),
      ...(why ? { why } : {}),
      numbers: g.items.map((x) => x.o.number),
      cents: g.items.reduce((t, x) => t + x.p.totalCents, 0),
    });
  }
  return out;
}

/** The same, for a caller whose own answer must not depend on it: a
    payment already recorded is never reported as failed because its
    receipt could not be worked out, and the answer to a payment never waits
    long on a mailbox. Money has moved by now; a counter left waiting on a
    slow send might tap again. So after eight seconds the answer goes back
    saying the receipt is being sent, and the send finishes after it. */
export async function receiptsAfterPayment(ids: string[], key: string, waitMs = 8_000): Promise<ReceiptOutcome[]> {
  const work = sendReceiptsFor(ids, key).catch((err): ReceiptOutcome[] => {
    console.error(`[devine] payment receipts for ${ids.join(", ")} not worked out:`, err);
    return [];
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((r) => {
    timer = setTimeout(() => r(null), waitMs);
  });
  const first = await Promise.race([work, late]);
  clearTimeout(timer);
  if (first) return first;
  try {
    after(() => work);
  } catch {
    // Outside a request (a script): the promise runs on by itself.
  }
  return [{ to: "", via: "order", pending: true, numbers: [], cents: 0 }];
}
