import { balanceCents, saleInstantMs, ticketWithZipFee } from "./derive";
import type { OrderPayment, SquareSale, WorkroomOrder } from "./store";

/**
 * RUNG ON THE REGISTER, TIED BY HAND (Katy, 2026-12-29: a pickup order
 * paid by card on the Square register and marked "Paid another way"
 * looked double counted at the end of the day. It was.)
 *
 * Every payment taken on the Square register reaches the workroom by
 * itself: the webhook stores it as a sale. A sale that names no order is a
 * walk-in, and the sheets add it to the day. An order marked "Paid another
 * way" for the same money is a second record of it, so the day counted it
 * twice. The pane said to do exactly that ("a ring at the register").
 * Since 2027-01-01 the plain case ties itself: see AUTO_TIE_MS below.
 *
 * The cure is one record: the order is tied to the register sale that paid
 * it. The sale stops being a walk-in (the same link the webhook makes for
 * a DV number typed in the register's note) and the order carries the
 * payment, with Square's id, at the time it was rung. Three shapes:
 *
 *   first    an unpaid order: the sale is its payment.
 *   topUp    an order paid in part: the sale is a further payment.
 *   convert  an order already marked "Paid another way" for exactly the
 *            sale's amount, with nothing else on it: the mark becomes the
 *            real record (the webhook's own rule for a board-missed
 *            charge), which is how a day already counted twice is put
 *            right.
 *
 * The record is the webhook's record for a ring matched by its note (cash
 * stays cash in the drawer and is marked `rung`; a card is "register",
 * whose own excess is the register's business), plus `tied`, which says a
 * person made the link and so a person may undo it. Nothing here guesses:
 * the sale is one somebody picked.
 *
 * Pure, so the store can plan and write in one compare-and-swap, and the
 * list can say beforehand what each sale would leave due.
 */

/** How far back an unmatched register sale is offered for tying. */
export const TIE_DAYS = 45;
/** A sale for a different amount than the order owes is a guess, so it is
    only offered this far back. */
export const TIE_OTHER_DAYS = 7;

/**
 * THE SAME MONEY, TIED BY ITSELF (Kevin, 2027-01-01, after Katy's second
 * doubled day: "this problem has to go away"). Rung on the register cured
 * the double count only when somebody picked it. Two habits got past it:
 * the Quick sale's "Paid another way" marked the sale with no look at the
 * register, and a mark made before Square's notice came in (about a
 * minute after the ring) had nothing to be warned about.
 *
 * So one rule, both ways round: a "Paid another way" mark and a register
 * sale that names no order, for exactly the same amount, close together
 * in time, are one payment. The pay route ties the sale in place of
 * writing the mark; the webhook swaps a mark just made for the sale that
 * arrives after it. The payment says `auto`, the card says so, and the
 * same Undo as a tie made by hand takes it apart. A pair a person has
 * taken apart (`apart` on the order) is never put together again.
 *
 * The amount is exact, so when the mark was register money at all the
 * day's total is right whichever same-priced sale it lands on. The one
 * wrong answer is a mark for money that never touched the register (a
 * Venmo, a trade) beside a stranger's walk-in of the same amount, which
 * would count one sale where there were two. Hence two windows: an hour
 * where a person is at the screen and is told in words what was matched,
 * a quarter of that where nobody is (the webhook), which only has to
 * cover "marked it, then ran the card".
 */
export const AUTO_TIE_MS = 60 * 60_000;
export const AUTO_TIE_UNSEEN_MS = 15 * 60_000;

/** The register sale this mark would be a second record of: the one
    nearest in time, of this exact amount, within the hour, that belongs
    to no order and that nobody has said is different money. */
export function nearestSale(o: Pick<WorkroomOrder, "apart" | "payment" | "refunds" | "voided" | "status">, sales: SquareSale[], cents: number, at: number): SquareSale | null {
  if (!selfTieOk(o)) return null;
  const apart = new Set(o.apart ?? []);
  let best: SquareSale | null = null;
  let gap = Infinity;
  for (const s of sales) {
    // A sale whose Square order named an order of ours is that order's
    // money, linked yet or not (the website's charge lands a moment before
    // its order is written).
    if (s.workroomOrderId || s.referenceId || s.totalCents !== cents || apart.has(s.id)) continue;
    const g = Math.abs(saleInstantMs(s.paidAt, s.createdAt) - at);
    if (g <= AUTO_TIE_MS && g < gap) {
      best = s;
      gap = g;
    }
  }
  return best;
}

/** The other way round: the order whose bare mark this register sale is
    the real record of. Nearest in time, exact amount, within the shorter
    window (nobody is at a screen to be told). */
