import { foodSlugs } from "@/lib/catalog";
import { deliveryFeeFor, site } from "@/lib/site";
/**
 * The workroom's shared arithmetic. One copy of every rule that more than
 * one screen computes, because the 2026-09-01 review caught the cost of
 * copies: the dashboard, the stems report, and the inventory each carried
 * their own cost-per-stem and consumption math with slightly different
 * windows, so the same week's tossed dollars could disagree across tabs and
 * the owner had no way to tell which screen was lying.
 *
 * THE POLICIES, DECIDED ONCE:
 *
 *   costing      LOTS, oldest first (lotCosting, below). Every buy is a lot
 *                at its own invoice price; a toss or a made arrangement
 *                draws from the oldest lot with stems left and costs what
 *                it drew. RETRACTION 2026-09-01: the first policy was a
 *                blended average over the whole loaded history, and
 *                Kevin's two-week example broke it (a week-2 toss priced at
 *                the midpoint of two invoices, a holiday buy repricing a
 *                year of tosses). costPerStemMap survives only as the
 *                fallback for callers with no ledger to walk; every screen
 *                still loads the same HISTORY_DAYS so the walk starts from
 *                the same first lot everywhere.
 *
 *   sale time    a register sale happens at Square's own payment stamp,
 *                falling back to when the webhook stored it (seconds later
 *                in practice). Screens window sales by this INSTANT, never
 *                by slicing the ISO string: the slice reads UTC, which moved
 *                a 9:30pm sale into tomorrow.
 *
 *   consumption  stems leave the cooler when a board order is made/out/done
 *                (bucketed on its requested date) or when an UNLINKED
 *                register sale's lines map to recipes. A sale linked to a
 *                board order is that order's money, not a second sale; its
 *                stems are counted once, by the order's status. What cannot
 *                be counted is counted as uncountable: lines with no recipe,
 *                and register rings with no line items at all.
 *
 * This module is client-safe on purpose (no server-only imports): the three
 * screens that need it are all client components. The API routes clamp to
 * HISTORY_DAYS as their own defensive cap; if the number ever moves, it
 * moves here and there together.
 */

export const HISTORY_DAYS = 400;

/**
 * The one spelling of a variety name: trimmed, lowercased, single-spaced.
 * Purchases, recipes, shrink and the master list all match on this string,
 * so it lives here (client-safe) and the server store re-exports it; the
 * recipe form needs the same rule to say "not on the stem list" BEFORE the
 * server does.
 */
/**
 * THE DELIVERY LINE, spelled once. The orders route writes it, the pay
 * route appends it when missing, the board adjusts it, the printed order
 * sets it apart from the flowers: all by this prefix, and a renamed line
 * would silently double-charge or print the fee as a flower.
 */
export const deliveryLineName = (zip: string) => `Delivery (${zip || "no zip"})`;
export const isDeliveryLine = (l: { name: string }) => l.name.startsWith("Delivery (");
export const isTaxLine = (l: { name: string }) => l.name.startsWith("Sales tax");
/** "14:30" as "2:30 pm"; anything else as "". Shared by the board, the
    ticket and the receipt, so the time reads the same everywhere. */
export const clock12 = (hhmm: string): string => {
  if (!/^\d{2}:\d{2}$/.test(hhmm)) return "";
  const [h, m] = hhmm.split(":").map(Number);
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
};
export const taxLineName = `Sales tax (${Math.round(site.taxRate * 100)}%)`;
/** The quote pads' setup lines ("Setup & installation", "Setup at the
    service"): a service, untaxed on her sheet like delivery. */
export const isSetupLine = (l: { name: string }) => l.name.startsWith("Setup");
/** What the tax is NOT on: delivery, setup, and an earlier tax line. */
/** Food (Katy, 2026-12-14): a catalog food by slug, or a custom line the
    counter marked as food. Michigan does not tax it. */
export const isFoodLine = (l: { slug?: string | null; food?: boolean }) => l.food === true || (!!l.slug && foodSlugs.has(l.slug));
export const isUntaxedLine = (l: { name: string; slug?: string | null; food?: boolean }) => isDeliveryLine(l) || isTaxLine(l) || isSetupLine(l) || isFoodLine(l);
/** The tax, in dollars, on a ticket's items (everything but the untaxed
    lines above), at site.taxRate, rounded to the cent once on the sum.
    Zero when exempt. */
