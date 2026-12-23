import { NextResponse } from "next/server";
import { priceOrder, sendOrder, type PaidOnline, type PricedOrder } from "@/lib/intake";
import { site } from "@/lib/site";
import { byMileOn, deliveryLabel, milesWords } from "@/lib/delivery-miles";
import { cardsEnabled } from "@/lib/square/cards";
import type { ResolvedSquare } from "@/lib/square/oauth";
import { chargeBoardOrder, isIdempotencyReuse, isPaymentUnsure, paymentOnOrder, webFeeCents, type OrderPaymentState } from "@/lib/square/payments";
import { getStore, newId, type HeldWebOrder, type SquareSale } from "@/lib/workroom/store";
import { taxLineName } from "@/lib/workroom/derive";
import { confirmHeld, heldKey, sameCharge, toWorkroomOrder, type Confirmed, type PaidProof } from "@/lib/web-held";

/**
 * POST /api/order. The only route on the site with a side effect.
 *
 * TWO SHAPES OF ORDER since 2026-09-01, and they anchor on different
 * events:
 *
 * UNPAID (the default, and the only shape until CHECKOUT_CARDS is "on"):
 * the ticket email is the order. The response vocabulary is small so
 * CartView can be honest about each case:
 *
 *   200 { ok: true,  number }        the shop's inbox has the ticket
 *   400 { ok: false, error }         the order itself is wrong; fix and resubmit
 *   503 { ok: false, reason: "unconfigured" }   mail was never set up here
 *   502 { ok: false, reason: "send-failed" }    mail is set up and did not work
 *
 * 503/502 mean "did not reach the shop", the cart says exactly that, and
 * never thanks a visitor for an order nobody received.
 *
 * PAID BY CARD (payload carries card.sourceId): the CHARGE is the order.
 * Sequence: price, gate delivery (a zip must be on the owner's fee sheet
 * and the flowers must clear her minimum; anything else falls back to the
 * pay-on-call flow, see paidFlow), KEEP THE ORDER ASIDE, charge through
 * the shop's Square account with the board id as reference, then put the
 * order on the board already paid, then email. A paid pickup is born
 * "confirmed": the total is settled and the date is chosen; there is
 * nothing left for a confirm call to collect.
 *
 * KEPT ASIDE FIRST (2026-12-23). Until then nothing was written before the
 * charge, so when Square took the money and its answer was lost on the way
 * back, the customer had paid and the shop had nothing. Now the priced
 * order is written, before Square is asked, to a table the board does not
 * read (store.ts, HeldWebOrder), and it goes onto the board when a payment
 * for it is proven (lib/web-held.ts). Each ending:
 *
 *   paid          on the board, both emails, 200 with the order number
 *   declined      the kept order is closed and never reaches the board, 402
 *   no answer     Square is asked once, there and then. Paid: as above.
 *                 Otherwise 502 "may or may not have been charged", and
 *                 the order stays kept: Square's notice of the payment
 *                 (api/square/webhook) puts it on the board and sends the
 *                 emails, with nobody waiting on this request.
 *   a second try  finds the first try's kept order by the payment key.
 *                 Already on the board: 200 with that order's number.
 *                 Not yet: Square is asked about the first payment before
 *                 anything is charged, and the card is charged only under
 *                 the same key, so never twice. One request of an attempt
 *                 works at a time; a press that arrives while the first is
 *                 still with Square waits for it. Until two minutes after
 *                 an unanswered payment was sent, no try of the attempt
 *                 is told "not charged", whatever became of its own card.
 *
 * After a payment is proven the emails are best-effort with loud logging:
 * the customer's money moved, so the response must be ok and the board
 * row (plus the Square sale itself) is the record even if SMTP hiccups.
 *
 * Runs on Node, not edge: nodemailer speaks raw SMTP sockets.
 */
export const runtime = "nodejs";