export function nearestMark(orders: WorkroomOrder[], s: SquareSale): WorkroomOrder | null {
  const at = saleInstantMs(s.paidAt, s.createdAt);
  let best: WorkroomOrder | null = null;
  let gap = Infinity;
  for (const o of orders) {
    if (o.voided || o.status === "canceled" || o.status === "hold" || (o.apart ?? []).includes(s.id)) continue;
    const mark = plainMark(o);
    if (!mark || mark.totalCents !== s.totalCents) continue;
    const g = Math.abs(mark.at - at);
    if (g <= AUTO_TIE_UNSEEN_MS && g < gap) {
      best = o;
      gap = g;
    }
  }
  return best;
}

const usd = (c: number) => `$${(c / 100).toFixed(2)}`;

/** A bare "Paid another way" mark and nothing else on the order: no check,
    no deposit, no credit, no second payment, nothing given back. */
export const bareMark = (o: Pick<WorkroomOrder, "payment" | "topUps" | "refunds">): OrderPayment | null => {
  const p = o.payment;
  return p && p.method === "other" && !p.via && !p.squarePaymentId && !p.refundedAt && !(o.topUps ?? []).length && !(o.refunds ?? []).length ? p : null;
};

/** The bare mark, when it is a PLAIN one (store.ts OrderPayment.plain):
    the only mark the workroom swaps for a register sale by itself. A
    mark with an amount typed or sent says nothing about the register:
    a $40 deposit by Venmo, one order's share of a group, the board's own
    "charged but not saved" mark (which the charge's own notice converts,
    by its reference). */
export const plainMark = (o: Pick<WorkroomOrder, "payment" | "topUps" | "refunds">): OrderPayment | null => {
  const m = bareMark(o);
  return m && m.plain ? m : null;
};

/** An order the workroom may tie a sale to BY ITSELF: one where the tie
    can be undone afterwards (planUntie refuses once money was given
    back), so "Different money? Undo" is always there to be tapped. */
export const selfTieOk = (o: Pick<WorkroomOrder, "payment" | "refunds" | "voided" | "status">): boolean =>
  !o.voided && o.status !== "canceled" && o.status !== "hold" && !o.payment?.refundedAt && !(o.refunds ?? []).length;

/** This register sale is already one of the order's payments. */
export const saleOnOrder = (o: Pick<WorkroomOrder, "payment" | "topUps">, saleId: string): boolean =>
  [o.payment, ...(o.topUps ?? [])].some((p) => !!p && p.squarePaymentId === saleId);

/** The payments on an order that were tied by hand, and so can be untied. */
export const tiedPayments = <P extends { tied?: boolean; squarePaymentId?: string }>(o: { payment?: P | null; topUps?: P[]; refunds?: unknown[]; status?: string; voided?: unknown }): P[] => {
  if (o.voided || o.status === "canceled" || (o.refunds ?? []).length || (o.payment as { refundedAt?: number } | null | undefined)?.refundedAt) return [];
  return [o.payment, ...(o.topUps ?? [])].filter((p): p is P => !!p && !!p.tied && !!p.squarePaymentId);
};

export type TieRefusal = { ok: false; status: number; error: string };
export type TiePlan =
  | {
      ok: true;
      kind: "first" | "topUp" | "convert";
      /** The order as it will be written. */
      next: WorkroomOrder;
      payment: OrderPayment;
      /** What the order owes after it (derive.ts balanceCents): above zero
          is still due, below zero shows as owed back. */
      afterCents: number;
    }
  | TieRefusal;

const no = (status: number, error: string): TieRefusal => ({ ok: false, status, error });

/**
 * What tying this sale to this order would write, or why it may not be.
 * `as` is which button asked: "pay" is Rung on the register on an order
 * that still owes; "mark" swaps a Paid-another-way mark for the sale.
 */