export const taxFor = (lines: { name: string; qty: number; each: number; slug?: string | null; food?: boolean }[], exempt = false): number => {
  if (exempt) return 0;
  const cents = lines.filter((l) => !isUntaxedLine(l)).reduce((s, l) => s + Math.round(l.each * l.qty * 100), 0);
  return Math.round(cents * site.taxRate) / 100;
};
/** The same lines with exactly one tax line, or none when exempt (or when
    nothing is taxable). Whatever tax line came in is replaced. The amount
    is computed here, unless the caller states one (`stated`): a quote
    taxes the unrounded piece money at its own rate, and the board must
    carry the number the customer accepted, not a recomputation of it. */
export const withTaxLine = <L extends { slug?: string | null; name: string; qty: number; each: number }>(
  lines: L[],
  exempt = false,
  stated?: number,
): (L | { slug: null; name: string; qty: number; each: number })[] => {
  const kept = lines.filter((l) => !isTaxLine(l));
  const tax = exempt ? 0 : stated !== undefined ? Math.round(stated * 100) / 100 : taxFor(kept);
  // A stated amount may be at the quote's own rate, so its line does not
  // claim the site's percentage.
  const name = stated !== undefined ? "Sales tax (as quoted)" : taxLineName;
  return tax > 0 ? [...kept, { slug: null, name, qty: 1, each: tax }] : kept;
};
/** MONEY IN against the ticket (Kevin, 2026-10-14: a paid order can still
    be edited, and adding to it or trimming it must not lose the payment
    already taken). What was collected is the first payment plus any
    top-ups, each less the customer-paid fee that is not a line of the
    ticket; the balance is the ticket's total minus that. Positive means
    still to collect, negative means a refund is owed, zero means settled.
    An unpaid order's balance is its whole total. */
type Paid = { totalCents: number; feeCents: number; method?: string; squarePaymentId?: string; ticketCents?: number };
export const collectedCents = (o: { payment?: Paid | null; topUps?: Paid[] }): number =>
  (o.payment ? o.payment.totalCents - o.payment.feeCents : 0) + (o.topUps ?? []).reduce((s, p) => s + p.totalCents - p.feeCents, 0);
/** What a full refund gives back: every charge as it was made, fees
    included, because that is what Square returns to the card. The board's
    "Refund it" line, the closed list and the refund note all read this one
    number, so the shop and the customer are told the same amount. */
export const refundableCents = (o: { payment?: { totalCents: number } | null; topUps?: { totalCents: number }[]; refunds?: { cents: number }[] }): number =>
  grossPaidCents(o) - refundedCents(o);
/** Every charge as it was made, fees included, before anything was given
    back: the "paid" figure a closed row, a canceled card and the ticket's
    Total paid all state. */
export const grossPaidCents = (o: { payment?: { totalCents: number } | null; topUps?: { totalCents: number }[] }): number =>
  (o.payment?.totalCents ?? 0) + (o.topUps ?? []).reduce((s, p) => s + p.totalCents, 0);
/** The customer-paid fees inside those charges: the Convenience fee on a
    website order, the shop's card service fee on a card keyed at the
    board (lib/card-fee.ts), over the first payment and every top-up. The
    ticket's fee row and its Total paid read this, so Total plus the fee
    is what the payment rows add up to. */
export const feesPaidCents = (o: { payment?: { feeCents: number } | null; topUps?: { feeCents: number }[] }): number =>
  (o.payment?.feeCents ?? 0) + (o.topUps ?? []).reduce((s, p) => s + p.feeCents, 0);
/** Whether Square holds any of this order's money (a card, cash or
    register payment, or a top-up of one). One copy: a refund of such an
    order is made from the Square dashboard, the by-hand mark on it cannot
    be taken back, and the wording on the card, the paid line and the
    route's own message all follow this test. */
export const squareMoney = (o: { payment?: { method: string; squarePaymentId?: string } | null; topUps?: { method: string; squarePaymentId?: string }[] }): boolean =>
  [o.payment, ...(o.topUps ?? [])].some((p) => !!p && (!!p.squarePaymentId || p.method !== "other"));