export async function POST(req: Request) {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "That did not look like an order." }, { status: 400 });
  }

  const priced = await priceOrder(raw);
  if ("error" in priced) {
    return NextResponse.json({ ok: false, error: priced.error }, { status: 400 });
  }

  const card = (raw as { card?: { sourceId?: unknown; attempt?: unknown } }).card;
  const sourceId = typeof card?.sourceId === "string" ? card.sourceId : "";
  // The browser's own id for this checkout attempt (see paidFlow). Shape
  // checked, never trusted for anything but the idempotency key.
  const attempt = typeof card?.attempt === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(card.attempt) ? card.attempt : "";

  /*
    THE DELIVERY FIGURE THE CUSTOMER SAW IS THE ONE THE ORDER CARRIES
    (2026-12, with delivery by the mile). priceOrder worked the price out;
    the cart sent the figure it was showing. If the two differ (the
    address changed after the cart priced it, or the map lookup answered
    differently this time) nothing is sent and nothing is charged, and the
    answer carries the right price so the cart can show it and ask again.
    Checked here, before either road, so an order paid on the call is held
    to the same rule as one paid by card.
  */
  const d = priced.order.delivery;
  const shown = priced.order.shownDeliveryCents;
  if (priced.order.fulfillment === "delivery" && d && shown !== undefined && shown !== Math.round(d.fee * 100)) {
    return NextResponse.json(
      {
        ok: false,
        error: `Delivery to this address is $${d.fee.toFixed(2)}${d.by === "mile" ? ` (${milesWords(d.miles)} from our shop)` : ""}, so ${sourceId ? "nothing was charged" : "the order was not sent"}. The total is updated; check it, then ${sourceId ? "pay" : "send it"} again.`,
        delivery: { by: d.by, feeCents: Math.round(d.fee * 100), ...(d.by === "mile" ? { miles: d.miles } : {}) },
      },
      { status: 400 },
    );
  }

  if (sourceId) return paidFlow(priced.order, sourceId, attempt);
  // ONLINE ORDERS ARE PAID ONLINE (Kevin, 2026-10-13): while cards are
  // on, by the same test the cart's config uses, an unpaid order is
  // refused here too, not only hidden in the cart, so no request shape
  // reaches the board unpaid. Cards off (the switch, or Square not
  // resolving) is call mode everywhere, and then every order is a call.
  if ((await cardsEnabled()).on) {
    return NextResponse.json({ ok: false, error: "Online orders are paid by card at checkout." }, { status: 400 });
  }

  const result = await sendOrder(priced.order);
  if (result === "sent") {
    /*
      Onto the workroom board too — but only an order that actually reached the
      shop. On "unconfigured" and "send-failed" the customer is told to call
      instead, and a board row for an order the customer was told did not go
      through is a ghost someone will make flowers for. Best-effort: the email
      is the order; a board miss is a log line, never a failed checkout.
    */
    try {
      const wr = toWorkroomOrder(priced.order, newId("wr"), "new", null);
      // A delivery priced by the miles carries its line from the start,
      // so the customer's emailed figure is the one the board charges. A
      // sheet-priced one is left as it always was: the pay route adds the
      // sheet fee when the card is taken.
      if (d?.by === "mile") {
        wr.lines = [...wr.lines, { slug: null, name: deliveryLabel(priced.order.zip, d), qty: 1, each: d.fee }];
        wr.subtotal = Math.round((wr.subtotal + d.fee) * 100) / 100;
      }
      await getStore().createOrder(wr);
    } catch (err) {
      console.error(`[devine] order ${priced.order.number} not written to the board:`, err);
    }
    return NextResponse.json({ ok: true, number: priced.order.number });
  }
  return NextResponse.json(
    { ok: false, reason: result },
    { status: result === "unconfigured" ? 503 : 502 },
  );
}