export function planTie(o: WorkroomOrder, s: SquareSale, as: "pay" | "mark", auto = false): TiePlan {
  if (o.voided) return no(409, "That order was removed as written up twice. Put it back from the dashboard before taking money on it.");
  if (o.status === "canceled") return no(409, "That order is canceled.");
  if (o.status === "hold") return no(409, "That order is on hold; finish it first, then take payment.");
  if (!Number.isInteger(s.totalCents) || s.totalCents <= 0) return no(409, "That register sale has no amount on it.");
  if (s.workroomOrderId && s.workroomOrderId !== o.id) return no(409, "That register sale already belongs to another order.");
  if (saleOnOrder(o, s.id)) return no(409, `That register sale is already on ${o.number}.`);
  const cash = s.source === "CASH";
  const record = (ticketCents: number): OrderPayment => ({
    at: saleInstantMs(s.paidAt, s.createdAt),
    method: cash ? "cash" : "register",
    squarePaymentId: s.id,
    ...(cash ? { rung: true } : {}),
    tied: true,
    // Tied by the workroom itself (AUTO_TIE_MS above), not picked by hand.
    ...(auto ? { auto: true } : {}),
    totalCents: s.totalCents,
    feeCents: 0,
    ticketCents,
  });

  // BY ITSELF, the narrower rule (nearestSale and nearestMark's own, asked
  // again here because the store plans against the order as it stands at
  // the write): only where it can be undone, never a sale that names an
  // order of ours, and only a plain mark.
  if (auto && !selfTieOk(o)) return no(409, `Money was given back on ${o.number}, so nothing is tied to it by itself.`);
  if (auto && s.referenceId) return no(409, "That register sale names an order of its own.");
  if (auto && as === "mark" && !plainMark(o)) return no(409, `The mark on ${o.number} was made for an amount somebody gave, so it is not swapped by itself.`);

  if (as === "mark") {
    const mark = bareMark(o);
    if (!mark) return no(409, `${o.number} is not marked "Paid another way" with nothing else on it, so there is no mark to swap. Reload and look at the card.`);
    if (mark.totalCents !== s.totalCents) {
      return no(409, `The paid mark on ${o.number} is for ${usd(mark.totalCents)} and that register sale is ${usd(s.totalCents)}. Undo the mark first, then use Rung on the register.`);
    }
    // THE TICKET THE MARK PAID is the mark's own amount (a mark is made for
    // what the order owed), not the ticket as it stands today. A fee taken
    // off since then is money owed back, and the register's balance rule
    // (derive.ts balanceCents) only sees it against the ticket as it was:
    // with today's ticket here the swap would wipe "$10 to give back" off
    // the card. The sale is the mark's exact amount, so there is no tip to
    // tell apart.
    const payment = record(mark.totalCents);
    const next: WorkroomOrder = { ...o, payment };
    return { ok: true, kind: "convert", next, payment, afterCents: balanceCents(next) };
  }

  if (o.payment) {
    const due = balanceCents(o);
    if (due <= 0) {
      return no(409, bareMark(o) ? `${o.number} is marked "Paid another way". To swap that mark for the register sale, use "Rung on the register? Tie it" under its paid line.` : `${o.number} is already paid.`);
    }
    const payment = record(Math.round(o.subtotal * 100));
    const next: WorkroomOrder = { ...o, topUps: [...(o.topUps ?? []), payment] };
    return { ok: true, kind: "topUp", next, payment, afterCents: balanceCents(next) };
  }

  // A first payment: the delivery fee joins the ticket, as it does for
  // every other way of paying (the pay route's rule), so the ticket's
  // rows agree with what the board quoted and the register rang.
  const t = ticketWithZipFee(o);
  const ticketCents = Math.round(t.subtotal * 100);
  if (ticketCents <= 0) return no(409, `${o.number} has nothing due on it.`);
  const payment = record(ticketCents);
  const next: WorkroomOrder = { ...o, lines: t.lines, subtotal: t.subtotal, payment };
  return { ok: true, kind: "first", next, payment, afterCents: balanceCents(next) };
}

export type UntiePlan = { ok: true; next: WorkroomOrder; payment: OrderPayment } | TieRefusal;

/**
 * Tied to the wrong sale: the payment leaves the order, which owes it
 * again, and (the route's half) the sale is a walk-in once more. No money
 * leaves any figure, so this needs no owner and keeps no "taken back"
 * record: tying the right sale is the correction.
 */
export function planUntie(o: WorkroomOrder, saleId: string): UntiePlan {
  if (o.status === "canceled") return no(409, "That order is canceled, so its money goes back as a refund: Refunded in Square, or Mark refunded.");
  if (o.payment?.refundedAt || (o.refunds ?? []).length) {
    return no(409, "Money was already given back on this order, so its payments stay as they are. Call Glazed Web to straighten it out.");
  }
  const all = [o.payment, ...(o.topUps ?? [])].filter((p): p is OrderPayment => !!p);
  const i = all.findIndex((p) => p.squarePaymentId === saleId && !!p.tied);
  if (i < 0) return no(409, "That register sale is not tied to this order any more. Reload and look at the card.");
  const left = all.filter((_, k) => k !== i);
  // A person said this sale is not this order's money: it is never tied
  // to it by itself again (nearestSale, nearestMark). The newest few.
  const next: WorkroomOrder = { ...o, apart: [...new Set([...(o.apart ?? []), saleId])].slice(-20) };
  // The first payment left becomes the payment (derive.ts takeBackPayment's
  // rule): never a register ring while anything else is left, since a ring
  // as the payment brings in the register's own balance rule.
  if (left.length) {
    const h = Math.max(0, left.findIndex((p) => p.method !== "register"));
    const rest = left.filter((_, k) => k !== h);
    next.payment = left[h];
    if (rest.length) next.topUps = rest;
    else delete next.topUps;
  } else {
    delete next.payment;
    delete next.topUps;
  }
  return { ok: true, next, payment: all[i] };
}