/** Money already given back in part (a delivery fee off a ticket the
    customer picked up instead), marked on the board after the Square
    refund. Not a whole-order refund; that is payment.refundedAt. */
export const refundedCents = (o: { refunds?: { cents: number }[] }): number => (o.refunds ?? []).reduce((s, r) => s + r.cents, 0);
/** PAID IN MORE THAN ONE GO (Kevin, 2026-10-14: cash now and a card
    later, or two cards): a real top-up sits on the order. The one test
    the badge, the ticket rows, the closed list and the printed ticket
    all read, so "in parts" means the same thing everywhere. */
export const paidInParts = (o: { payment?: { totalCents: number } | null; topUps?: { totalCents: number }[] }): boolean =>
  !!o.payment && (o.topUps ?? []).some((p) => p.totalCents > 0);
/** Paid only by hand ("Paid another way"), no Square money anywhere on it:
    the one kind of payment the board may take back, because nothing moved. */
export const paidByHandOnly = (o: { payment?: { method: string; squarePaymentId?: string } | null; topUps?: { method: string; squarePaymentId?: string }[]; refunds?: { cents: number }[] }): boolean =>
  // Once part of it was given back, the mark is a record, not a slip: no undo.
  !!o.payment && !squareMoney(o) && !(o.refunds ?? []).length;
/** Refunds that answered a change to the ticket (a fee taken off, credit
    moved to another order): the ones that count against what was
    collected. A KEPT refund (store.ts OrderRefund.kept) is money given
    back while the ticket stands, a late delivery or a goodwill refund; it
    is not owed again, so the balance leaves it out. */
export const ticketRefundedCents = (o: { refunds?: { cents: number; kept?: boolean }[] }): number =>
  (o.refunds ?? []).reduce((s, r) => s + (r.kept ? 0 : r.cents), 0);
/** Credit moved from an order onto another one of the same customer: on
    its record as a refund with how "transfer", but never money given back.
    The rest of an order's refunds is what actually went back. */
export const movedCents = (o: { refunds?: { cents: number; how?: string }[] }): number =>
  (o.refunds ?? []).reduce((s, r) => s + (r.how === "transfer" ? r.cents : 0), 0);
export const givenBackCents = (o: { refunds?: { cents: number; how?: string }[] }): number => refundedCents(o) - movedCents(o);
/** By-hand money that is a paper check, and by-hand money that is credit
    moved from another order (not new money). */
export const isCheck = (p: { method: string; via?: string }) => p.method === "other" && p.via === "check";
export const isCredit = (p: { method: string; via?: string }) => p.method === "other" && p.via === "credit";
/** How a payment is named on a card, a ticket and a sheet. */
export const payWord = (p: { method: string; via?: string; checkNumber?: string; note?: string }): string =>
  isCheck(p) ? `check${p.checkNumber ? ` #${p.checkNumber}` : ""}` : isCredit(p) ? (p.note || "credit from another order").replace(/^Credit/, "credit") : p.method === "other" ? "another way" : p.method;
export const balanceCents = (o: { subtotal: number; payment?: Paid | null; topUps?: Paid[]; refunds?: { cents: number; kept?: boolean }[] }): number => {
  // What was collected, less what was already given back against the
  // ticket, against the ticket as it stands now.
  const sub = Math.round(o.subtotal * 100);
  // A KEPT REFUND IS NOT THE TICKET'S BUSINESS, either way (two reviews,
  // 2026-11-09 and -10). It is not owed again, and it does not soak up a
  // later change either: $20 back for a late delivery, then an item taken
  // off, and the item's money is still owed back. What caps the owed-back
  // side is what the shop still holds: nothing is ever owed back past
  // what was collected less everything that already went back, so refunds
  // can never total more than was paid. (The delivery fee is refunded by
  // taking it off the ticket, Refund.tsx, so it cannot be given back once
  // as a kept refund and again as a change.)
  const forward = sub - collectedCents(o) + ticketRefundedCents(o);
  const held = Math.max(0, collectedCents(o) - refundedCents(o));
  const due = forward >= 0 ? forward : Math.max(forward, -held) || 0;
  if (o.payment?.method !== "register" || due >= 0) return due;
  // A ring at the register (the webhook's record) is the register's own
  // business: a tip or a rounded-up ring is not money the shop owes back.
  // What IS owed back is the part the ticket lost since the ring (a fee
  // off, the customer picks up): the webhook keeps the ticket's total at
  // link time (ticketCents) for exactly this. A ring with no such record
  // owes nothing back, as before. A shortfall after an edit still shows.
  const lost = Math.max(0, (o.payment.ticketCents ?? sub) - sub) - ticketRefundedCents(o);
  // (`|| 0` turns the -0 of a clamped excess into 0, so it prints as $0.00.)
  return Math.max(due, -Math.max(0, lost)) || 0;
};