async function paidFlow(order: PricedOrder, sourceId: string, attempt: string) {
  const cards = await cardsEnabled();
  if (!cards.on) {
    // 400, where this was 503 until 2026-12-23. The cart forgets its
    // attempt on a 503, and this can be the answer to a second try (the
    // switch turned off, or Square's sign-in not readable for a moment).
    // Forgetting it there would let the next press charge a card that an
    // unanswered first payment had already charged. On a 400 the cart
    // keeps the attempt for as long as a payment is unanswered.
    return NextResponse.json({ ok: false, error: "Card payment is not available online right now, so nothing was charged this time. Please call the shop to order." }, { status: 400 });
  }
  const cfg = cards.cfg;

  /*
    DELIVERY CAN PAY BY CARD since 2026-09-01: the owner confirmed her
    per-zip fee sheet and minimums, which dissolved the reason this was
    pickup-only (an unpriceable delivery meant an unchargeable total).
    One gate remains here: a zip off her sheet cannot be priced. The
    minimum is checked once, in priceOrder, for every order shape, and
    the delivery figure the cart showed was checked in POST above.
  */
  let deliveryFee = 0;
  if (order.fulfillment === "delivery") {
    const d = order.delivery;
    if (!d) {
      return NextResponse.json(
        { ok: false, error: `We don't deliver to ${order.zip} through the website, so the card was not charged. Give us a call at ${site.phone} and let's see what we can do, or choose pickup.` },
        { status: 400 },
      );
    }
    deliveryFee = d.fee;
  }

  const chargeLines = [
    ...order.lines.map((l) => ({ name: l.name, qty: l.qty, each: l.each })),
    ...(order.tax > 0 ? [{ name: taxLineName, qty: 1, each: order.tax }] : []),
    ...(deliveryFee > 0 ? [{ name: deliveryLabel(order.zip, order.delivery), qty: 1, each: deliveryFee }] : []),
  ];
  /*
    BY THE MILE, THE KEY BELOW NAMES WHERE THE DELIVERY GOES, NOT HOW IT
    WAS PRICED (2026-12-09). One address can be priced by the miles on one
    try and by the zip sheet on the next, when the map lookup has a bad
    minute in between, and the delivery line then reads differently and
    can cost differently. With that line in the key, the retry of a charge
    that did go through would look like a different purchase and charge
    the card a second time. So the delivery rides in the key as its zip
    alone. With the switch off a zip has one label and one price, and the
    key is the one it always was.
  */
  const keyLines = byMileOn() && order.fulfillment === "delivery"
    ? [...(deliveryFee > 0 ? chargeLines.slice(0, -1) : chargeLines), { name: deliveryLabel(order.zip), qty: 1 }]
    : chargeLines;
  /* The website's fee line is the 99 cent platform fee alone since the
     2026-10-06 meeting (the shop's 3% card fee is retired; see site.ts).
     It rides to the Glazed account as app_fee_money. The browser shows the
     same number (CartView, from /api/checkout/config) and Square's
     order-total check would catch any drift between the two. */
  // One rule for the fee, shared with the checkout's config route.
  const convenienceCents = webFeeCents(cfg);
  // ONE KEY PER ATTEMPT, NOT PER TOKEN. The browser keeps one attempt
  // id for as long as it is unsure whether a payment went through
  // (its response was lost), and every card token is single-use, so
  // a retry arrives with a new token and the same attempt. Keyed on
  // the attempt plus what is being bought, the retry of a charge that
  // did go through is refused by Square as a key reuse and answered
  // below with the order it paid for; a changed cart is a different
  // purchase and charges. A browser that sends no attempt falls back
  // to the token itself, which still folds a doubled POST into one
  // payment.
  const idempotencyKey = attempt
    ? `web:${attempt}:${JSON.stringify(keyLines)}:${convenienceCents}`
    : `web:${sourceId}`;

  /*
    KEPT ASIDE BEFORE THE CHARGE (see the top of this file). The row is
    found again by the payment key, so a second try of the same attempt
    gets the first try's row back here, not a new one.
  */
  const store = getStore();
  const mineId = newId("wr");
  const mine: HeldWebOrder = {
    id: mineId,
    key: heldKey(idempotencyKey),
    createdAt: Date.now(),
    priced: order,
    chargeLines,
    deliveryCents: Math.round(deliveryFee * 100),
    feeCents: convenienceCents,
    totalCents: chargeLines.reduce((sum, l) => sum + Math.round(l.each * 100) * l.qty, 0) + convenienceCents,
    // The request that writes the row has the turn from that moment.
    turn: { by: mineId, at: Date.now() },
  };
  let row: HeldWebOrder;
  try {
    row = await store.holdWebOrder(mine);
  } catch (err) {
    console.error(`[devine] order ${order.number} could not be kept before payment, so the card was not asked:`, err);
    // In case the row was written and only the answer about it was lost.
    await store.releaseHeldWebTurn(mine.id, mine.id).catch(() => undefined);
    return stoppedBeforeSquare();
  }

  /*
    ONE REQUEST OF AN ATTEMPT AT A TIME. A customer whose connection drops
    presses again while the first request is still with Square, and two
    requests working one kept order from what each read a moment ago can
    undo each other: one tells the cart "not charged" while the other's
    payment is on its way. So a second request waits for the first to
    finish (a few seconds, usually enough), then reads the row afresh and
    carries on from what is true by then. If the first is still going
    after that, this one says so and sends nothing.
  */
  if (row.id !== mine.id) {
    if (row.confirmed) return onBoardAlready(row);
    let turn: HeldWebOrder | null = null;
    for (let i = 0; i < TURN_LOOKS && !turn; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, TURN_WAIT_MS));
      const at = Date.now();
      turn = await store.takeHeldWebTurn(row.id, mine.id, at, at - TURN_MS).catch(() => null);
      if (!turn) {
        const now = await store.getHeldWebOrder(row.id).catch(() => undefined);
        if (now?.confirmed) return onBoardAlready(now);
        // Gone: the request that had it took it away. Nothing to wait for.
        if (now === null) break;
      }
    }
    if (!turn) return stillWorking();
    row = turn;
  }
  try {
    return await payKept();
  } finally {
    await store.releaseHeldWebTurn(row.id, mine.id).catch(() => undefined);
  }

  /** Everything from here runs with the turn in hand. */
  async function payKept(): Promise<NextResponse> {
    /*
      A SECOND TRY. An earlier try of this attempt left the row, and the
      question is what became of its payment. `earlier` is the answer:

        never    no payment was sent for it (as far as the row says)
        unpaid   one was sent, long enough ago, and Square has no payment
        pending  one was sent and it is not known yet either way

      Only "never" and "unpaid" may ever be answered "not charged": the
      cart starts a new attempt after that answer, with a new key, and a
      first payment still on its way would then be a second charge.
    */
    let earlier: "never" | "unpaid" | "pending" = "never";
    /** When the payment an earlier try sent left, or 0 for a first try. */
    let earlierAt = 0;
    if (row.id !== mine.id) {
      if (row.confirmed) return onBoardAlready(row);
      // Already answered "not charged", and the cart did not hear it.
      if (row.closed) return firstDidNotGoThrough();
      if (row.squareOrderId) {
        earlierAt = row.sentAt ?? row.createdAt;
        const look = await ask(cfg, row, row.squareOrderId);
        if (look?.state === "paid") return settle(cfg, row, look, row.squareOrderId);
        if (look?.state === "foreign") return couldNotTell();
        earlier = look?.state === "none" && Date.now() - earlierAt > SETTLE_MS ? "unpaid" : "pending";
      }
      if (!sameCharge(row, mine)) {
        // The price changed between the tries (a delivery priced by the
        // zip sheet one time and by the miles the next). The first try's
        // order cannot be paid at the new price under the same key.
        if (earlier === "pending") return stillChecking();
        if (earlier === "unpaid") return closeAndAnswer(row, mine.id, firstDidNotGoThrough);
        // No payment was ever sent for it: it gives way to this one.
        try {
          const replaced = (await store.dropHeldWebOrder(row.id, null)) ? await store.holdWebOrder(mine) : row;
          if (replaced.id !== mine.id) return stillChecking();
          row = replaced;
        } catch (err) {
          console.error(`[devine] order ${order.number} could not be kept before payment, so the card was not asked:`, err);
          return stoppedBeforeSquare();
        }
      }
    }
    const second = row.id !== mine.id;

    /** When THIS try sent its payment, or 0 if it never got that far. */
    let sentAt = 0;
    let squareOrderId = row.squareOrderId ?? "";
    /**
     * This try has its answer and it is a no: Square turned the payment
     * down, or the try stopped before a payment was sent. That settles
     * this try only. While an earlier try's payment is unanswered the
     * cart is not told "not charged", whatever happened to this one: it
     * would start a new attempt, and the earlier payment arriving late
     * would make two.
     */
    const definiteNo = async () => {
      if (sentAt && earlierAt) {
        // This try's payment is answered, so the one still being waited
        // for is the earlier one again, and the wait is counted from it.
        await store.rewindHeldWebOrder(row.id, sentAt, earlierAt).catch(() => false);
      }
      if (earlier === "pending") return sentAt ? stillCheckingAfterNo() : stillChecking();
      return closeAndAnswer(row, mine.id, earlier === "unpaid" && !sentAt ? firstDidNotGoThrough : notCharged);
    };
    let charged: Awaited<ReturnType<typeof chargeBoardOrder>>;
    try {
      const kept = row;
      charged = await chargeBoardOrder(cfg, {
        // The first try's id, number and lines on a second try, so Square
        // is sent the same order again and answers with the one it has.
        workroomOrderId: kept.id,
        orderNumber: kept.priced.number,
        lines: kept.chargeLines,
        method: "card",
        sourceId,
        cardFee: { name: "Convenience fee", cents: convenienceCents, appFeeCents: convenienceCents },
        idempotencyKey,
        // Square's order id goes onto the kept row before the payment is
        // sent, with the order as the customer just sent it. On a second
        // try that is under the number the order already has, and with
        // the delivery as the first try priced it, since those are the
        // lines Square is charging. If that write fails, or this request
        // no longer has the turn, no payment is sent.
        beforePayment: async (id) => {
          // Square must hand back the order the first try made. A
          // different one means it no longer knows the first, and a
          // payment against the new one could be a second charge.
          if (kept.squareOrderId && kept.squareOrderId !== id) {
            throw new Error(`Square answered with order ${id} on a second try of ${kept.squareOrderId}; no payment sent.`);
          }
          const at = Date.now();
          const priced: PricedOrder = second
            ? { ...order, number: kept.priced.number, delivery: kept.priced.delivery, shownDeliveryCents: kept.priced.shownDeliveryCents }
            : order;
          if (!(await store.stampHeldWebOrder(kept.id, { squareOrderId: id, sentAt: at, priced }, mine.id))) throw new KeptOrderMoved();
          sentAt = at;
          squareOrderId = id;
          row = { ...kept, squareOrderId: id, sentAt: at, priced };
        },
      });
    } catch (err) {
      console.error(`[devine] online payment for ${row.priced.number} failed:`, err);
      if (err instanceof KeptOrderMoved) {
        // The row would not take the stamp: it went onto the board in the
        // meantime (Square's notice), or was closed, or the turn was taken
        // from this request. No payment was sent here. undefined: the row
        // could not be read, which is not "gone".
        const now = await store.getHeldWebOrder(row.id).catch(() => undefined);
        if (now?.confirmed) return onBoardAlready(now);
        if (now?.closed) return firstDidNotGoThrough();
        // A 400 when the row is gone, never "not charged": the cart keeps
        // its attempt on a 400 while a payment is unanswered.
        return now === null || !second ? stoppedBeforeSquare() : stillChecking();
      }
      const reuse = isIdempotencyReuse(err);
      if (reuse || isPaymentUnsure(err)) {
        // No answer about the money (unsure), or Square already holds a
        // payment under this key that is not this one (reuse). Either way
        // Square is asked what is on the order before anything is said.
        const look = squareOrderId ? await ask(cfg, row, squareOrderId) : null;
        if (look?.state === "paid") return settle(cfg, row, look, squareOrderId);
        if (!reuse) {
          // Sent, unanswered. Not "not charged": the browser keeps its
          // attempt id, the order stays kept, and Square's notice or the
          // next try settles it either way.
          return NextResponse.json(
            { ok: false, unsure: true, error: `We did not hear back from the card processor, so your card may or may not have been charged. You can try once more: if the first payment went through, we will say so and not charge again. Or call the shop at ${site.phone}.` },
            { status: 502 },
          );
        }
        // Refused as a reuse: this try made no payment. The time on the
        // kept row goes back to the payment an earlier try sent.
        if (sentAt && earlierAt) await store.rewindHeldWebOrder(row.id, sentAt, earlierAt).catch(() => false);
        if (!sentAt || look?.state === "foreign") {
          // Square knows this key, and not for the order kept here: it
          // refused the order itself (which a second try sends exactly as
          // the first did), or the order it handed back was made for
          // another board id. An order under this key exists at Square
          // that this row does not describe: an attempt begun before
          // orders were kept aside, or one whose kept order was replaced.
          // Nothing can be proven from this side, so nothing is claimed,
          // and it is never "not charged". A row this try made goes.
          if (!second) await store.dropHeldWebOrder(row.id, sentAt || null).catch(() => false);
          return couldNotTell();
        }
        // The payment Square holds the key for was sent for this same
        // order, and it is not a completed one. Long enough after an
        // earlier try sent it, with Square saying there is none on the
        // order, it did not go through. With no earlier send on record it
        // is not known when it left, so it is waited for.
        return earlierAt && look?.state === "none" && Date.now() - earlierAt > SETTLE_MS ? closeAndAnswer(row, mine.id, firstDidNotGoThrough) : stillChecking();
      }
      return definiteNo();
    }

    if (charged.status === "COMPLETED") {
      return settle(cfg, row, { paymentId: charged.paymentId, totalCents: charged.totalCents, receiptUrl: charged.receiptUrl }, charged.orderId);
    }
    // An answer, and it says the payment did not happen.
    if (charged.status === "FAILED" || charged.status === "CANCELED") return definiteNo();
    // Square has the payment and has not finished it. Money has not moved
    // yet, so nothing goes on the board: Square's notice, or the next
    // try, puts it there when it has.
    console.error(`[devine] order ${row.priced.number}: Square answered with payment ${charged.paymentId} in state "${charged.status}"; waiting for it to complete.`);
    return stillChecking();
  }
}

