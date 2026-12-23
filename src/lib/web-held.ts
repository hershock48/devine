import "server-only";
import { createHash } from "node:crypto";
import { deliveryLabel } from "@/lib/delivery-miles";
import { sendOrder, type PaidOnline, type PricedOrder } from "@/lib/intake";
import { taxLineName } from "@/lib/workroom/derive";
import { getStore, type HeldWebOrder, type OrderPayment, type WorkroomOrder } from "@/lib/workroom/store";

/*
  A WEBSITE CARD ORDER, FROM KEPT ASIDE TO ON THE BOARD (2026-12-23).

  The order is written down before Square is asked for money (store.ts,
  HeldWebOrder) and goes onto the board when a payment for it is proven.
  Three things can prove it, and all three end in confirmHeld below:

    1. Square's answer to the charge (api/order/route.ts).
    2. Square's notice that the payment completed (api/square/webhook).
       This is the one that saves an order whose answer was lost: the
       customer has gone, and the notice still comes.
    3. Asking Square, when the customer presses the button again
       (api/order/route.ts, with paymentOnOrder in square/payments.ts).

  They can arrive in any order and at the same moment, so confirmHeld is
  safe to run twice: the board row is written once, and the two emails
  have one sender.

  NOTHING HERE PUTS AN ORDER ON THE BOARD WITHOUT A PAYMENT ID FROM SQUARE.
  That is the whole guard against a ghost order: a kept order nobody paid
  for is in a table the board does not read, and it stays there.
*/

/** The kept order's key: a hash of the payment key, so a second try of
    the same attempt finds the first try's order. */
export const heldKey = (paymentKey: string): string => createHash("sha256").update(paymentKey).digest("hex");

/** The lines without the delivery line (the last one, when there is one).
    Field by field: a row read back from the database has its fields in
    the database's order, not the order they were written in. */
const itemsOf = (h: HeldWebOrder): string =>
  JSON.stringify((h.deliveryCents > 0 ? h.chargeLines.slice(0, -1) : h.chargeLines).map((l) => [l.name, l.qty, l.each]));

/** The same purchase, to the cent? A second try that is, is sent to Square
    exactly as the first one was. The delivery line may read differently
    and still be the same purchase: one address is "Delivery (49068)" when
    the map lookup is out and "Delivery (49068, 1.2 miles)" when it is
    back, for the same money. */
export const sameCharge = (a: HeldWebOrder, b: HeldWebOrder): boolean =>
  a.totalCents === b.totalCents && a.feeCents === b.feeCents && a.deliveryCents === b.deliveryCents && itemsOf(a) === itemsOf(b);

/** A priced website order as a board row. */
export function toWorkroomOrder(o: PricedOrder, id: string, status: WorkroomOrder["status"], payment: OrderPayment | null): WorkroomOrder {
  return {
    id,
    number: o.number,
    source: "web",
    status,
    name: o.name,
    phone: o.phone,
    email: o.email,
    fulfillment: o.fulfillment,
    recipient: o.recipient,
    recipientPhone: o.recipientPhone,
    street: o.street,
    town: o.town,
    zip: o.zip,
    date: o.date,
    occasion: o.occasion,
    cardMessage: o.cardMessage,
    notes: o.notes,
    // The tax rides as a line, the board's convention (derive.ts), and the
    // ticket's subtotal is the whole ticket: items plus tax (plus the
    // delivery line, appended for a paid order below).
    lines: [
      ...o.lines.map((l) => ({ slug: l.slug, name: l.name, qty: l.qty, each: l.each })),
      ...(o.tax > 0 ? [{ slug: null, name: taxLineName, qty: 1, each: o.tax }] : []),
    ],
    subtotal: Math.round((o.subtotal + o.tax) * 100) / 100,
    createdAt: Date.now(),
    payment,
    // The card's billing address, kept with the order as the sender's
    // address (Katy, 2026-12-21: needed when a card is disputed). Until
    // then it reached the shop only in the order email.
    ...(o.billing && o.billing.street && o.billing.zip
      ? { billTo: { street: o.billing.street, town: o.billing.town, ...(o.billing.state ? { state: o.billing.state } : {}), zip: o.billing.zip } }
      : {}),
  };
}

/** What Square said about the money. */
export type PaidProof = { paymentId: string; totalCents: number; receiptUrl: string };

export type Confirmed = {
  number: string;
  paid: { totalCents: number; feeCents: number; receiptUrl: string };
  /** sent: this call sent the emails. failed: it tried and the shop's
      ticket did not go. pending: someone else has them in hand and has
      not said how it went. other: they were sent before, or are not to
      be sent any more. */
  mail: "sent" | "failed" | "pending" | "other";
};

/** Emails for an order confirmed longer ago than this are not sent: Square
    writes again about an old payment (a refund is a notice too), and a
    "PAID order" ticket days late would read as a new order. */
const MAIL_WINDOW_MS = 86_400_000;

/** Whoever took the emails and has not reported in this long has stopped
    (the request was cut off mid-send), and the next proof takes them over.
    Longer than any request lives. */
const MAIL_STALE_MS = 600_000;

/** How long Square's notice waits for a sender to report before it gives
    up and asks Square to come again: three looks, a second and a half
    apart. The usual sender is the checkout, a moment ahead of the notice,
    and it is done within that. */
const MAIL_WAITS = 3;
const MAIL_WAIT_MS = 1500;

/**
 * WHO SENDS THE TWO EMAILS. "mine": this caller, and nobody else. "done":
 * nobody now (sent already, or the order went onto the board over a day
 * ago). "pending": someone else took them and has not reported. A caller
 * that can wait (the webhook) looks again a few times first, so that a
 * sender who fails is followed by one who sends.
 */