/** A ticket's money without its tax line: what the shop sold, as opposed
    to what it collected. The dashboard's sales figures use this. */
export const netOfTax = (o: { subtotal: number; lines: { name: string; qty: number; each: number }[] }): number =>
  Math.round((o.subtotal - o.lines.filter(isTaxLine).reduce((s, l) => s + l.each * l.qty, 0)) * 100) / 100;
/** THE FEE THE PAY ROUTE WILL APPEND, in dollars, to a delivery ticket that
    never carried a delivery line (zip on the sheet), or undefined when it
    will append nothing. One copy: the pay route charges by it, and the
    board, the dashboard and the accounts tab quote by it. */
export const zipFeeToAppend = (o: { fulfillment: string; zip: string; lines: { name: string }[] }): number | undefined =>
  o.fulfillment === "delivery" && !o.lines.some(isDeliveryLine) ? deliveryFeeFor(o.zip) : undefined;
/** WHAT TAKE-CARD WILL CHARGE NOW, in cents: the balance, plus the sheet
    fee the pay route appends to an unpaid delivery ticket with no
    delivery line yet; never below zero. One copy (2026-10-20: the board,
    the Accounts tab and the dashboard each had their own, and two of
    them disagreed on the screen). */
export const owedNowCents = (o: { subtotal: number; fulfillment: string; zip: string; lines: { name: string }[]; payment?: (Paid & { method?: string }) | null; topUps?: Paid[]; refunds?: { cents: number }[] }): number =>
  Math.max(0, balanceCents(o)) + zipFeeCentsToAppend(o);
/** The same fee in cents, and nothing once the order is paid (the pay
    route appended it then, or there was none): what the pay pane quotes
    as the delivery to add, and what owedNowCents adds. */
export const zipFeeCentsToAppend = (o: { fulfillment: string; zip: string; lines: { name: string }[]; payment?: unknown }): number =>
  o.payment ? 0 : Math.round((zipFeeToAppend(o) ?? 0) * 100);
/** The ticket as it stands once paid: the sheet fee appended as a Delivery
    line when the order never carried one, else the ticket as is. One copy
    of the arithmetic for the single and the group pay paths. */
export function ticketWithZipFee<L extends { slug: string | null; name: string; qty: number; each: number }>(o: {
  fulfillment: string;
  zip: string;
  lines: L[];
  subtotal: number;
}): { lines: L[]; subtotal: number; appended: boolean } {
  const fee = zipFeeToAppend(o);
  if (fee === undefined) return { lines: o.lines, subtotal: o.subtotal, appended: false };
  return {
    lines: [...o.lines, { slug: null, name: deliveryLineName(o.zip), qty: 1, each: fee } as L],
    subtotal: Math.round((o.subtotal + fee) * 100) / 100,
    appended: true,
  };
}

/**
 * WHICH PAPER AN ORDER PRINTS ON (Kevin's notes from the shop, 2026-10-12):
 * deliveries get the six-panel form; pickups get plain paper, unless the
 * pickup carries a card message, because then it needs the enclosure card
 * panel only the form has. Here, client-safe, so the board's banner and
 * the PDF route agree by construction.
 */
export type PrintLayout = "sheet" | "plain";
export const printLayoutFor = (o: { fulfillment: string; cardMessage: string }): PrintLayout =>
  o.fulfillment === "pickup" && !o.cardMessage.trim() ? "plain" : "sheet";
export const printPaperFor = (o: { fulfillment: string; cardMessage: string }): "forms" | "plain" =>
  printLayoutFor(o) === "sheet" ? "forms" : "plain";