/** How long a request may hold the turn on a kept order before it is
    taken to be abandoned: six minutes. Longer than a request can live
    (Vercel's limit for a function is five minutes unless a project
    raises it, and this one does not; if it ever does, raise this past
    it), so a turn is only taken from a request that is no longer
    running. Should one outlive it all the same, it can neither send a
    payment nor write "not charged": both need the turn. */
const TURN_MS = 360_000;
/** A second request looks for the turn this many times, this far apart,
    before it answers that the first is still going: about six seconds. */
const TURN_LOOKS = 9;
const TURN_WAIT_MS = 750;

/** How long after a payment was sent "Square has no payment on this order"
    is believed. Inside it the payment may still be on its way through. */
const SETTLE_MS = 120_000;

/** The kept row would not take the stamp (it went onto the board, was
    closed or is gone, or this request no longer has the turn); thrown
    before any payment is sent. */
class KeptOrderMoved extends Error {}

/** Asks Square what payment is on the Square order a kept order points
    at. null when it cannot be asked, which is not an answer either way.
    "foreign" when that Square order was made for another board id: it
    came back for a key an older attempt used, and whatever is on it is
    not this order's payment. */
async function ask(cfg: ResolvedSquare, row: HeldWebOrder, squareOrderId: string): Promise<OrderPaymentState | { state: "foreign" } | null> {
  try {
    const look = await paymentOnOrder(cfg, squareOrderId);
    return look.referenceId === row.id ? look : { state: "foreign" };
  } catch (err) {
    console.error(`[devine] order ${row.priced.number}: could not ask Square about its payment:`, err);
    return null;
  }
}