async function takeEmails(id: string, at: number, first: boolean, wait: boolean): Promise<"mine" | "done" | "pending"> {
  const store = getStore();
  for (let turn = 0; ; turn++) {
    if (await store.claimHeldWebMail(id, at, at - MAIL_WINDOW_MS, at - MAIL_STALE_MS)) return "mine";
    const now = await store.getHeldWebOrder(id);
    // The kept copy is gone, so nobody else can have them: the one who
    // wrote the board row sends.
    if (now === null) return first ? "mine" : "done";
    if (now.mail?.sent) return "done";
    if (!now.mail) {
      // Past the day in which emails are sent: nobody sends them now.
      if (!now.confirmed || now.confirmed.at < at - MAIL_WINDOW_MS) return "done";
      // Freed in the moment since the claim was refused (its sender
      // failed): ask again. Out of looks, they are still unsent, so this
      // is never "done".
      if (turn >= MAIL_WAITS) return "pending";
      continue;
    }
    if (!wait || turn >= MAIL_WAITS) return "pending";
    await new Promise((r) => setTimeout(r, MAIL_WAIT_MS));
  }
}

/**
 * Puts a kept order on the board as paid and sends its two emails. Run by
 * whoever has the proof; safe to run again for the same order.
 *
 * Throws only when the board row could not be written. The kept order is
 * then still kept, and the next proof to arrive tries again.
 */
export async function confirmHeld(held: HeldWebOrder, proof: PaidProof, opts: { wait?: boolean } = {}): Promise<Confirmed> {
  const store = getStore();
  const at = Date.now();
  const payment: OrderPayment = {
    at,
    method: "card",
    squarePaymentId: proof.paymentId,
    totalCents: proof.totalCents,
    feeCents: held.feeCents,
  };
  // The board ticket carries the delivery line too, and its subtotal is
  // the whole order value (flowers + delivery), so the ticket's rows and
  // its Subtotal agree with what the card was charged.
  const wr = toWorkroomOrder(held.priced, held.id, "confirmed", payment);
  if (held.deliveryCents > 0) {
    const fee = held.deliveryCents / 100;
    wr.lines = [...wr.lines, { slug: null, name: deliveryLabel(held.priced.zip, held.priced.delivery), qty: 1, each: fee }];
    wr.subtotal = Math.round((wr.subtotal + fee) * 100) / 100;
  }
  const first = await store.createOrderOnce(wr);

  // THE EMAILS HAVE ONE SENDER. Whoever takes the job sends both, awaited.
  // A "no" must mean someone else has them. Where it cannot mean that (the
  // kept copy could not be marked or asked, or is gone), the one who wrote
  // the board row sends: a second ticket is the smaller mistake, and an
  // order on the board with no ticket is the larger one.
  let job: "mine" | "done" | "pending";
  try {
    await store.confirmHeldWebOrder(held.id, { at, paymentId: proof.paymentId, receiptUrl: proof.receiptUrl, totalCents: proof.totalCents });
    job = await takeEmails(held.id, at, first, opts.wait === true);
  } catch (err) {
    console.error(`[devine] paid order ${held.priced.number} is on the board; its kept copy could not be marked, so the emails could not be taken:`, err);
    job = first ? "mine" : "pending";
  }
  let mail: Confirmed["mail"] = job === "pending" ? "pending" : "other";
  if (job === "mine") {
    const paid: PaidOnline = { totalCents: proof.totalCents, feeCents: held.feeCents, deliveryCents: held.deliveryCents };
    let sent = false;
    try {
      // "unconfigured" counts as done: no later try would send either.
      sent = (await sendOrder(held.priced, paid)) !== "send-failed";
    } catch (err) {
      console.error(`[devine] paid order ${held.priced.number}: emails did not send`, err);
    }
    await store
      .settleHeldWebMail(held.id, sent, at)
      .catch((err: unknown) => console.error(`[devine] paid order ${held.priced.number}: email outcome not recorded:`, err));
    mail = sent ? "sent" : "failed";
  }

  return {
    number: held.priced.number,
    paid: { totalCents: proof.totalCents, feeCents: held.feeCents, receiptUrl: proof.receiptUrl },
    mail,
  };
}

/**
 * Square's notice says a payment completed. If it is for a website order
 * we are keeping aside, that order goes onto the board now. Returns null
 * when the payment is not for a kept order (everything else Square rings).
 */
export async function confirmFromNotice(
  referenceId: string,
  payment: { id: string; orderId: string; totalCents: number; receiptUrl: string },
): Promise<Confirmed | null> {
  if (!referenceId.startsWith("wr_")) return null;
  const held = await getStore().getHeldWebOrder(referenceId);
  if (!held) return null;
  // The notice must be about the Square order this row's payment was sent
  // against. A row no payment was sent for cannot have been paid.
  if (!held.squareOrderId || held.squareOrderId !== payment.orderId) {
    // Ordinary once the order is on the board: a later charge taken at the
    // board for it carries the same reference and a Square order of its
    // own, and is the webhook's usual business.
    if (!held.confirmed) console.error(`[devine] Square payment ${payment.id} names kept order ${held.priced.number} but not its Square order; left alone.`);
    return null;
  }
  if (payment.totalCents !== held.totalCents) {
    console.error(`[devine] paid order ${held.priced.number}: Square took ${payment.totalCents} cents, the order came to ${held.totalCents}. Recorded as Square has it.`);
  }
  return confirmHeld(held, { paymentId: payment.id, totalCents: payment.totalCents, receiptUrl: payment.receiptUrl }, { wait: true });
}