/**
 * WHAT IS WAITING TO PRINT: a website order from the last three days that
 * nothing has printed and nobody canceled. One predicate for the queue
 * route, the board's banner and the helper's list, so the three can never
 * disagree about which orders are owed a sheet of paper.
 */
export const PRINT_WINDOW_MS = 3 * 86_400_000;
export const waitingToPrint = (
  o: { source: string; status: string; createdAt: number; printedAt?: number },
  now = Date.now(),
): boolean => o.source === "web" && !o.printedAt && o.status !== "canceled" && o.createdAt >= now - PRINT_WINDOW_MS;

export function normalizeVariety(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

/** yyyy-mm-dd on the device's own calendar (the todayISO rule: "today"
    means today in Marshall, where the device is). */
export const isoDate = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** The Monday of the week containing d, at local midnight. The shop thinks
    in truck weeks; every screen's "week" anchors here or two screens will
    cover different day spans. */
export function mondayOf(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7));
}

/** When a register sale happened, as epoch ms. */
export function saleInstantMs(paidAt: string, createdAt: number): number {
  const ms = Date.parse(paidAt);
  return Number.isFinite(ms) ? ms : createdAt;
}

type PurchaseLike = { kind: string; variety: string; stems: number; cost: number };

/** Blended cost per stem per variety: total paid over total stems, across
    every purchase handed in (the whole loaded history, per the policy). */
export function costPerStemMap(events: PurchaseLike[]): Map<string, number> {
  const paid = new Map<string, { cost: number; stems: number }>();
  for (const e of events) {
    if (e.kind !== "purchase") continue;
    const p = paid.get(e.variety) ?? { cost: 0, stems: 0 };
    p.cost += e.cost;
    p.stems += e.stems;
    paid.set(e.variety, p);
  }
  const out = new Map<string, number>();
  for (const [v, p] of paid) if (p.stems > 0) out.set(v, p.cost / p.stems);
  return out;
}

type TossLike = { variety: string; stems: number };

/** Tossed stems priced at the blended cost; stems with no purchase on
    record are counted as unpriced, never guessed at zero. */
export function shrinkTotals(tossed: TossLike[], costPerStem: Map<string, number>): { stems: number; cost: number; unpriced: number } {
  let stems = 0;
  let cost = 0;
  let unpriced = 0;
  for (const e of tossed) {
    stems += e.stems;
    const per = costPerStem.get(e.variety);
    if (per == null) unpriced += e.stems;
    else cost += per * e.stems;
  }
  return { stems, cost, unpriced };
}

type RecipeLike = { parts: { variety: string; stems: number }[] };

/**
 * Stem cost of ONE unit of a recipe, or null when the recipe is missing or
 * any part is unpriced: costed only when whole, never a partial sum passed
 * off as complete. One rule for the Inventory page's recipe book, its
 * margins, and the Dashboard's best-sellers table.
 */
export function recipeUnitCost(recipe: RecipeLike | undefined, costPerStem: Map<string, number>): number | null {
  if (!recipe) return null;
  let cost = 0;
  for (const part of recipe.parts) {
    const c = costPerStem.get(part.variety);
    if (c == null) return null;
    cost += c * part.stems;
  }
  return cost;
}
/** A ticket line. `parts` is present when the piece was PRICED BY STEMS at
    the counter (2026-10-12): then those stems are what it used, and they
    win over the slug's standard recipe in every rule below. */
type LineLike = { slug: string | null; qty: number; parts?: { variety: string; stems: number }[] };
type OrderLike = { status: string; date: string; lines: LineLike[] };
type SaleLike = { workroomOrderId?: string; lines: LineLike[] };

/** What a line is made of: its own stems when it was built by stems, else
    the slug's recipe, else nothing countable. */
function recipeFor(l: LineLike, recipeBySlug: Map<string, RecipeLike>): RecipeLike | undefined {
  if (l.parts && l.parts.length > 0) return { parts: l.parts };
  return l.slug ? recipeBySlug.get(l.slug) : undefined;
}

/**
 * Stems consumed, per variety, under the consumption policy above. The
 * callers own their windows (a week, a month, "the last 14 days") and pass
 * them as predicates; the RULE of what consumes and what cannot be counted
 * lives only here.
 */