const paidAnswer = (c: Pick<Confirmed, "number" | "paid">) => NextResponse.json({ ok: true, number: c.number, paid: c.paid });

/**
 * The order is on the board already (Square's notice put it there, or the
 * first try's own answer after all): say so, with its number. If its two
 * emails have not gone, because whoever had them failed or was cut off,
 * this try is a chance to send them (confirmHeld writes nothing twice).
 */
async function onBoardAlready(row: HeldWebOrder) {
  const c = row.confirmed;
  if (!c) return stillChecking();
  const totalCents = c.totalCents ?? row.totalCents;
  if (!row.mail?.sent) {
    await confirmHeld(row, { paymentId: c.paymentId, totalCents, receiptUrl: c.receiptUrl }).catch((err: unknown) =>
      console.error(`[devine] paid order ${row.priced.number}: its emails could not be looked after on a second try:`, err),
    );
  }
  return paidAnswer({ number: row.priced.number, paid: { totalCents, feeCents: row.feeCents, receiptUrl: c.receiptUrl } });
}

/**
 * "Not charged" is written on the kept order before it is said. The cart
 * starts a new attempt after hearing it; if it did not hear it (its
 * connection had dropped) and sends this attempt again, the row gives the
 * same answer, and no payment can be sent for it any more. The row is not
 * taken away: Square has an order under this attempt's key, and a new row
 * with a new id could never be matched to it again. Only the request that
 * has the turn (`by`) can write it.
 */