export function consumption(opts: {
  orders: OrderLike[];
  sales: SaleLike[];
  recipeBySlug: Map<string, RecipeLike>;
  /** Whether an order's requested date is in the caller's window. */
  orderInWindow: (dateISO: string) => boolean;
  /** Whether a sale is in the caller's window (window by saleInstantMs). */
  saleInWindow: (s: SaleLike) => boolean;
}): { made: Map<string, number>; madeTotal: number; unrecipedLines: number; customSales: number } {
  const made = new Map<string, number>();
  let madeTotal = 0;
  let unrecipedLines = 0;
  let customSales = 0;

  const consume = (l: LineLike) => {
    const recipe = recipeFor(l, opts.recipeBySlug);
    if (!recipe) {
      unrecipedLines += 1;
      return;
    }
    for (const part of recipe.parts) {
      made.set(part.variety, (made.get(part.variety) ?? 0) + part.stems * l.qty);
      madeTotal += part.stems * l.qty;
    }
  };

  for (const o of opts.orders) {
    // made, out, or done: the stems left the cooler when the arrangement
    // was made. A new or confirmed order has not touched it yet.
    if (o.status !== "made" && o.status !== "out" && o.status !== "done") continue;
    if (!opts.orderInWindow(o.date)) continue;
    for (const l of o.lines) consume(l);
  }
  for (const s of opts.sales) {
    if (s.workroomOrderId) continue;
    if (!opts.saleInWindow(s)) continue;
    if (s.lines.length === 0) customSales += 1;
    for (const l of s.lines) consume(l);
  }

  return { made, madeTotal, unrecipedLines, customSales };
}

/* ------------------------------------------------------------------ */
/*                        LOT COSTING (FIFO)                            */
/* ------------------------------------------------------------------ */

/**
 * THE COST OF A STEM IS THE INVOICE IT CAME OFF, NOT AN AVERAGE.
 *
 * Kevin's example (2026-09-01) broke the blended average: week 1 buys 15
 * roses at price A and sells 14; week 2 buys 15 at price B, sells 1 and
 * tosses 15. The average priced those 15 tossed stems at the midpoint of A
 * and B, though 14 of them were week-2 roses at B, and one holiday buy
 * would have repriced every toss for a year.
 *
 * So each buy is a LOT (stems, what was paid, the day). Tosses and made
 * arrangements draw stems from the OLDEST lot with stems left, which is
 * how the cooler actually empties: the older stems die or get used first.
 * A toss's dollars are the sum of the lot prices it drew; a sold
 * arrangement's stem cost is what its recipe drew when it was made. When
 * the lots run dry (a toss before any buy was logged, more sold than
 * bought) the excess stems are UNPRICED and counted as such, never guessed.
 *
 * Time order: events are walked by day, purchases before consumption on
 * the same day, then by the moment they were recorded. A board order
 * consumes on its requested date (the consumption policy above); a
 * register sale on its instant.
 *
 * Two derived prices come out of the walk for the screens that need a
 * number before a sale happens: lastUnitCost (the most recent invoice,
 * the right basis for a quote and for a new buy's one-tap fill) and
 * currentUnitCost (what the stems on hand cost, blended over the open lots
 * only; falls back to lastUnitCost when nothing is on hand), which prices
 * the recipe book's "what would this cost to make now".
 */

type LotEventLike = { id: string; kind: string; date: string; variety: string; stems: number; cost: number; createdAt: number };
type LotOrderLike = { id: string; status: string; date: string; lines: LineLike[] };
type LotSaleLike = { id: string; paidAt: string; createdAt: number; workroomOrderId?: string; lines: LineLike[] };

/** The stem cost of one sold line, realized when it was made. */
export type SoldCost = {
  source: "order" | "sale";
  /** The order or sale id. */
  id: string;
  /** Null for a custom piece built by stems: costed, but keyed to no product. */
  slug: string | null;
  qty: number;
  /** Dollars drawn from lots. */
  cost: number;
  /** Stems the lots could not cover. */
  unpriced: number;
  day: string;
};