async function closeAndAnswer(row: HeldWebOrder, by: string, answer: () => NextResponse) {
  const store = getStore();
  const closed = await store.closeHeldWebOrder(row.id, Date.now(), by).catch((err: unknown) => {
    console.error(`[devine] order ${row.priced.number}: kept copy of an unpaid order not closed:`, err);
    return false;
  });
  if (closed) return answer();
  // It would not close: it went onto the board in this moment (Square's
  // notice), or is gone, or another request has the turn now, or it could
  // not be written.
  const now = await store.getHeldWebOrder(row.id).catch(() => undefined);
  if (now?.confirmed) return onBoardAlready(now);
  if (now === null) return answer();
  return stillChecking();
}

/* The cart reads the status as well as the words (CartView, submit):
   400  this send stopped before the card processor was asked. The cart
        keeps its attempt id if an earlier send is still unanswered.
   402  not charged, for certain. The cart starts a new attempt.
   409  Square knows the attempt and this site has no order for it. The
        cart keeps its attempt id and says to call.
   502  not known yet. The cart keeps its attempt id. */
const stoppedBeforeSquare = () =>
  NextResponse.json(
    { ok: false, error: `We could not take the order just now, so nothing was charged this time. Try again in a moment, or call the shop at ${site.phone}.` },
    { status: 400 },
  );