export type LotCosting = {
  /** By shrink event id: what the tossed stems had cost, and how many had no lot to draw from. */
  shrink: Map<string, { cost: number; unpriced: number }>;
  /** One entry per made order line / item-rung sale line with a recipe. */
  sold: SoldCost[];
  /** Open lots per variety: stems still on hand, what they cost, the oldest lot's day. */
  onHand: Map<string, { stems: number; cost: number; oldest: string | null }>;
  /** Most recent invoice price per stem, per variety. */
  lastUnitCost: Map<string, number>;
  /** Blended price of the open lots, else the last invoice price. */
  currentUnitCost: Map<string, number>;
};

type Lot = { day: string; left: number; unitCost: number };

export function lotCosting(opts: {
  events: LotEventLike[];
  orders: LotOrderLike[];
  sales: LotSaleLike[];
  recipeBySlug: Map<string, RecipeLike>;
}): LotCosting {
  type Step = { day: string; phase: 0 | 1; ms: number; run: () => void };
  const steps: Step[] = [];
  const lots = new Map<string, { list: Lot[]; head: number }>();
  const queue = (v: string) => {
    let q = lots.get(v);
    if (!q) lots.set(v, (q = { list: [], head: 0 }));
    return q;
  };

  /** Draw n stems of a variety from its oldest open lots. */
  const draw = (variety: string, n: number): { cost: number; unpriced: number } => {
    const q = queue(variety);
    let cost = 0;
    while (n > 0 && q.head < q.list.length) {
      const lot = q.list[q.head];
      const take = Math.min(lot.left, n);
      cost += take * lot.unitCost;
      lot.left -= take;
      n -= take;
      if (lot.left === 0) q.head += 1;
    }
    return { cost, unpriced: n };
  };

  const shrink = new Map<string, { cost: number; unpriced: number }>();
  const sold: SoldCost[] = [];
  const lastUnitCost = new Map<string, number>();
  const lastSeen = new Map<string, { day: string; ms: number }>();

  for (const e of opts.events) {
    if (e.kind === "purchase") {
      if (!(e.stems > 0)) continue;
      steps.push({
        day: e.date, phase: 0, ms: e.createdAt,
        run: () => {
          queue(e.variety).list.push({ day: e.date, left: e.stems, unitCost: e.cost / e.stems });
          const seen = lastSeen.get(e.variety);
          if (!seen || e.date > seen.day || (e.date === seen.day && e.createdAt >= seen.ms)) {
            lastSeen.set(e.variety, { day: e.date, ms: e.createdAt });
            lastUnitCost.set(e.variety, e.cost / e.stems);
          }
        },
      });
    } else if (e.kind === "shrink") {
      steps.push({ day: e.date, phase: 1, ms: e.createdAt, run: () => shrink.set(e.id, draw(e.variety, e.stems)) });
    }
  }

  const consumeLines = (source: "order" | "sale", id: string, day: string, lines: LineLike[]) => {
    for (const l of lines) {
      const recipe = recipeFor(l, opts.recipeBySlug);
      if (!recipe) continue;
      let cost = 0;
      let unpriced = 0;
      for (const part of recipe.parts) {
        const d = draw(part.variety, part.stems * l.qty);
        cost += d.cost;
        unpriced += d.unpriced;
      }
      sold.push({ source, id, slug: l.slug, qty: l.qty, cost, unpriced, day });
    }
  };

  for (const o of opts.orders) {
    if (o.status !== "made" && o.status !== "out" && o.status !== "done") continue;
    const ms = new Date(o.date + "T12:00:00").getTime();
    steps.push({ day: o.date, phase: 1, ms, run: () => consumeLines("order", o.id, o.date, o.lines) });
  }
  for (const s of opts.sales) {
    if (s.workroomOrderId || s.lines.length === 0) continue;
    const ms = saleInstantMs(s.paidAt, s.createdAt);
    const day = isoDate(new Date(ms));
    steps.push({ day, phase: 1, ms, run: () => consumeLines("sale", s.id, day, s.lines) });
  }

  steps.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.phase - b.phase || a.ms - b.ms));
  for (const s of steps) s.run();

  const onHand = new Map<string, { stems: number; cost: number; oldest: string | null }>();
  const currentUnitCost = new Map<string, number>();
  for (const [variety, q] of lots) {
    let stems = 0;
    let cost = 0;
    let oldest: string | null = null;
    for (let i = q.head; i < q.list.length; i++) {
      const lot = q.list[i];
      if (lot.left <= 0) continue;
      if (oldest === null) oldest = lot.day;
      stems += lot.left;
      cost += lot.left * lot.unitCost;
    }
    onHand.set(variety, { stems, cost, oldest });
    const last = lastUnitCost.get(variety);
    if (stems > 0) currentUnitCost.set(variety, cost / stems);
    else if (last != null) currentUnitCost.set(variety, last);
  }

  return { shrink, sold, onHand, lastUnitCost, currentUnitCost };
}