const notCharged = () =>
  NextResponse.json(
    { ok: false, error: `The card was not charged. Check the number and try again, or call the shop at ${site.phone}.` },
    { status: 402 },
  );
const firstDidNotGoThrough = () =>
  NextResponse.json(
    { ok: false, error: `Your first payment did not go through, so your card has not been charged. Press the button again to pay, or call the shop at ${site.phone}.` },
    { status: 402 },
  );
const stillChecking = () =>
  NextResponse.json(
    { ok: false, unsure: true, error: `We are still waiting to hear whether your first payment went through. Give it two minutes, then press the button again: your card will not be charged twice. Or call the shop at ${site.phone}.` },
    { status: 502 },
  );
const stillWorking = () =>
  NextResponse.json(
    { ok: false, unsure: true, error: `We are still working on your first try. Give it a few seconds, then press the button again: your card will not be charged twice. If you still see this after a minute, call the shop at ${site.phone}.` },
    { status: 502 },
  );
const stillCheckingAfterNo = () =>
  NextResponse.json(
    { ok: false, unsure: true, error: `The card was not accepted this time, and we are still waiting to hear whether your first payment went through. Give it two minutes before you try again, so your card is not charged twice. Or call the shop at ${site.phone}.` },
    { status: 502 },
  );
const couldNotTell = () =>
  NextResponse.json(
    { ok: false, error: `We could not tell whether that payment went through. Please call the shop at ${site.phone} before trying again, so your card is not charged twice.` },
    { status: 409 },
  );