/** The most recent invoice price per stem, per variety: what a quote or a
    new buy should start from. The lot walk with nothing consumed. */
export function lastUnitCostMap(events: LotEventLike[]): Map<string, number> {
  return lotCosting({ events, orders: [], sales: [], recipeBySlug: new Map() }).lastUnitCost;
}

/**
 * WHICH PAYMENTS MAY BE TAKEN BACK as recorded by mistake (2026-11-13), and
 * the order without one. Only money the counter only SAID it took: cash
 * recorded at the board, a check, a by-hand mark. Never a card or a
 * register ring (that money is real and is refunded in Square), never
 * credit moved from another order (its other half lives there), and not
 * on an order that has given anything back (the refunds were measured
 * against what was paid). The client lists with the first; the store
 * writes with the second; one rule for both.
 */
type TakeBackable = {
  payment?: { at: number; method: string; via?: string; rung?: boolean; totalCents: number; refundedAt?: number } | null;
  topUps?: { at: number; method: string; via?: string; rung?: boolean; totalCents: number }[];
  refunds?: unknown[];
  voided?: unknown;
  status?: string;
};
/** Credit moved from another order is on this one. The board's Undo mark
    is refused then (orders route, unmarkPaid), so Take back is offered in
    its place, for the check or mark beside the credit. */
export const creditOn = (o: { payment?: { via?: string } | null; topUps?: { via?: string }[] }): boolean =>
  [o.payment, ...(o.topUps ?? [])].some((q) => q?.via === "credit");
export function takeBackablePayments<O extends TakeBackable>(o: O): NonNullable<O["payment"]>[] {
  // A canceled order's money goes back through a refund (Refunded in
  // Square, Mark refunded), which tells the customer and dates it.
  if (o.voided || o.status === "canceled" || !o.payment || o.payment.refundedAt || (o.refunds ?? []).length) return [];
  return [o.payment, ...(o.topUps ?? [])].filter(
    (p): p is NonNullable<O["payment"]> => !!p && (p.method === "cash" || p.method === "other") && p.via !== "credit" && !p.rung && p.totalCents > 0,
  );
}
export function takeBackPayment<O extends TakeBackable & { reversedPayments?: unknown[] }>(
  o: O,
  match: { at: number; method: string; totalCents: number },
  mark: { at: number; by: string; note: string },
): O | null {
  const same = (p: { at: number; method: string; totalCents: number }) => p.at === match.at && p.method === match.method && p.totalCents === match.totalCents;
  const target = takeBackablePayments(o).find(same);
  if (!target) return null;
  const all = [o.payment!, ...(o.topUps ?? [])];
  const i = all.findIndex(same);
  const left = all.filter((_, k) => k !== i);
  const next = { ...o, reversedPayments: [...(o.reversedPayments ?? []), { ...target, reversed: mark }] } as O;
  // The first payment left becomes the payment, so "paid" still means it.
  // Not a register ring when anything else is left: a ring as the payment
  // brings in the register's own balance rule (balanceCents) and moves the
  // order's paid date, which a top-up ring never did.
  if (left.length) {
    const h = Math.max(0, left.findIndex((p) => p.method !== "register"));
    const rest = left.filter((_, k) => k !== h);
    (next as TakeBackable).payment = left[h];
    if (rest.length) (next as TakeBackable).topUps = rest;
    else delete (next as TakeBackable).topUps;
  } else {
    delete (next as TakeBackable).payment;
    delete (next as TakeBackable).topUps;
  }
  return next;
}