/**
 * A payment is proven. Money moved; from here everything is recorded
 * loudly and nothing can fail the response. The Square sale itself
 * (reference id attached) is the deepest backstop: even a total
 * storage-and-mail outage leaves a findable, refundable payment tied to
 * this order number.
 */
async function settle(cfg: ResolvedSquare, row: HeldWebOrder, proof: PaidProof, squareOrderId: string) {
  let done: Confirmed | null = null;
  try {
    done = await confirmHeld(row, proof);
  } catch (err) {
    console.error(`[devine] CRITICAL: paid order ${row.priced.number} (payment ${proof.paymentId}) not written to the board:`, err);
  }
  try {
    // The sale, linked, written here too, and on its own: Square's webhook
    // can fire before the board row above exists, and a sale stored
    // unlinked in that gap would count as a walk-out in the stem numbers
    // forever (Square does not redeliver on a 200). This write wins either
    // order of arrival, and a failed board write above does not skip it.
    const sale: SquareSale = {
      id: proof.paymentId,
      workroomOrderId: row.id,
      orderId: squareOrderId,
      locationId: cfg.locationId,
      source: "CARD",
      totalCents: proof.totalCents,
      paidAt: new Date().toISOString(),
      lines: [],
      createdAt: Date.now(),
    };
    await getStore().upsertSquareSale(sale);
  } catch (err) {
    console.error(`[devine] paid order ${row.priced.number}: sale ${proof.paymentId} not written; the webhook's copy will stand`, err);
  }
  if (!done) {
    // The board could not be written, so the emails are how the shop
    // hears of this order. The kept row is still kept: Square's notice
    // tries the board again. The emails are marked as sent on it, so that
    // notice does not send them a second time (if the mark cannot be
    // written either, it may: twice is the smaller mistake).
    const paid: PaidOnline = { totalCents: proof.totalCents, feeCents: row.feeCents, deliveryCents: row.deliveryCents };
    try {
      // Unless Square's notice got there first and has sent them.
      const now = await getStore().getHeldWebOrder(row.id).catch(() => undefined);
      if (now?.mail?.sent) return paidAnswer({ number: row.priced.number, paid: { totalCents: proof.totalCents, feeCents: row.feeCents, receiptUrl: proof.receiptUrl } });
      if ((await sendOrder(row.priced, paid)) !== "send-failed") {
        await getStore()
          .settleHeldWebMail(row.id, true, Date.now())
          .catch((err: unknown) => console.error(`[devine] paid order ${row.priced.number}: email outcome not recorded:`, err));
      }
    } catch (err) {
      console.error(`[devine] paid order ${row.priced.number}: emails did not send`, err);
    }
  }
  return paidAnswer(done ?? { number: row.priced.number, paid: { totalCents: proof.totalCents, feeCents: row.feeCents, receiptUrl: proof.receiptUrl } });
}
