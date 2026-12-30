import "server-only";
import { balanceCents, refundableCents, takeBackPayment } from "./derive";
import { planTie, planUntie, type TiePlan, type UntiePlan } from "./register-tie";
import { REPORT_PAGE_BYTES, toReportOrder, toReportSale, type ReportOrder, type ReportSale } from "./report-rows";
import type { Category, Product } from "@/lib/catalog";
import type { PricedOrder } from "@/lib/intake";

/**
 * Workroom storage: orders, stem events, recipes.
 *
 * Ported from pjs/lib/ordering/store.js, the diverged (newest) copy of the
 * kitchen system per glaze/catalog/apps.md. The two-backend shape, the
 * jsonb-blob decision and the self-creating tables are all its; what changed is
 * the domain: a florist's workroom keeps orders, stem purchases, shrink, and
 * per-product recipes instead of tickets and 86 boards.
 *
 * Two backends behind one interface:
 *
 *   postgres   when DATABASE_URL (or POSTGRES_URL) is set. One click in Vercel:
 *              project > Storage > Create Database > Neon, free tier — part of
 *              the hosting the client already has, so it does not break the
 *              "nothing rented" rule. Tables create themselves on first use.
 *
 *   memory     fallback so local dev and the build need nothing. On deployed
 *              serverless this only holds within one warm lambda, so the board
 *              can MISS entries that landed elsewhere. The workroom shows a
 *              plain warning when it is on memory, same as the pjs kitchen
 *              screen: a demo that half-works silently is worse than one that
 *              says what is wrong.
 *
 * Everything is one jsonb column keyed by id. The board always wants the whole
 * row, nothing queries inside the blob, and a schema this young will change
 * shape. Normalize when something needs to query it, not before (pjs's words;
 * still true).
 */

/**
 * "out" exists for DELIVERY orders only: made -> out (on the truck) -> done.
 * A pickup goes made -> done when it leaves the counter; there is no van to
 * track. The board enforces which button shows; the store just holds the word.
 */
/** "hold" (Katy, 2026-10-12): written up but parked. Everything typed,
    nothing promised: not on the make list, not chargeable, editable, until
    someone finishes it and releases it to confirmed. */
/** Why a delivered note did not go: no address anywhere; the account's
    address could not be read; the shop's email is not set up; the mailbox
    refused the send. Each is said in its own words on the board. */
export type DeliveredWhy = "none" | "lookup" | "mail-off" | "refused";

/** One payment receipt as it went; see WorkroomOrder.paymentReceipts. */
export type PaymentReceipt = { at: number; for: string; cents: number; to: string; via?: "order" | "account"; tried?: string; why?: DeliveredWhy; pending?: true };

export type OrderStatus = "hold" | "new" | "confirmed" | "made" | "out" | "done" | "canceled";

export type WorkroomLine = {
  /** Catalog slug when the line came from the shop's catalog; null for a custom item. */
  slug: string | null;
  name: string;
  qty: number;
  each: number; // dollars
  /** The stems this piece was PRICED FROM at the counter (Katy, 2026-10-06:
      "select rose x 3 and that = the price"), when it was built by stems
      rather than taken at the catalog price. Each is then the sum of stems
      times her per-stem retail from the stem library, computed server-side
      at write time and kept here as the record of what was promised. */
  parts?: { variety: string; stems: number }[];
  /** A custom line the counter marked as food (untaxed; derive.ts
      isFoodLine). Catalog food needs no mark: it is known by slug. */
  food?: boolean;
};

/**
 * How an order's money got settled. Set by /api/workroom/pay when the shop
 * takes the card or records cash from the order card, or by the Square
 * webhook when a register ring is recognized as belonging to a board order
 * (reference id from our own API payments, or a DV number typed into the
 * ring's note). Absent means unpaid, which every order historically was,
 * so old rows need no migration.
 */
/** Part of a payment given back (derive.ts refundedCents). `how` is where
    it came back from: Square's dashboard, or the till by hand; the
    dashboard nets the by-hand kind out of the by-hand money taken. */
/** `how`: "square" is Square's dashboard; "hand" is cash out of the till;
    "check" is a check the shop wrote; "transfer" is credit moved onto
    another order of the same customer (no money left the shop).
    `kept` (Katy, 2026-11-09: "full or partial or even refunding delivery
    ... she wants to do it for her workroom for her books") marks money
    given back WHILE THE TICKET STANDS as written: a late delivery, a
    goodwill refund. It is not owed again (derive.ts balanceCents). */
export type OrderRefund = { at: number; cents: number; how: "square" | "hand" | "check" | "transfer"; note: string; kept?: boolean };
export type OrderPayment = {
  at: number;
  /** "other" is the by-hand mark for money that moved outside the board (a
      check, an account, an unlinked register ring); its squarePaymentId is
      empty because there is no Square payment to point at. */
  method: "card" | "cash" | "register" | "other";
  /** WHAT KIND OF BY-HAND MONEY (Katy, 2026-11-09: "they need to be able
      to take checks", and "apply an overage to another order of theirs").
      Only ever set on an "other" payment, so every rule that asks whether
      Square holds the money keeps its one test. "check" is a paper check
      (its number beside it); "credit" is an overpayment moved here from
      another order of the same customer, which is not new money and is
      left out of every money-in figure. */
  /** "ach" (Katy, 2026-12-21: "Tribute is paid to us through ACH as well as
      Schuler's and a few others") is a direct deposit: money that came
      straight into the bank. She had been recording these as cash, which
      rings a cash sale and puts the money in the drawer count. */
  via?: "check" | "credit" | "ach";
  /** Cash rung on the Square register and matched to the order by the DV
      number in its note (the webhook): real money in the drawer, never
      taken back as recorded by mistake. */
  rung?: boolean;
  /** A register sale tied to the order by hand (register-tie.ts, Katy
      2026-12-29), not by the webhook: a person made the link, so a
      person may undo it. Square holds the money either way. */
  tied?: boolean;
  checkNumber?: string;
  /** For a credit: where it came from ("Credit from order DV-..."). */
  note?: string;
  squarePaymentId: string;
  totalCents: number;
  /** The ticket's total, in cents, when a register ring was linked to the
      order (the webhook writes it). derive.ts balanceCents owes back only
      what the ticket has lost since, never the ring's own excess (a tip). */
  ticketCents?: number;
  /** The customer-paid fee line included in totalCents (the Convenience
      fee on web orders, the shop's card fee at the board); 0 on cash. */
  feeCents: number;
  /** Set when the shop attests the Square refund happened (canceled paid
      orders). The workroom cannot see refunds itself and does not
      pretend to; this is the human mark that clears the money-to-return
      section. */
  refundedAt?: number;
};

/** A PAYMENT TAKEN BACK as recorded by mistake (Katy, 2026-11-13: cash
    recorded for the whole of an account invoice that nobody paid). It
    leaves payment and topUps, so every money rule, sheet and guard stops
    counting it, and is kept here with who took it back and when, so the
    order still shows what happened. A Square cash sale behind it stays in
    Square until it is refunded there; the webhook knows its id and does
    not put it back. */
export type ReversedPayment = OrderPayment & { reversed: { at: number; by: string; note: string } };

/** `state` came with the sender's address rule (Katy, 2026-12-21); rows
    written before it have none. */
export type BillTo = { street: string; town: string; state?: string; zip: string };

/**
 * THE DRAWER AT CLOSING (Katy, 2026-11-09: "cash we're putting in,
 * balancing drawer at end of day"). One row per day: the float the drawer
 * opened with, cash added or taken out during the day that was not a sale,
 * and what was counted at close. The day sheet sets these beside the cash
 * it derived from the orders and says over or short.
 */
export type DrawerCount = {
  day: string; // yyyy-mm-dd
  openingCents: number;
  addedCents: number;
  removedCents: number;
  /** null until someone counts. */
  countedCents: number | null;
  /** What stays in the drawer for the next day (2026-11-10): the rest of
      the count is the cash to bank, and this is the next day's opening
      float. Absent or null when nobody said. */
  leftCents?: number | null;
  note: string;
  by: string;
  at: number;
};

/** Who took an order off the books as written up twice, and when. */
export type VoidMark = { at: number; by: string };

export type WorkroomOrder = {
  id: string;
  /** The same DV- number the email ticket carries, so a phone call about
      "order DV-0823-1187" finds the same thing in both places. */
  number: string;
  source: "web" | "phone";
  status: OrderStatus;
  name: string;
  phone: string;
  email: string;
  fulfillment: "delivery" | "pickup";
  recipient: string;
  /** The recipient's own phone, for the driver and for a "nobody home"
      call (Kevin, 2026-10-14). Optional; delivery orders only. */
  recipientPhone?: string;
  /** The business, school, church or funeral home at the delivery address
      (Kevin, 2026-10-14: "an optional company name line above the
      address"). Printed above the street; the driver reads it first. */
  company?: string;
  /** THE BUSINESS THAT IS ORDERING (Kevin, 2026-10-14: Kempf funeral home
      orders on behalf of a family). The customer's own company, as against
      `company`, which is the place at the delivery address. Shown with the
      name on the card, the ticket and the Accounts tab; a business's
      orders group under it there. Optional; most orders have none. */
  business?: string;
  street: string;
  town: string;
  zip: string;
  /** HH:MM, 24-hour, when it is needed by on that date (Kevin, 2026-10-14:
      "an optional time needed by next to the date"). Empty when nobody
      said. The board sorts a day's orders by it; the ticket prints it. */
  neededBy?: string;
  /** yyyy-mm-dd, the requested date. The board buckets on this, not createdAt:
      a wedding ordered in June belongs on September's board. */
  date: string;
  occasion: string;
  cardMessage: string;
  notes: string;
  lines: WorkroomLine[];
  subtotal: number;
  createdAt: number;
  payment?: OrderPayment | null;
  /** ORDERS PLACED TOGETHER, ONE CARD (Kevin, 2026-10-14: a hospital calls
      with five deliveries on one card). Every order written up through
      "Add another order for this customer" carries the first order's id
      here; the board offers to take one payment for all of them. */
  batchId?: string;
  /** Payments taken after the first, when an edit raised a paid ticket's
      total (Kevin, 2026-10-14). derive.ts sums them; the first payment
      stays what it was. */
  topUps?: OrderPayment[];
  /** PART OF A PAYMENT GIVEN BACK (Katy, 2026-10-15: "refund a delivery
      off of an order, sometimes people decide to pick up instead"). The
      shop refunds from the Square dashboard and marks it here, so the
      board's balance matches Square. derive.ts adds these back into the
      balance; a whole-order refund is still payment.refundedAt. */
  refunds?: OrderRefund[];
  /** The status the order held when it was canceled, so Uncancel can put
      it back where it was (Katy, 2026-10-06 meeting) instead of guessing. */
  canceledFrom?: OrderStatus;
  /** Initials of whoever made it, asked for at the Made tap (same meeting:
      "to see who made it"). Free text, short, uppercased on the way in. */
  madeBy?: string;
  /** Initials of whoever took the order at the counter or on the phone,
      required at write-up (Katy, 2026-10-14: "in case something is wrong
      or they need to go back and ask the person questions"). Two or three
      letters, uppercased on the way in. Web orders have none. */
  takenBy?: string;
  /** HOUSE ACCOUNT (Katy, 2026-10-14): billed, not paid at the counter.
      Lives in the owed list and on the Accounts tab until "Paid another
      way" (or a card) settles it. */
  account?: boolean;
  /** No sales tax line: a school, a church, a reseller with a certificate.
      Ticked by the counter; the route then writes no tax line. */
  taxExempt?: boolean;
  /** The customer's tax-exempt number, asked for when the box is ticked
      (Kevin, 2026-10-14); kept with the order and printed on the ticket
      so the exemption can be shown later. Optional: the counter may not
      have it to hand, and the sale still happens. */
  taxId?: string;
  /** THROUGH A THIRD PARTY (Katy, 2026-10-20: Tribute's orders "do not
      include tax because they charge that to their customers"). No tax
      line, like exempt, but said as what it is on the card and the
      ticket, so the real exemptions can be told apart. */
  thirdParty?: boolean;
  /** THE CUSTOMER'S OWN PURCHASE ORDER NUMBER (Katy, 2026-11-09: "Tribute
      orders / FireKeepers need to be able to add a PO number, next to
      account and tax"). Printed on the ticket, the invoice and the
      statement, because their payables desk matches on it. */
  poNumber?: string;
  /** THE DELIVERED NOTE, as it went (Katy, 2026-11-19: "make sure that
      once an order is on account, when it is delivered it sends an email
      to the sender"). Written when a delivery order is marked done: when,
      and the address the note went to. An empty `to` means none went, so
      the finished row can say so instead of staying quiet: with `tried`,
      there was an address and the send failed; without it, there was no
      email on the order or on its account. `via` is "account" when the
      order had no email of its own and the note went to the email on file
      for its account. */
  deliveredNote?: { at: number; to: string; via?: "order" | "account"; tried?: string; why?: DeliveredWhy };
  /** THE PAYMENT RECEIPTS, as they went (Katy, 2026-12-01: "when we get a
      payment on account, when it's paid it sends them an email with the
      invoice marked paid"; then the same day, for any order with an
      email). One per payment receipted, plus one per send again. `for` names the payment (lib/workroom/payment-receipt.ts
      paymentKey); an empty `to` means none went, `why` says why. */
  paymentReceipts?: PaymentReceipt[];
  /** WHERE THE BILL GOES (Katy, 2026-11-09: "need to add billing address
      for customer"), when it is not where the flowers go. Printed on the
      invoice; a returning customer's next write-up starts with it.
      THE SENDER'S ADDRESS since 2026-12-21 (Katy: "We need that due to
      charge backs from credit card fraud. Can you make that a mandatory
      field"): asked on every write-up, and kept from the card billing
      address on a website order. */
  billTo?: BillTo;
  /** When the counter's print helper printed it (web orders). Server-side
      so a restart or a second machine never prints it twice. */
  printedAt?: number;
  /** A QUICK SALE (Kevin, 2026-10-14: "someone walks in and just
      purchases something small"): rung up from the board's Quick sale
      panel with items and initials only. Written as a done pickup for
      "Walk-in" dated today, then paid on the spot; the flag is so the
      board and the finished list can call it what it is. */
  quick?: boolean;
  /** WRITTEN UP TWICE (Katy, 2026-11-02: "is there a way to delete a
      duplicate order after it's put on account?"). Not a cancel: the
      customer called nothing off, the counter typed one order twice. A
      removed order leaves every screen (board, Accounts, statements,
      reports, contacts) and stays in the database, listed on the owner's
      dashboard with who removed it, where Put it back undoes it. Its
      number stays retired. Only an unpaid order the shop wrote up can be
      removed; a web order or one with money on it keeps the cancel path. */
  voided?: VoidMark | null;
  /** Payments taken back as recorded by mistake (ReversedPayment). */
  reversedPayments?: ReversedPayment[];
  /* ---- THE DRIVER'S LIST (Katy, 2026-12-21: "Love the next builds",
     the first of them a delivery list for the driver). Four small keys,
     delivery orders only. ---- */
  /** Where the delivery address sits on the map, kept so the list does
      not ask the address finder again on every look. `key` is the
      address it was found for (route-order.ts geoKey); an edit to the
      address stops matching and it is looked up again. No lat and lng:
      the finder does not know that address. */
  geo?: { key: string; lat?: number; lng?: number };
  /** A PLACE IN THE ROUTE SET BY HAND, and the day's list it was set on.
      The list suggests an order; when someone moves a stop, every stop
      on that day's list gets its place here and keeps it. It counts only
      on that day: a stop carried over late starts the next day in the
      suggested order again. Null when someone went back to the
      suggested order. */
  route?: { day: string; pos: number } | null;
  /** HOW IT WAS LEFT, said at the Delivered tap on the driver's list:
      handed to someone, left at the door, left at a front desk, and a
      few words when there is something to say ("with the neighbor at
      412"). The answer to "where are my flowers" a week later. Null
      after a delivery marked by mistake is put back out. */
  dropOff?: { at: number; how: "hand" | "door" | "desk"; note?: string } | null;
  /** TRIES THAT DID NOT DELIVER: nobody home, a locked lobby. Each with
      its time and what happened. The order stays where it was. */
  attempts?: { at: number; note: string }[];
};

export type StemEvent = {
  id: string;
  kind: "purchase" | "shrink";
  /** yyyy-mm-dd, the day it happened, typed by the shop; not createdAt,
      because Monday's toss gets logged Tuesday morning. */
  date: string;
  /** Normalized lowercase. Matching purchases to recipes to shrink happens on
      this string, so "Roses" and "roses" must be the same variety. */
  variety: string;
  stems: number;
  /** Dollars, whole purchase. 0 on shrink: a tossed stem's cost comes from
      what was PAID for that variety, never typed twice. */
  cost: number;
  /** Shrink only: wilted | damaged | overbought | event fell through | other. */
  reason: string;
  createdAt: number;
};

export type Recipe = {
  /** Catalog product slug. Keyed on slug, never name: three products share the
      name "Designer's Choice" (README trap list). */
  slug: string;
  parts: { variety: string; stems: number }[];
};

/**
 * A quote: the owner's sharpest ask, in her words — "a model to input flowers
 * and stem count to accurately produce a quote", with weddings and funerals
 * as different models.
 *
 * THE PRICING MODEL IS PROVISIONAL, on purpose. flowers × markup, plus labor
 * as a percentage of the flower retail, plus hardgoods at typed retail, plus
 * delivery/setup flat. Defaults: markup ×3, labor 25% — industry-common
 * numbers standing in until her real wedding spreadsheet and funeral
 * worksheet arrive after the meeting. Every number is a dial she can turn
 * per quote; nothing is hardcoded into the math.
 */
export type QuotePart = { variety: string; stems: number };
export type QuotePiece = {
  id: string;
  name: string;
  qty: number;
  /** Vase, foam, ribbon, easel — typed at retail, per piece. */
  hardgoods: number;
  parts: QuotePart[];
  /**
   * A retail price set DIRECTLY, which flips the arithmetic for this piece:
   * instead of stems deciding the price, the price decides how much flower
   * the designer has to work with. This is how funeral work is actually
   * sold — "a standing spray at $225" across a counter, stems figured out in
   * the workroom afterwards. Absent or 0 means price it forward from stems,
   * which is how weddings are quoted.
   */
  price?: number;
  /** "Beloved Mother", "Grandma". The ribbon is not the card message and the
      family says it out loud at the counter, so it belongs on the piece. */
  ribbon?: string;
  /** Which family or group is paying for this piece. One service routinely
      splits across several payers, and the ticket has to say which. */
  from?: string;
  /** Who carries or wears it (weddings: "the bride", "mother of the groom").
      The wedding-side twin of `from`; the print shows it under the piece. */
  forWhom?: string;
};
export type Quote = {
  id: string;
  kind: "wedding" | "funeral";
  status: "draft" | "sent" | "accepted" | "declined";
  /** "web" when the quote was seeded by a site inquiry rather than typed
      in the builder; absent on shop-made quotes and every older row. The
      workroom's Quotes tab badge counts web quotes with no seenAt. */
  source?: "web";
  /** When somebody in the shop first laid eyes on a web-seeded quote (the
      Quotes list marks its visible ones on load). Absent = unseen. */
  seenAt?: number;
  /** Put away, never deleted (Katy, 2026-10-06: "do we ever archive funeral
      quotes? want to keep the quotes"). An archived quote leaves the list
      until "Show archived", and comes back with one tap. */
  archivedAt?: number;
  clientName: string;
  phone: string;
  email: string;
  eventDate: string; // yyyy-mm-dd or ""
  venue: string;
  notes: string;
  /* ---- funeral only. A service is a DEADLINE, not a date: flowers are
     expected about an hour before the family arrives, and an early or Sunday
     service means delivering the day before. A date field alone cannot say
     that, so the time fields are first-class. ---- */
  deceased?: string;
  serviceTime?: string; // HH:MM
  viewingTime?: string; // HH:MM
  /** Open casket takes a half-couch spray, closed takes full couch, cremation
      takes neither. It is the first question that changes the piece. */
  casket?: "open" | "closed" | "cremation" | "";
  /** What the family said they can spend. Funerals are quoted DOWN to a
      number the family names; weddings are built UP from a wish list. */
  budgetTarget?: number;
  /** The quote's own price list, per stem. Prefilled from workroom purchase
      history where known, editable per quote: event flowers are often
      special-ordered at prices the everyday cooler never sees. */
  flowers: { variety: string; costPerStem: number }[];
  pieces: QuotePiece[];
  markup: number;
  laborPct: number;
  /** Sales tax percent on piece money (2026-09-02, from her wedding sheet:
      6 for weddings, 0 for funerals). Absent on older rows means 0, so a
      quote already sent never reprices itself. */
  taxPct?: number;
  delivery: number;
  setup: number;
  createdAt: number;
  updatedAt: number;
};

/**
 * A completed sale rung on the shop's Square register, delivered by webhook.
 * One row per Square payment id, so a redelivered webhook overwrites rather
 * than duplicates. Lines carry our catalog slug where the register item was
 * one of ours (matched by SKU at ingest); null means an item we do not
 * manage, which still counts as revenue but cannot decrement a recipe.
 */
/** The keys only payment paths write, and the three the driver's list
    writes (how a delivery was left, the tries, a hand-set place on the
    route). An edit (replaceOrder) keeps them as the row holds them, so a
    form that was open while the driver tapped does not put the old ones
    back. */
const MONEY_KEYS = ["payment", "topUps", "refunds", "reversedPayments", "deliveredNote", "paymentReceipts", "dropOff", "attempts", "route"] as const;

export type SquareSaleLine = {
  slug: string | null;
  name: string;
  qty: number;
  eachCents: number;
  totalCents: number;
};

/**
 * A WEBSITE ORDER KEPT ASIDE WHILE ITS CARD IS CHARGED (2026-12-23).
 *
 * Until then a card order from the website existed only in the request
 * that carried it. When Square took the money and its answer was lost on
 * the way back, the customer had paid and the shop had nothing: no board
 * row, no ticket email, only a sale in Square with nothing behind it.
 *
 * So the order is written here BEFORE Square is asked for money, in a
 * table of its own that no workroom screen, report or list reads. It is
 * not an order yet and the board cannot show it. It goes onto the board,
 * once, when a payment for it is proven: by Square's answer, by Square's
 * notice (the webhook), or by asking Square on the customer's next try
 * (lib/web-held.ts). A card that was turned down closes its row, which
 * never reaches the board.
 */
export type HeldWebOrder = {
  /** The board id the order will have. It rides to Square as the
      reference id, which is how Square's notice finds this row. */
  id: string;
  /** A hash of the payment key (the browser's attempt id and what is being
      bought; api/order/route.ts). The customer's next try carries the same
      key and finds the first try's order by it. */
  key: string;
  createdAt: number;
  /** The order as priced, whole. The board row and both emails are written
      from this, whoever confirms it. */
  priced: PricedOrder;
  /** What the card is charged for (items, tax, delivery), as Square is
      told it. A second try sends Square exactly these again. */
  chargeLines: { name: string; qty: number; each: number }[];
  /** The delivery part of the charge, in cents; 0 on a pickup. */
  deliveryCents: number;
  /** The Convenience fee in the charge, in cents. */
  feeCents: number;
  /** What the card is asked for: the lines and the fee. */
  totalCents: number;
  /** Square's own order id, written just before a payment is sent, so the
      payment can be looked for later. Absent means no payment was ever
      sent for this row. */
  squareOrderId?: string;
  /** When the payment still being waited for was sent to Square: the last
      one sent, unless that one is known to have made no payment (Square
      refused it), and then the one before it. */
  sentAt?: number;
  /** Which request is working on this order now, and since when. One
      request of an attempt at a time: a second press that arrives while
      the first is still with Square waits its turn, so the two cannot
      act on each other's stale reading of this row. A turn held longer
      than a request can live is taken to be abandoned. */
  turn?: { by: string; at: number };
  /** Set when the attempt is known to have charged nothing (the card was
      turned down, or its payment never arrived). The customer was told
      "not charged" and the cart has started a new attempt; if this one
      comes again it gets the same answer, and no payment is sent for it. */
  closed?: number;
  /** Set once the order is on the board. `totalCents` is what Square
      took (absent on the first rows written, which read `totalCents`
      above). */
  confirmed?: { at: number; paymentId: string; receiptUrl: string; totalCents?: number };
  /** The shop's ticket and the customer's copy: when someone took the job
      of sending them, and whether the ticket went. One taker at a time,
      so two confirmations of one order send one pair of emails. A taker
      that has said nothing for ten minutes is taken to have stopped. */
  mail?: { at: number; sent: boolean };
};

export type SquareSale = {
  /** Square's payment id. THE dedupe key: webhooks redeliver on any 5xx. */
  id: string;
  /** Set when this sale is a board order's money (matched by reference id
      or by a DV number in the ring's note). Inventory skips linked sales:
      the board order's made-status is the single stem truth for them. */
  workroomOrderId?: string;
  /** "hand": the link above was made on the board (Rung on the register),
      not read from the sale itself. Kept when Square writes about the
      payment again, since the sale carries nothing to find the order by. */
  tied?: "hand";
  orderId: string;
  locationId: string;
  /** CARD, CASH, WALLET... Square's source_type, verbatim. Cash counts: the
      stems left the cooler either way. */
  source: string;
  totalCents: number;
  /** Square's own timestamp for the payment, ISO. */
  paidAt: string;
  lines: SquareSaleLine[];
  createdAt: number;
};

/**
 * THE MASTER STEM LIST. Everything else hangs off it: recipes pick from it,
 * the weekly order names against it, on-hand counts by it. Keyed on the
 * normalizeVariety() name so "Rose" and "roses " can never become two rows.
 *
 * Sell prices are HER numbers, seeded from the two laminated lists behind
 * the counter (research/weekly-order-and-price-lists.md). Null means she has
 * not priced it, and every surface shows a blank rather than a guess.
 * stemsPerBunch is null until the shop tells us, ONCE, and then bunch
 * purchases convert to stems by themselves. Nothing here invents that
 * number: a wrong stems-per-bunch silently mis-costs every recipe.
 */
export type Variety = {
  name: string;
  kind: "flower" | "green";
  /** What she charges per stem, dollars. Null = not priced yet. */
  sellStem: number | null;
  /** What she charges per bunch, where her list has one. */
  sellBunch: number | null;
  stemsPerBunch: number | null;
  createdAt: number;
};

/**
 * The weekly flower order: the Kennicott Tuesday standing order, digitized.
 * The real one mostly repeats week to week and gets edited in pen, so the
 * screen starts a new order from the last one and the work is the delta.
 * Receiving the truck turns every line into a purchase StemEvent in one tap;
 * until then a draft costs nothing and touches nothing.
 */
export type WeeklyOrderLine = {
  /** normalizeVariety() name. The shop's word, not the distributor's. */
  variety: string;
  qty: number;
  unit: "bunch" | "stem";
  /** Dollars per unit, from the prebook. */
  unitPrice: number;
  /** Required on bunch lines before the order can be received; snapshotted
      here because the count can differ from the variety's usual one week. */
  stemsPerBunch: number | null;
  note: string;
};

export type WeeklyOrder = {
  id: string;
  distributor: string;
  /** yyyy-mm-dd, the truck date. Purchases log on this day. */
  deliveryDate: string;
  status: "draft" | "received";
  lines: WeeklyOrderLine[];
  receivedAt: number | null;
  createdAt: number;
  updatedAt: number;
};

/**
 * A plant on the par sheet. Live plants are not stems: they are counted
 * whole, reordered to a standard number (her word for par), and carry a
 * stable retail and wholesale cost on the same line, exactly like the
 * printed sheet this replaces. `have` is the latest count; Need is always
 * derived (par minus have), never stored, so it can never go stale.
 */
export type PlantItem = {
  slug: string;
  name: string;
  retail: number | null;
  cost: number | null;
  par: number;
  have: number | null;
  /** yyyy-mm-dd of the latest count, "" before the first one. */
  countedAt: string;
  createdAt: number;
};

/**
 * The owner's Square OAuth grant, stored whole as one document. One row,
 * ever: this deployment serves one shop, and the id column exists only
 * because every table here has a primary key, not because there is a second
 * merchant coming.
 *
 * These are credentials, and the standing caution in glaze.md ("never put a
 * credential in a file") is about files and commits, not about this: an
 * OAuth token is issued at runtime, lives in the database, and is re-issued
 * by reconnecting if lost. The database is the only place it can live,
 * because serverless memory is per-lambda and a token that evaporates means
 * every cold start silently loses the register link.
 */
export type SquareTokens = {
  accessToken: string;
  refreshToken: string;
  /** ISO timestamp from Square. Access tokens live about 30 days; the
      refresh token does not expire and mints new ones. */
  expiresAt: string;
  merchantId: string;
  /** The location sync and payments target, picked at connect time from the
      account's active locations. */
  locationId: string;
  locationName: string;
  connectedAt: number;
};

/**
 * A recorded acceptance of the client agreement, clickwrap style. THE EMAIL
 * IS THE LEGAL RECORD, same as the glazedweb menu-order flow: both parties
 * receive a copy carrying the version, the exhibit, the name typed, and the
 * timestamp. This row is the queryable second copy, not the only copy, which
 * is why acceptance still proceeds on the memory backend where an OAuth
 * grant would refuse.
 */
export type AgreementAcceptance = {
  id: string;
  business: string;
  name: string;
  title: string;
  email: string;
  /** ISO, stamped by the server at acceptance. */
  acceptedAt: string;
  version: string;
  exhibit: string;
  ip: string;
  userAgent: string;
  createdAt: number;
};

/**
 * A CONTACT ON FILE, brought in from her old system (IRIS, 2026-10-12): the
 * customer list and the recipient list she exported before it goes. The
 * board's autofill searches these beside the order history, so day one
 * already knows twenty years of names and every funeral home she delivers
 * to. Rows are additive and keyed by a hash of what identifies them, so
 * the same export can be loaded twice without doubling anything.
 */
export type Contact = {
  id: string;
  kind: "customer" | "recipient";
  source: "iris";
  /** "First Last", or the company when there is no person. */
  name: string;
  business: string;
  street: string;
  street2: string;
  town: string;
  state: string;
  zip: string;
  phone: string;
  email: string;
  createdAt: number;
};

export type OrderContact = {
  name: string;
  phone: string;
  email: string;
  createdAt: number;
  fulfillment: "delivery" | "pickup";
  recipient: string;
  recipientPhone?: string;
  company?: string;
  business?: string;
  street: string;
  town: string;
  zip: string;
  /** The account, tax-exempt and third-party settings of this order, so
      a returning account customer's next write-up starts with them
      ticked and the exemption number filled (Kevin, 2026-10-14; the
      third-party box 2026-10-20, so Tribute's next order is not taxed). */
  account?: boolean;
  taxExempt?: boolean;
  taxId?: string;
  thirdParty?: boolean;
  billTo?: BillTo;
};

/**
 * One product photograph the owner submitted through /photos. The row is the
 * PROGRESS LEDGER, not the photo: the image itself rides the email to Kevin
 * (a database this small should not hold megabytes of JPEG), and this row is
 * what lets the page show her a checkmark from any device. slug is the
 * catalog slug the photo is for; resubmitting the same slug upserts, because
 * a better second photo of Eliza should not read as two designs done.
 */
export type PhotoSubmission = {
  /** The catalog slug: one row per design, latest submission wins. */
  slug: string;
  name: string;
  filename: string;
  /** Bytes of the JPEG as emailed, for the ledger only. */
  bytes: number;
  /**
   * A ~200px JPEG data URL of what was sent, capped small at the API. The one
   * exception to "the row is the ledger, not the photo": without it she can
   * never see WHICH shot is attached to a design, so a wrong-photo mistake is
   * invisible until Kevin opens the email. 34 rows x ~15KB is nothing.
   */
  thumb?: string;
  createdAt: number;
};

type Store = {
  backend: "postgres" | "memory";
  createOrder(o: WorkroomOrder): Promise<void>;
  /**
   * Every order's contact facts, projected across the WHOLE history (not the
   * board's 60-day window): the board derives "returning customer" from
   * these instead of asking anyone to type it, and a customer's third order
   * in a year should count even when the first two aged off the board.
   *
   * Grown 2026-09-01 to carry each order's delivery details, so the
   * phone-order form can AUTOFILL a repeat caller: who and where, from
   * their latest order. Deliberately NOT the lines or the occasion; an
   * earlier same-day version filled those too and Kevin cut it: the person
   * and the address repeat, but what they are ordering and why is this
   * call's business, and a prefilled "Sympathy" on a birthday order is the
   * kind of wrong that ships. Still a projection, never the full blobs.
   */
  listOrderContacts(): Promise<OrderContact[]>;
  /** Every OPEN order regardless of age, plus closed ones from the last
      `days`. The first version filtered everything on createdAt and it was a
      real bug, not a maybe: weddings book up to six months out (site.ts's own
      words), so an open order created in June for September would have
      silently left the board in August, still unmade. Open orders never age
      off; only finished ones do. */
  listOrders(days: number): Promise<WorkroomOrder[]>;
  /** FOR THE REPORT SHEETS: the same orders listOrders means (every open
      one, and closed ones from the last `days`), with no count cap, a page
      at a time and cut down to what a sheet adds up (report-rows.ts).
      Newest first; `before` is the last page's `next`, and a null `next`
      means that was the last page. The board's list stops at a fixed
      count and drops the oldest past it, which is right for a board and
      wrong for a month's books. */
  listReportOrders(days: number, before: PageMark | null, limit: number): Promise<ReportPage<ReportOrder>>;
  getOrder(id: string): Promise<WorkroomOrder | null>;
  /** By the DV number the ticket carries, for matching a register ring's
      typed note. Number collisions do not exist (date + random). */
  getOrderByNumber(number: string): Promise<WorkroomOrder | null>;
  /** The orders taken off the books as written up twice, newest removal
      first, for the owner's dashboard. listOrders never returns these. */
  listVoidedOrders(limit: number): Promise<WorkroomOrder[]>;
  setOrderStatus(id: string, status: OrderStatus): Promise<void>;
  /** THE MOVE INTO "done", MADE ONCE: true only for the call that made it
      (the row was not done until this statement ran). Two taps on
      Delivered, or two screens in the same second, get one true between
      them, so the delivered note is sent once and not twice (2026-11-19;
      the board's button does not lock while a tap is on its way). */
  claimDone(id: string): Promise<boolean>;
  /** A small merge of named fields (status, who made it, where a cancel
      came from). The jsonb-blob decision pays off here: a new field is a
      key, not a migration. Keeps the status column in step when status is
      among the fields. */
  patchOrder(id: string, patch: Partial<Pick<WorkroomOrder, "status" | "madeBy" | "takenBy" | "canceledFrom" | "account" | "voided" | "deliveredNote" | "geo" | "route" | "dropOff" | "attempts">>): Promise<void>;
  /** THE DRIVER'S LIST FOR ONE DAY: every delivery dated `day` that is
      not canceled, on hold or removed; with `late`, the ones dated before
      it and still not delivered; and the ones dated before it whose
      delivered note is stamped at or after `since` (the caller keeps
      those delivered on the day itself). Read by the delivery date, not
      by when the order was written, so flowers booked months ahead are
      on their day's list, and nothing but that day's stops is read. */
  listDeliveryStops(day: string, late: boolean, since: number): Promise<WorkroomOrder[]>;
  /** THE PRINT CLAIM: stamp printedAt on those of these orders not yet
      stamped, and say which ones were taken. The one write that decides
      who prints: two phones, or a phone and the helper, asking for the
      same orders in the same second get them once between them. */
  claimForPrint(ids: string[], at: number): Promise<string[]>;
  /** The whole row, rewritten: editing an order that is on hold or not yet
      made (2026-10-12). The route decides what may be edited; the store
      writes what it is handed, EXCEPT the money (payment, topUps, refunds,
      reversedPayments) and what the money and the van sent (deliveredNote,
      paymentReceipts), which are kept as the row holds them at the moment
      of writing. An edit never carries these, and a payment, refund,
      take-back or receipt landing while the edit was being read must not
      be undone. */
  replaceOrder(o: WorkroomOrder): Promise<void>;
  /** Square payment ids of every payment taken back as recorded by mistake.
      The Dashboard leaves them out of what was taken. */
  takenBackSquarePaymentIds(): Promise<string[]>;
  /** Takes one payment off an order as recorded by mistake (derive.ts
      takeBackPayment says which may go and builds the new order). Written
      only if the order is still exactly as it was read, so two screens, or
      a payment landing in the same moment, cannot be overwritten. The
      order as written, or null when it changed or the payment may not go. */
  reversePayment(id: string, match: { at: number; method: string; totalCents: number }, mark: { at: number; by: string; note: string }): Promise<WorkroomOrder | null>;
  setOrderPayment(id: string, p: OrderPayment): Promise<void>;
  /** A further payment on an order already paid once (a balance after an edit). */
  addOrderTopUp(id: string, p: OrderPayment): Promise<void>;
  /** THE CLAIM: appends a pending record for this payment only when the
      order has no record for it yet, in one statement. True for the one
      caller that claimed it; two callers at once (Square's created and
      updated notices together) get one true between them, so one email. */
  claimPaymentReceipt(id: string, r: PaymentReceipt): Promise<boolean>;
  /** SEND AGAIN'S CLAIM: the same, but a payment already receipted may be
      sent again, unless one for it is going out now (pending, less than two
      minutes old; an older one stopped partway and is replaced) or went out
      after `since` (a double tap). True for the one caller that claimed it. */
  claimPaymentResend(id: string, r: PaymentReceipt, since: number): Promise<boolean>;
  /** Replaces the pending record for this payment with how it went. */
  settlePaymentReceipt(id: string, r: PaymentReceipt): Promise<void>;
  /** A partial refund the shop gave back, recorded here. Guarded on the
      stored state: appended only while that much is still owed back, so a
      double tap or two devices record it once. True when written. */
  addOrderRefund(id: string, r: OrderRefund): Promise<boolean>;
  /** Money given back while the ticket stands (OrderRefund.kept). Guarded
      on the stored state too: appended only while that much of what was
      paid has not already gone back, and never on a payment marked
      refunded whole. True when written. */
  addKeptRefund(id: string, r: OrderRefund): Promise<boolean>;
  getDrawerCount(day: string): Promise<DrawerCount | null>;
  /** The newest count before a day: where that day's opening float comes from. */
  getDrawerCountBefore(day: string): Promise<DrawerCount | null>;
  setDrawerCount(d: DrawerCount): Promise<void>;
  /** The pay route appends the delivery-fee line when it charges a
      delivery ticket that never carried one, so the ticket's rows and its
      payment agree. */
  setOrderLines(id: string, lines: WorkroomLine[], subtotal: number): Promise<void>;
  /** True when this call set the stamp: the refund email (Kevin,
      2026-10-14) goes on that transition and never on a repeat tap, so
      an order with no payment or one already stamped reports false. */
  markOrderRefunded(id: string): Promise<boolean>;
  /** Take back a by-hand mark (Katy, 2026-10-15: two account orders
      "show settled but haven't been paid"). Only when every payment on
      the order was marked by hand with no Square id: real money is never
      erased here. True when something was cleared. */
  clearHandPayments(id: string): Promise<boolean>;
  /* NOTHING IN THIS STORE DELETES AN ORDER, on purpose. The launch reset
     (2026-10-13, every order gone at the word CLEAR, for the test orders
     before go-live) was taken out on 2026-11-19: the shop is live, and it
     was the one control that could erase every real order. An order
     written up twice is hidden, not deleted (voided, above). */
  /** createOrder, made once: true only for the call that wrote the row.
      A website order can be confirmed from three places at the same moment
      (Square's answer, Square's notice, the customer's next try), and one
      of them puts it on the board. Who sends the emails is settled apart,
      by claimHeldWebMail. */
  createOrderOnce(o: WorkroomOrder): Promise<boolean>;
  /** Keeps a website order aside before its card is charged (HeldWebOrder).
      Written only when nothing is kept under the same key, and the answer
      is the order now kept under it: this one, or the one an earlier try
      of the same attempt left. */
  holdWebOrder(h: HeldWebOrder): Promise<HeldWebOrder>;
  getHeldWebOrder(id: string): Promise<HeldWebOrder | null>;
  /** Takes the turn to work on a kept order (HeldWebOrder.turn) for the
      request `by`, and answers with the row as it stands at that moment.
      null when another request has it and took it at or after
      `staleBefore`, or the row is gone. */
  takeHeldWebTurn(id: string, by: string, at: number, staleBefore: number): Promise<HeldWebOrder | null>;
  /** Gives the turn back, if `by` still has it. */
  releaseHeldWebTurn(id: string, by: string): Promise<void>;
  /** Written just before a payment is sent: Square's order id, the time,
      and the order as the customer last sent it. False when the row is
      gone, closed or already on the board, or `by` no longer has the
      turn, and then no payment may be sent. */
  stampHeldWebOrder(id: string, stamp: { squareOrderId: string; sentAt: number; priced: PricedOrder }, by: string): Promise<boolean>;
  /** Marks the attempt as having charged nothing (HeldWebOrder.closed),
      before the customer is told so. False for an order that is on the
      board, or gone, or when `by` no longer has the turn (another
      request has taken the order over and may have sent a payment). */
  closeHeldWebOrder(id: string, at: number, by: string): Promise<boolean>;
  /** Puts the time of the last send back to an earlier one, once the
      payment sent at `sentAt` has its answer and made no payment (Square
      refused it). The payment still being waited for is then the earlier
      one, and the wait is counted from it. Only while the row still shows
      `sentAt`. */
  rewindHeldWebOrder(id: string, sentAt: number, to: number): Promise<boolean>;
  /** Notes that the order is on the board now. The first note stands. */
  confirmHeldWebOrder(id: string, c: { at: number; paymentId: string; receiptUrl: string; totalCents: number }): Promise<void>;
  /** Takes the job of sending the order's two emails, marked with `at`.
      True for one caller only, and only for an order that went onto the
      board at or after `confirmedSince`: a ticket for last week's order
      is worse than none. A job taken before `staleBefore` and never
      reported on can be taken over: its taker stopped. */
  claimHeldWebMail(id: string, at: number, confirmedSince: number, staleBefore: number): Promise<boolean>;
  /** The report of whoever sent, or tried. Sent: nobody sends again. Not
      sent: the job taken at `at` is free for the next proof to arrive
      (the webhook does not answer Square with a 200 while the job is in
      someone's hands unreported, so its notice comes again), unless
      someone has taken it over. */
  settleHeldWebMail(id: string, sent: boolean, at: number): Promise<void>;
  /** Takes away a kept order nobody paid for. Never one that is on the
      board, and only while its last send is still the one the caller read
      (`sentAt`, null for none), so a payment sent in the same moment keeps
      its row. True when the row went. A kept order is not an order: the
      rule above about never deleting one stands. */
  dropHeldWebOrder(id: string, sentAt: number | null): Promise<boolean>;
  addStemEvent(e: StemEvent): Promise<void>;
  listStemEvents(days: number): Promise<StemEvent[]>;
  /** Mis-keyed counts happen at 7am. A delete, not an edit: retyping five
      fields beats an edit UI nobody will maintain. */
  deleteStemEvent(id: string): Promise<void>;
  upsertRecipe(r: Recipe): Promise<void>;
  listRecipes(): Promise<Recipe[]>;
  upsertQuote(q: Quote): Promise<void>;
  listQuotes(): Promise<Quote[]>;
  /** One quote by id. Exists because the callers that need exactly one were
      pulling the whole table and scanning it in JS — on every autosave, and
      with a LIMIT that made quotes past the 500th unsaveable. */
  getQuote(id: string): Promise<Quote | null>;
  deleteQuote(id: string): Promise<void>;
  upsertSquareSale(s: SquareSale): Promise<void>;
  listSquareSales(days: number): Promise<SquareSale[]>;
  getSquareSale(id: string): Promise<SquareSale | null>;
  /** The register sales of the last `days` that belong to no order,
      newest first: what Rung on the register offers. */
  listUnlinkedSquareSales(days: number, limit: number, cents?: number): Promise<SquareSale[]>;
  /** The register sales claimed by hand for this order, whether or not
      the order carries them yet: a tie that stopped between its two
      writes is found here, so the same tap can finish it. */
  listHandTiedSquareSales(orderId: string): Promise<SquareSale[]>;
  /** THE CLAIM for a tie made by hand: links the sale to the order only
      while it belongs to none (or is already this order's by hand), in one
      statement, so two screens cannot tie one sale to two orders. */
  linkSquareSale(id: string, orderId: string): Promise<boolean>;
  /** Lets go of a hand-made link, only while it is this order's. */
  unlinkSquareSale(id: string, orderId: string): Promise<boolean>;
  /** Writes the tie on the order (register-tie.ts planTie decides), only
      if the order is still exactly as it was read; one more try when it
      moved. The plan as written, or the refusal. */
  tieRegisterPayment(id: string, s: SquareSale, as: "pay" | "mark"): Promise<TiePlan>;
  /** Takes a hand-tied sale's payment off the order, compare-and-swap. */
  untieRegisterPayment(id: string, saleId: string): Promise<UntiePlan>;
  /** FOR THE REPORT SHEETS: the register rings of the last `days` that
      belong to no board order (the walk-ins; a linked ring is counted
      through its order), paged like listReportOrders and without the
      lines. */
  listReportSales(days: number, before: PageMark | null, limit: number): Promise<ReportPage<ReportSale>>;
  upsertVariety(v: Variety): Promise<void>;
  listVarieties(): Promise<Variety[]>;
  deleteVariety(name: string): Promise<void>;
  upsertWeeklyOrder(o: WeeklyOrder): Promise<void>;
  /** Newest first. The screen only ever needs a handful. */
  listWeeklyOrders(limit: number): Promise<WeeklyOrder[]>;
  /** One by id, however old: the routes that edit, receive or delete must
      find it past the list's cap. */
  getWeeklyOrder(id: string): Promise<WeeklyOrder | null>;
  deleteWeeklyOrder(id: string): Promise<void>;
  upsertPlantItem(p: PlantItem): Promise<void>;
  listPlantItems(): Promise<PlantItem[]>;
  deletePlantItem(slug: string): Promise<void>;
  getSquareTokens(): Promise<SquareTokens | null>;
  setSquareTokens(t: SquareTokens): Promise<void>;
  clearSquareTokens(): Promise<void>;
  addAgreementAcceptance(a: AgreementAcceptance): Promise<void>;
  listAgreementAcceptances(): Promise<AgreementAcceptance[]>;
  upsertPhotoSubmission(p: PhotoSubmission): Promise<void>;
  listPhotoSubmissions(): Promise<PhotoSubmission[]>;
  /** Additive, idempotent by id. Returns how many rows were written. */
  upsertContacts(list: Contact[]): Promise<number>;
  /** Name, business, street, town, email or phone digits containing `q`,
      newest first, at most `limit`. Server-side so 17,000 rows never ride
      along with a board refresh. */
  searchContacts(kind: Contact["kind"], q: string, limit: number): Promise<Contact[]>;
  countContacts(): Promise<{ customer: number; recipient: number }>;
  /** THE CATALOG, OWNER-EDITED (Kevin, 2026-11-05: "an admin panel thing
      where they can do this themselves"). lib/catalog.ts is the seed;
      these rows are the truth once they exist (lib/catalog-live.ts seeds
      what is missing and reads the rest). Products by slug, categories
      by slug with a position, photographs by "<slug>/<variant>". */
  listCatalogProducts(): Promise<Product[]>;
  upsertCatalogProduct(p: Product): Promise<void>;
  /** A NEW design: written only if no row has its slug. True when this
      call wrote the row, false when the slug was already taken (by a row
      this caller never saw, or by another add that landed first). The
      caller mints the next slug and tries again; an existing design is
      never overwritten by an add. */
  insertCatalogProduct(p: Product): Promise<boolean>;
  /** The seed: insert what is missing, never touch a row that exists.
      One statement for the lot, so the first page view after a deploy
      is one round trip and not sixty-four. */
  seedCatalogProducts(list: Product[]): Promise<void>;
  listCatalogCategories(): Promise<{ category: Category; position: number }[]>;
  upsertCatalogCategory(c: Category, position: number): Promise<void>;
  seedCatalogCategories(list: { category: Category; position: number }[]): Promise<void>;
  deleteCatalogCategory(slug: string): Promise<void>;
  putCatalogPhoto(key: string, bytes: Buffer, w: number, h: number): Promise<void>;
  getCatalogPhoto(key: string): Promise<{ bytes: Buffer; w: number; h: number; updatedAt: number } | null>;
};

/** What the contact search matches on, lowercased, built once per row. */
export function contactSearchText(c: Contact): string {
  return [c.name, c.business, c.street, c.town, c.email].join(" ").toLowerCase();
}

export const SHRINK_REASONS = ["wilted", "damaged", "overbought", "event fell through", "other"] as const;

/** One spelling everywhere: defined in derive.ts (client-safe) so the
    recipe form applies the same rule the server enforces. */
export { normalizeVariety } from "./derive";

export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/* ------------------------------ memory ------------------------------ */

type Bag = {
  orders: Map<string, WorkroomOrder>;
  stems: Map<string, StemEvent>;
  recipes: Map<string, Recipe>;
  quotes: Map<string, Quote>;
  squareSales: Map<string, SquareSale>;
  varieties: Map<string, Variety>;
  weeklyOrders: Map<string, WeeklyOrder>;
  plants: Map<string, PlantItem>;
  squareTokens: SquareTokens | null;
  acceptances: Map<string, AgreementAcceptance>;
  photoSubs: Map<string, PhotoSubmission>;
  contacts: Map<string, Contact>;
  catalogProducts: Map<string, Product>;
  catalogCategories: Map<string, { category: Category; position: number }>;
  catalogPhotos: Map<string, { bytes: Buffer; w: number; h: number; updatedAt: number }>;
  drawer?: Map<string, DrawerCount>;
  heldWeb?: Map<string, HeldWebOrder>;
};

function bag(): Bag {
  const g = globalThis as typeof globalThis & { __devineWorkroom?: Bag };
  if (!g.__devineWorkroom) {
    g.__devineWorkroom = {
      orders: new Map(),
      stems: new Map(),
      recipes: new Map(),
      quotes: new Map(),
      squareSales: new Map(),
      varieties: new Map(),
      weeklyOrders: new Map(),
      plants: new Map(),
      squareTokens: null,
      acceptances: new Map(),
      photoSubs: new Map(),
      contacts: new Map(),
      catalogProducts: new Map(),
      catalogCategories: new Map(),
      catalogPhotos: new Map(),
    };
  }
  // A bag created by an older module instance predates the newer maps.
  const b = g.__devineWorkroom;
  if (!b.quotes) b.quotes = new Map();
  if (!b.contacts) b.contacts = new Map();
  if (!b.squareSales) b.squareSales = new Map();
  if (!b.varieties) b.varieties = new Map();
  if (!b.weeklyOrders) b.weeklyOrders = new Map();
  if (!b.plants) b.plants = new Map();
  if (b.squareTokens === undefined) b.squareTokens = null;
  if (!b.acceptances) b.acceptances = new Map();
  if (!b.photoSubs) b.photoSubs = new Map();
  if (!b.catalogProducts) b.catalogProducts = new Map();
  if (!b.catalogCategories) b.catalogCategories = new Map();
  if (!b.catalogPhotos) b.catalogPhotos = new Map();
  return b;
}

const cutoff = (days: number) => Date.now() - days * 86_400_000;

/** A place in a newest-first list: the last row of the page just read.
    The next page is everything older, by when it was written and then by
    id, so two rows written in the same millisecond are never skipped or
    read twice. */
export type PageMark = { at: number; id: string };
export type ReportPage<T> = { rows: T[]; next: PageMark | null };

/** Ids compare by code unit here and under COLLATE "C" in Postgres: the
    same order in both backends. */
const olderThan = (at: number, id: string, mark: PageMark | null) => !mark || at < mark.at || (at === mark.at && id < mark.id);
const newestFirst = (a: { createdAt: number; id: string }, b: { createdAt: number; id: string }) =>
  b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/**
 * One page from rows already filtered and sorted newest first. The caller
 * hands over one row more than `limit` when there is one, which is how the
 * page knows it is not the last. A page also closes early at
 * REPORT_PAGE_BYTES (it always carries at least one row), and the mark is
 * the last row actually sent, so nothing between two pages is lost. Both
 * backends cut their pages here.
 */
function cutPage<S, T>(found: S[], limit: number, mark: (s: S) => PageMark, slim: (s: S) => T): ReportPage<T> {
  const rows: T[] = [];
  let bytes = 0;
  let last: S | null = null;
  for (const s of found.slice(0, limit)) {
    const row = slim(s);
    const size = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (rows.length > 0 && bytes + size > REPORT_PAGE_BYTES) break;
    rows.push(row);
    bytes += size;
    last = s;
  }
  return { rows, next: last && rows.length < found.length ? mark(last) : null };
}

/** The orders a list means: not removed, and either still open or written
    in the last `days`. listOrders and listReportOrders both read it. */
const onFile = (days: number) => {
  // Done-but-unpaid counts as open for aging: it is a receivable, and a
  // receivable that quietly leaves the board after 60 days disappears at
  // exactly the moment it most needs seeing. It ages off when paid.
  // ...and so does a done order whose edit left a balance after a payment.
  const open = (o: WorkroomOrder) =>
    (o.status !== "done" && o.status !== "canceled") || (o.status === "done" && (!o.payment || balanceCents(o) !== 0));
  const since = cutoff(days);
  // A removed order (written up twice) is off every list; getOrder and
  // getOrderByNumber still find it, so its number stays retired and
  // Put it back can reach it.
  return (o: WorkroomOrder) => !o.voided && (open(o) || o.createdAt >= since);
};

/** How long a kept website order stays. Thirty days for one that is on the
    board (the row is then only how a late retry finds its order number)
    and for one whose payment was sent and never proven either way: Square
    sends its notice again for about a day, so by then nothing more can
    come of it. One day for an order no payment was ever sent for, and
    for one that was closed as not charged. */
const HELD_DONE_MS = 30 * 86_400_000;
const HELD_UNSENT_MS = 86_400_000;

const memoryStore: Store = {
  backend: "memory",
  async createOrder(o) {
    bag().orders.set(o.id, o);
  },
  async createOrderOnce(o) {
    if (bag().orders.has(o.id)) return false;
    bag().orders.set(o.id, o);
    return true;
  },
  async holdWebOrder(h) {
    const b = bag();
    const held = (b.heldWeb ??= new Map());
    const now = Date.now();
    for (const [id, x] of held) {
      if (x.createdAt < now - HELD_DONE_MS || (!x.confirmed && (!x.squareOrderId || x.closed) && x.createdAt < now - HELD_UNSENT_MS)) held.delete(id);
    }
    const was = [...held.values()].find((x) => x.key === h.key);
    if (was) return { ...was };
    held.set(h.id, { ...h });
    return { ...h };
  },
  async getHeldWebOrder(id) {
    const h = bag().heldWeb?.get(id);
    return h ? { ...h } : null;
  },
  async takeHeldWebTurn(id, by, at, staleBefore) {
    const h = bag().heldWeb?.get(id);
    if (!h || (h.turn && h.turn.by !== by && h.turn.at >= staleBefore)) return null;
    h.turn = { by, at };
    return { ...h };
  },
  async releaseHeldWebTurn(id, by) {
    const h = bag().heldWeb?.get(id);
    if (h?.turn?.by === by) delete h.turn;
  },
  async stampHeldWebOrder(id, stamp, by) {
    const h = bag().heldWeb?.get(id);
    if (!h || h.confirmed || h.closed || h.turn?.by !== by) return false;
    Object.assign(h, stamp);
    return true;
  },
  async closeHeldWebOrder(id, at, by) {
    const h = bag().heldWeb?.get(id);
    if (!h || h.confirmed || h.turn?.by !== by) return false;
    h.closed = at;
    return true;
  },
  async rewindHeldWebOrder(id, sentAt, to) {
    const h = bag().heldWeb?.get(id);
    if (!h || h.confirmed || h.sentAt !== sentAt) return false;
    h.sentAt = to;
    return true;
  },
  async confirmHeldWebOrder(id, c) {
    const h = bag().heldWeb?.get(id);
    if (h && !h.confirmed) h.confirmed = c;
  },
  async claimHeldWebMail(id, at, confirmedSince, staleBefore) {
    const h = bag().heldWeb?.get(id);
    if (!h || !h.confirmed || h.confirmed.at < confirmedSince) return false;
    if (h.mail && (h.mail.sent || h.mail.at >= staleBefore)) return false;
    h.mail = { at, sent: false };
    return true;
  },
  async settleHeldWebMail(id, sent, at) {
    const h = bag().heldWeb?.get(id);
    if (!h) return;
    if (sent) h.mail = { at, sent: true };
    else if (h.mail && !h.mail.sent && h.mail.at === at) delete h.mail;
  },
  async dropHeldWebOrder(id, sentAt) {
    const held = bag().heldWeb;
    const h = held?.get(id);
    if (!held || !h || h.confirmed || (h.sentAt ?? 0) !== (sentAt ?? 0)) return false;
    held.delete(id);
    return true;
  },
  async listOrders(days) {
    return [...bag().orders.values()].filter(onFile(days)).sort((a, b) => a.createdAt - b.createdAt);
  },
  async listReportOrders(days, before, limit) {
    const found = [...bag().orders.values()]
      .filter(onFile(days))
      .filter((o) => olderThan(o.createdAt, o.id, before))
      .sort(newestFirst)
      .slice(0, limit + 1);
    return cutPage(found, limit, (o) => ({ at: o.createdAt, id: o.id }), toReportOrder);
  },
  async getOrder(id) {
    return bag().orders.get(id) ?? null;
  },
  async getOrderByNumber(number) {
    return [...bag().orders.values()].find((o) => o.number === number) ?? null;
  },
  async listVoidedOrders(limit) {
    return [...bag().orders.values()]
      .filter((o) => !!o.voided)
      .sort((a, b) => (b.voided?.at ?? 0) - (a.voided?.at ?? 0))
      .slice(0, limit);
  },
  async setOrderStatus(id, status) {
    const o = bag().orders.get(id);
    if (o) o.status = status;
  },
  async claimDone(id) {
    const o = bag().orders.get(id);
    if (!o || o.status === "done") return false;
    o.status = "done";
    return true;
  },
  async patchOrder(id, patch) {
    const o = bag().orders.get(id);
    if (o) Object.assign(o, patch);
  },
  async listDeliveryStops(day, late, since) {
    return [...bag().orders.values()]
      .filter((o) => !o.voided && o.fulfillment === "delivery" && o.status !== "canceled" && o.status !== "hold")
      .filter((o) => o.date === day || (!!o.date && o.date < day && (o.status !== "done" ? late : (o.deliveredNote?.at ?? 0) >= since)))
      .sort((a, b) => a.createdAt - b.createdAt);
  },
  async replaceOrder(o) {
    const cur = bag().orders.get(o.id);
    const next: WorkroomOrder = { ...o };
    for (const k of MONEY_KEYS) {
      if (cur && cur[k] !== undefined) (next as Record<string, unknown>)[k] = cur[k];
      else delete (next as Record<string, unknown>)[k];
    }
    bag().orders.set(o.id, next);
  },
  async takenBackSquarePaymentIds() {
    return [...bag().orders.values()].flatMap((o) => (o.reversedPayments ?? []).map((p) => p.squarePaymentId ?? "")).filter(Boolean);
  },
  async reversePayment(id, match, mark) {
    const o = bag().orders.get(id);
    if (!o) return null;
    const next = takeBackPayment(o, match, mark);
    if (!next) return null;
    bag().orders.set(id, next);
    return next;
  },
  async claimForPrint(ids, at) {
    const took: string[] = [];
    for (const id of ids) {
      const o = bag().orders.get(id);
      if (o && !o.printedAt) {
        o.printedAt = at;
        took.push(id);
      }
    }
    return took;
  },
  async setOrderPayment(id, p) {
    const o = bag().orders.get(id);
    if (o) o.payment = p;
  },
  async addOrderTopUp(id, p) {
    const o = bag().orders.get(id);
    if (!o) return;
    if (!o.payment) o.payment = p;
    else o.topUps = [...(o.topUps ?? []), p];
  },
  async claimPaymentReceipt(id, r) {
    const o = bag().orders.get(id);
    if (!o || (o.paymentReceipts ?? []).some((x) => x.for === r.for)) return false;
    o.paymentReceipts = [...(o.paymentReceipts ?? []), r];
    return true;
  },
  async claimPaymentResend(id, r, since) {
    const o = bag().orders.get(id);
    const stale = r.at - 120_000;
    if (!o || (o.paymentReceipts ?? []).some((x) => x.for === r.for && ((x.pending && x.at > stale) || (x.to && x.at > since)))) return false;
    o.paymentReceipts = [...(o.paymentReceipts ?? []), r];
    return true;
  },
  async settlePaymentReceipt(id, r) {
    const o = bag().orders.get(id);
    if (o) o.paymentReceipts = [...(o.paymentReceipts ?? []).filter((x) => !(x.for === r.for && x.pending)), r];
  },
  async addOrderRefund(id, r) {
    const o = bag().orders.get(id);
    if (!o?.payment || -balanceCents(o) < r.cents) return false;
    o.refunds = [...(o.refunds ?? []), r];
    return true;
  },
  async addKeptRefund(id, r) {
    const o = bag().orders.get(id);
    if (!o?.payment || o.payment.refundedAt || refundableCents(o) < r.cents) return false;
    o.refunds = [...(o.refunds ?? []), { ...r, kept: true }];
    return true;
  },
  async getDrawerCount(day) {
    return bag().drawer?.get(day) ?? null;
  },
  async getDrawerCountBefore(day) {
    const before = [...(bag().drawer?.values() ?? [])].filter((d) => d.day < day).sort((a, b) => b.day.localeCompare(a.day));
    return before[0] ?? null;
  },
  async setDrawerCount(d) {
    const b = bag();
    (b.drawer ??= new Map()).set(d.day, d);
  },
  async setOrderLines(id, lines, subtotal) {
    const o = bag().orders.get(id);
    if (o) {
      o.lines = lines;
      o.subtotal = subtotal;
    }
  },
  async markOrderRefunded(id) {
    const o = bag().orders.get(id);
    if (!o?.payment || o.payment.refundedAt) return false;
    o.payment.refundedAt = Date.now();
    return true;
  },
  async clearHandPayments(id) {
    const o = bag().orders.get(id);
    if (!o?.payment || o.payment.method !== "other" || o.payment.squarePaymentId) return false;
    if ((o.topUps ?? []).some((t) => t.method !== "other" || t.squarePaymentId)) return false;
    if ((o.refunds ?? []).length) return false;
    // Credit moved here left its mark on another order: never erased.
    if ([o.payment, ...(o.topUps ?? [])].some((p) => p.via === "credit")) return false;
    o.payment = null;
    delete o.topUps;
    return true;
  },
  async listOrderContacts() {
    // A quick sale's "Walk-in" is nobody; it must never be offered as a
    // customer.
    return [...bag().orders.values()]
      .filter((o) => o.status !== "canceled" && !o.quick && !o.voided)
      .map((o) => ({
        name: o.name,
        phone: o.phone,
        email: o.email,
        createdAt: o.createdAt,
        fulfillment: o.fulfillment,
        recipient: o.recipient,
        recipientPhone: o.recipientPhone ?? "",
        company: o.company ?? "",
        business: o.business ?? "",
        account: o.account === true,
        taxExempt: o.taxExempt === true,
        taxId: o.taxId ?? "",
        thirdParty: o.thirdParty === true,
        street: o.street,
        town: o.town,
        zip: o.zip,
        ...(o.billTo ? { billTo: o.billTo } : {}),
      }));
  },
  async addStemEvent(e) {
    bag().stems.set(e.id, e);
  },
  async listStemEvents(days) {
    return [...bag().stems.values()]
      .filter((e) => e.createdAt >= cutoff(days))
      .sort((a, b) => a.createdAt - b.createdAt);
  },
  async deleteStemEvent(id) {
    bag().stems.delete(id);
  },
  async upsertRecipe(r) {
    bag().recipes.set(r.slug, r);
  },
  async listRecipes() {
    return [...bag().recipes.values()];
  },
  async upsertQuote(q) {
    bag().quotes.set(q.id, q);
  },
  async listQuotes() {
    return [...bag().quotes.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  },
  async getQuote(id) {
    return bag().quotes.get(id) ?? null;
  },
  async deleteQuote(id) {
    bag().quotes.delete(id);
  },
  async upsertSquareSale(s) {
    const was = bag().squareSales.get(s.id);
    bag().squareSales.set(s.id, was?.tied === "hand" ? { ...s, workroomOrderId: was.workroomOrderId, tied: "hand" } : s);
  },
  async listSquareSales(days) {
    return [...bag().squareSales.values()]
      .filter((s) => s.createdAt >= cutoff(days))
      .sort((a, b) => b.createdAt - a.createdAt);
  },
  async getSquareSale(id) {
    return bag().squareSales.get(id) ?? null;
  },
  async listUnlinkedSquareSales(days, limit, cents) {
    return [...bag().squareSales.values()]
      .filter((s) => !s.workroomOrderId && s.createdAt >= cutoff(days) && (cents === undefined || s.totalCents === cents))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  },
  async listHandTiedSquareSales(orderId) {
    return [...bag().squareSales.values()].filter((s) => s.workroomOrderId === orderId && s.tied === "hand");
  },
  async linkSquareSale(id, orderId) {
    const s = bag().squareSales.get(id);
    if (!s || !(!s.workroomOrderId || (s.workroomOrderId === orderId && s.tied === "hand"))) return false;
    bag().squareSales.set(id, { ...s, workroomOrderId: orderId, tied: "hand" });
    return true;
  },
  async unlinkSquareSale(id, orderId) {
    const s = bag().squareSales.get(id);
    if (!s || s.workroomOrderId !== orderId || s.tied !== "hand") return false;
    const { workroomOrderId: _o, tied: _t, ...rest } = s;
    void _o;
    void _t;
    bag().squareSales.set(id, rest);
    return true;
  },
  async tieRegisterPayment(id, s, as) {
    const o = bag().orders.get(id);
    if (!o) return { ok: false, status: 404, error: "No such order." };
    const plan = planTie(o, s, as);
    if (plan.ok) bag().orders.set(id, plan.next);
    return plan;
  },
  async untieRegisterPayment(id, saleId) {
    const o = bag().orders.get(id);
    if (!o) return { ok: false, status: 404, error: "No such order." };
    const plan = planUntie(o, saleId);
    if (plan.ok) bag().orders.set(id, plan.next);
    return plan;
  },
  async listReportSales(days, before, limit) {
    const since = cutoff(days);
    const found = [...bag().squareSales.values()]
      .filter((s) => !s.workroomOrderId && s.createdAt >= since && olderThan(s.createdAt, s.id, before))
      .sort(newestFirst)
      .slice(0, limit + 1);
    return cutPage(found, limit, (s) => ({ at: s.createdAt, id: s.id }), toReportSale);
  },
  async upsertVariety(v) {
    bag().varieties.set(v.name, v);
  },
  async listVarieties() {
    return [...bag().varieties.values()].sort((a, b) => a.name.localeCompare(b.name));
  },
  async deleteVariety(name) {
    bag().varieties.delete(name);
  },
  async upsertWeeklyOrder(o) {
    bag().weeklyOrders.set(o.id, o);
  },
  async listWeeklyOrders(limit) {
    return [...bag().weeklyOrders.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit);
  },
  async getWeeklyOrder(id) {
    return bag().weeklyOrders.get(id) ?? null;
  },
  async deleteWeeklyOrder(id) {
    bag().weeklyOrders.delete(id);
  },
  async upsertPlantItem(p) {
    bag().plants.set(p.slug, p);
  },
  async listPlantItems() {
    return [...bag().plants.values()].sort((a, b) => a.name.localeCompare(b.name));
  },
  async deletePlantItem(slug) {
    bag().plants.delete(slug);
  },
  async getSquareTokens() {
    return bag().squareTokens;
  },
  async setSquareTokens(t) {
    bag().squareTokens = t;
  },
  async clearSquareTokens() {
    bag().squareTokens = null;
  },
  async addAgreementAcceptance(a) {
    bag().acceptances.set(a.id, a);
  },
  async listAgreementAcceptances() {
    return [...bag().acceptances.values()].sort((a, b) => b.createdAt - a.createdAt);
  },
  async upsertPhotoSubmission(p) {
    bag().photoSubs.set(p.slug, p);
  },
  async listPhotoSubmissions() {
    return [...bag().photoSubs.values()].sort((a, b) => b.createdAt - a.createdAt);
  },
  async upsertContacts(list) {
    for (const c of list) bag().contacts.set(c.id, c);
    return list.length;
  },
  async searchContacts(kind, q, limit) {
    const needle = q.trim().toLowerCase();
    const digits = needle.replace(/\D/g, "");
    if (!needle) return [];
    return [...bag().contacts.values()]
      .filter((c) => c.kind === kind && (contactSearchText(c).includes(needle) || (digits.length >= 3 && c.phone.replace(/\D/g, "").includes(digits))))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  },
  async countContacts() {
    const all = [...bag().contacts.values()];
    return { customer: all.filter((c) => c.kind === "customer").length, recipient: all.filter((c) => c.kind === "recipient").length };
  },
  async listCatalogProducts() {
    return [...bag().catalogProducts.values()];
  },
  async upsertCatalogProduct(p) {
    bag().catalogProducts.set(p.slug, p);
  },
  async insertCatalogProduct(p) {
    const m = bag().catalogProducts;
    if (m.has(p.slug)) return false;
    m.set(p.slug, p);
    return true;
  },
  async seedCatalogProducts(list) {
    const m = bag().catalogProducts;
    for (const p of list) if (!m.has(p.slug)) m.set(p.slug, p);
  },
  async listCatalogCategories() {
    return [...bag().catalogCategories.values()].sort((a, b) => a.position - b.position);
  },
  async upsertCatalogCategory(c, position) {
    bag().catalogCategories.set(c.slug, { category: c, position });
  },
  async seedCatalogCategories(list) {
    const m = bag().catalogCategories;
    for (const r of list) if (!m.has(r.category.slug)) m.set(r.category.slug, r);
  },
  async deleteCatalogCategory(slug) {
    bag().catalogCategories.delete(slug);
  },
  async putCatalogPhoto(key, bytes, w, h) {
    bag().catalogPhotos.set(key, { bytes, w, h, updatedAt: Date.now() });
  },
  async getCatalogPhoto(key) {
    return bag().catalogPhotos.get(key) ?? null;
  },
};

/* ----------------------------- postgres ----------------------------- */

function connectionString(): string | undefined {
  return process.env.DATABASE_URL || process.env.POSTGRES_URL;
}

type PgPool = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
};

async function pgPool(): Promise<PgPool> {
  const g = globalThis as typeof globalThis & { __devinePgPool?: PgPool; __devinePgReady?: Promise<unknown> };
  if (!g.__devinePgPool) {
    // Dynamic import so the dependency never loads unless a database is
    // actually configured (pjs pattern, unchanged).
    const { Pool } = await import("pg");
    const cs = connectionString();
    g.__devinePgPool = new Pool({
      connectionString: cs,
      // Neon and friends require TLS; local postgres usually has none.
      ssl: cs && /localhost|127\.0\.0\.1|sslmode=disable/.test(cs) ? undefined : { rejectUnauthorized: false },
      max: 3,
      // A database that hangs rather than refuses: fail the connect in
      // five seconds instead of holding the request until the platform
      // kills it (the public shop reads the catalog through this pool).
      connectionTimeoutMillis: 5000,
    }) as unknown as PgPool;
    /*
      A FAILED SCHEMA INIT MUST NOT BE CACHED. Storing this promise and never
      clearing it meant one unlucky cold start — Neon still waking, a blip —
      left that warm instance permanently broken: every later request awaited
      the same rejected promise long after the database recovered. On failure
      the pool and the promise are dropped so the next request retries.
      Inherited from the pjs store, where the same fix is owed.

      ONE INSTANCE AT A TIME. CREATE TABLE IF NOT EXISTS is not safe when two
      cold instances run it at once: both see no table, both create it, and
      the loser fails on pg_type_typname_nsp_index (SQLSTATE 23505). That
      happened on the 2026-11-05 deploy that added the catalog tables. The
      whole string goes to the server as one simple query, which Postgres
      runs as a single transaction, so the advisory lock taken by its first
      statement is held until the last CREATE commits; the instance that
      waited then finds the tables there and creates nothing. The number is
      "devine" in ASCII; it only has to be the same in every instance.

      Should the lock ever not hold (a proxy that splits the statements),
      the two codes that race produces, 23505 and 42P07, get one more run:
      by then the other instance has committed and every CREATE is a no-op.
    */
    const pool = g.__devinePgPool;
    const schema = () => pool.query(`
      SELECT pg_advisory_xact_lock(110386941095525);
      CREATE TABLE IF NOT EXISTS workroom_orders (
        id text PRIMARY KEY,
        status text NOT NULL,
        created_at bigint NOT NULL,
        data jsonb NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workroom_stems (
        id text PRIMARY KEY,
        created_at bigint NOT NULL,
        data jsonb NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workroom_recipes (
        slug text PRIMARY KEY,
        data jsonb NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workroom_quotes (
        id text PRIMARY KEY,
        updated_at bigint NOT NULL,
        data jsonb NOT NULL
      );
      CREATE TABLE IF NOT EXISTS square_sales (
        id text PRIMARY KEY,
        created_at bigint NOT NULL,
        data jsonb NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workroom_varieties (
        name text PRIMARY KEY,
        data jsonb NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workroom_weekly_orders (
        id text PRIMARY KEY,
        updated_at bigint NOT NULL,
        data jsonb NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workroom_plants (
        slug text PRIMARY KEY,
        data jsonb NOT NULL
      );
      CREATE TABLE IF NOT EXISTS square_oauth (
        id text PRIMARY KEY,
        data jsonb NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agreement_acceptances (
        id text PRIMARY KEY,
        created_at bigint NOT NULL,
        data jsonb NOT NULL
      );
      CREATE TABLE IF NOT EXISTS photo_submissions (
        slug text PRIMARY KEY,
        created_at bigint NOT NULL,
        data jsonb NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workroom_contacts (
        id text PRIMARY KEY,
        kind text NOT NULL,
        search text NOT NULL,
        phone_digits text NOT NULL,
        created_at bigint NOT NULL,
        data jsonb NOT NULL
      );
      CREATE INDEX IF NOT EXISTS workroom_contacts_kind ON workroom_contacts (kind);
      CREATE TABLE IF NOT EXISTS catalog_products (
        slug text PRIMARY KEY,
        updated_at bigint NOT NULL,
        data jsonb NOT NULL
      );
      CREATE TABLE IF NOT EXISTS catalog_categories (
        slug text PRIMARY KEY,
        position integer NOT NULL,
        data jsonb NOT NULL
      );
      CREATE TABLE IF NOT EXISTS catalog_photos (
        key text PRIMARY KEY,
        bytes bytea NOT NULL,
        w integer NOT NULL,
        h integer NOT NULL,
        updated_at bigint NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workroom_drawer (
        day text PRIMARY KEY,
        data jsonb NOT NULL
      );
      CREATE TABLE IF NOT EXISTS web_held_orders (
        id text PRIMARY KEY,
        attempt_key text NOT NULL UNIQUE,
        created_at bigint NOT NULL,
        data jsonb NOT NULL
      );
    `);
    g.__devinePgReady = schema()
      .catch((err: unknown) => {
        const code = (err as { code?: unknown } | null)?.code;
        if (code === "23505" || code === "42P07") return schema();
        throw err;
      })
      .catch((err: unknown) => {
        g.__devinePgPool = undefined;
        g.__devinePgReady = undefined;
        throw err;
      });
  }
  await g.__devinePgReady;
  return g.__devinePgPool!;
}

/**
 * WHICH ORDERS A LIST MEANS, in SQL: the memory store's onFile, word for
 * word. Not removed, and either still open or written since $1. The
 * board's list and the report sheets' pages both read this one copy, so
 * the two can never disagree about which orders are on file.
 *
 * Done-but-unpaid ages like open (see the memory copy's note): the
 * payment key is absent until money lands, so data->'payment' IS NULL is
 * the unpaid test, and it holds for rows written before the payment field
 * existed.
 */
const ORDERS_ON_FILE = `data->>'voided' IS NULL AND (
            status NOT IN ('done', 'canceled')
            OR (status = 'done' AND data->>'payment' IS NULL)
            -- derive.ts balanceCents <> 0: still due, or owed back while
            -- the shop still holds something (kept refunds are left out of
            -- the ticket's side and counted in what is held).
            OR (status = 'done' AND data->>'payment' IS NOT NULL AND (
                ROUND((data->>'subtotal')::numeric * 100) >
                  ((data->'payment'->>'totalCents')::numeric - (data->'payment'->>'feeCents')::numeric)
                  + COALESCE((SELECT SUM((t->>'totalCents')::numeric - (t->>'feeCents')::numeric) FROM jsonb_array_elements(COALESCE(data->'topUps', '[]'::jsonb)) t), 0)
                  - COALESCE((SELECT SUM((f->>'cents')::numeric) FROM jsonb_array_elements(COALESCE(data->'refunds', '[]'::jsonb)) f WHERE COALESCE(f->>'kept', 'false') <> 'true'), 0)
                OR (ROUND((data->>'subtotal')::numeric * 100) <
                  ((data->'payment'->>'totalCents')::numeric - (data->'payment'->>'feeCents')::numeric)
                  + COALESCE((SELECT SUM((t->>'totalCents')::numeric - (t->>'feeCents')::numeric) FROM jsonb_array_elements(COALESCE(data->'topUps', '[]'::jsonb)) t), 0)
                  - COALESCE((SELECT SUM((f->>'cents')::numeric) FROM jsonb_array_elements(COALESCE(data->'refunds', '[]'::jsonb)) f WHERE COALESCE(f->>'kept', 'false') <> 'true'), 0)
                  AND
                  ((data->'payment'->>'totalCents')::numeric - (data->'payment'->>'feeCents')::numeric)
                  + COALESCE((SELECT SUM((t->>'totalCents')::numeric - (t->>'feeCents')::numeric) FROM jsonb_array_elements(COALESCE(data->'topUps', '[]'::jsonb)) t), 0)
                  - COALESCE((SELECT SUM((f->>'cents')::numeric) FROM jsonb_array_elements(COALESCE(data->'refunds', '[]'::jsonb)) f), 0) > 0)))
            OR created_at >= $1)`;

const postgresStore: Store = {
  backend: "postgres",
  async createOrder(o) {
    const pool = await pgPool();
    await pool.query(`INSERT INTO workroom_orders (id, status, created_at, data) VALUES ($1, $2, $3, $4)`, [
      o.id,
      o.status,
      o.createdAt,
      JSON.stringify(o),
    ]);
  },
  async createOrderOnce(o) {
    const pool = await pgPool();
    // One statement: the row is written only if its id is not there yet,
    // and RETURNING says whether this caller was the one who wrote it.
    const r = await pool.query(
      `INSERT INTO workroom_orders (id, status, created_at, data) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING RETURNING id`,
      [o.id, o.status, o.createdAt, JSON.stringify(o)],
    );
    return r.rows.length > 0;
  },
  async holdWebOrder(h) {
    const pool = await pgPool();
    const now = Date.now();
    // Housekeeping first, and never in the way of the order: the two kinds
    // of row nothing can come of any more (see HELD_DONE_MS).
    await pool
      .query(
        `DELETE FROM web_held_orders
         WHERE created_at < $1
            OR (NOT (data ? 'confirmed') AND (NOT (data ? 'squareOrderId') OR data ? 'closed') AND created_at < $2)`,
        [now - HELD_DONE_MS, now - HELD_UNSENT_MS],
      )
      .catch((err: unknown) => console.error("[devine] old kept website orders not cleared:", err));
    // Written only when the key is free. Twice, because the row that held
    // the key can be taken away (a kept order no payment was sent for
    // giving way to a newer one, or the daily clearing) between the insert
    // that found it there and the read that looked for it.
    for (let turn = 0; turn < 2; turn++) {
      const w = await pool.query(
        `INSERT INTO web_held_orders (id, attempt_key, created_at, data) VALUES ($1, $2, $3, $4)
         ON CONFLICT (attempt_key) DO NOTHING RETURNING id`,
        [h.id, h.key, h.createdAt, JSON.stringify(h)],
      );
      if (w.rows.length > 0) return h;
      const was = await pool.query(`SELECT data FROM web_held_orders WHERE attempt_key = $1`, [h.key]);
      if (was.rows[0]) return was.rows[0].data as HeldWebOrder;
    }
    throw new Error("A kept website order could be neither written nor read.");
  },
  async getHeldWebOrder(id) {
    const pool = await pgPool();
    const r = await pool.query(`SELECT data FROM web_held_orders WHERE id = $1`, [id]);
    return r.rows[0] ? (r.rows[0].data as HeldWebOrder) : null;
  },
  async takeHeldWebTurn(id, by, at, staleBefore) {
    const pool = await pgPool();
    // One statement: of two requests asking at the same moment, one gets
    // the row back and the other gets nothing.
    const r = await pool.query(
      `UPDATE web_held_orders SET data = data || jsonb_build_object('turn', $2::jsonb)
       WHERE id = $1 AND (NOT (data ? 'turn') OR data->'turn'->>'by' = $3 OR (data->'turn'->>'at')::bigint < $4)
       RETURNING data`,
      [id, JSON.stringify({ by, at }), by, staleBefore],
    );
    return r.rows[0] ? (r.rows[0].data as HeldWebOrder) : null;
  },
  async releaseHeldWebTurn(id, by) {
    const pool = await pgPool();
    await pool.query(`UPDATE web_held_orders SET data = data - 'turn' WHERE id = $1 AND data->'turn'->>'by' = $2`, [id, by]);
  },
  async stampHeldWebOrder(id, stamp, by) {
    const pool = await pgPool();
    const r = await pool.query(
      `UPDATE web_held_orders SET data = data || $2::jsonb
       WHERE id = $1 AND NOT (data ? 'confirmed') AND NOT (data ? 'closed') AND data->'turn'->>'by' = $3 RETURNING id`,
      [id, JSON.stringify(stamp), by],
    );
    return r.rows.length > 0;
  },
  async closeHeldWebOrder(id, at, by) {
    const pool = await pgPool();
    const r = await pool.query(
      `UPDATE web_held_orders SET data = data || jsonb_build_object('closed', to_jsonb($2::bigint))
       WHERE id = $1 AND NOT (data ? 'confirmed') AND data->'turn'->>'by' = $3 RETURNING id`,
      [id, at, by],
    );
    return r.rows.length > 0;
  },
  async rewindHeldWebOrder(id, sentAt, to) {
    const pool = await pgPool();
    const r = await pool.query(
      `UPDATE web_held_orders SET data = jsonb_set(data, '{sentAt}', to_jsonb($3::bigint))
       WHERE id = $1 AND NOT (data ? 'confirmed') AND (data->>'sentAt')::bigint = $2 RETURNING id`,
      [id, sentAt, to],
    );
    return r.rows.length > 0;
  },
  async confirmHeldWebOrder(id, c) {
    const pool = await pgPool();
    await pool.query(
      `UPDATE web_held_orders SET data = data || jsonb_build_object('confirmed', $2::jsonb) WHERE id = $1 AND NOT (data ? 'confirmed')`,
      [id, JSON.stringify(c)],
    );
  },
  async claimHeldWebMail(id, at, confirmedSince, staleBefore) {
    const pool = await pgPool();
    // One statement, so of two confirmations at the same moment one gets
    // the row back and the other gets nothing. A row with no `confirmed`
    // makes the second line null, which is a no.
    const r = await pool.query(
      `UPDATE web_held_orders SET data = data || jsonb_build_object('mail', $2::jsonb)
       WHERE id = $1 AND (data->'confirmed'->>'at')::bigint >= $3
         AND (NOT (data ? 'mail') OR (data->'mail'->>'sent' = 'false' AND (data->'mail'->>'at')::bigint < $4))
       RETURNING id`,
      [id, JSON.stringify({ at, sent: false }), confirmedSince, staleBefore],
    );
    return r.rows.length > 0;
  },
  async settleHeldWebMail(id, sent, at) {
    const pool = await pgPool();
    if (sent) {
      await pool.query(`UPDATE web_held_orders SET data = data || jsonb_build_object('mail', $2::jsonb) WHERE id = $1`, [id, JSON.stringify({ at, sent: true })]);
    } else {
      await pool.query(
        `UPDATE web_held_orders SET data = data - 'mail'
         WHERE id = $1 AND data->'mail'->>'sent' = 'false' AND (data->'mail'->>'at')::bigint = $2`,
        [id, at],
      );
    }
  },
  async dropHeldWebOrder(id, sentAt) {
    const pool = await pgPool();
    // One statement, and only while the row is as the caller read it: not
    // on the board, and no payment sent for it since.
    const r = await pool.query(
      `DELETE FROM web_held_orders
       WHERE id = $1 AND NOT (data ? 'confirmed') AND COALESCE((data->>'sentAt')::bigint, 0) = $2 RETURNING id`,
      [id, sentAt ?? 0],
    );
    return r.rows.length > 0;
  },
  async listOrders(days) {
    const pool = await pgPool();
    // Done-but-unpaid ages like open (see the memory copy's note): the
    // payment key is absent until money lands, so data->'payment' IS NULL
    // is the unpaid test, and it holds for rows written before the payment
    // field existed.
    // Newest-first inside the LIMIT, then flipped back to ASC: a bare
    // ASC+LIMIT truncates by dropping the NEWEST rows, which is the worst
    // possible end to lose (today's orders vanish first, silently).
    const r = await pool.query(
      `SELECT data FROM (
         SELECT data, created_at FROM workroom_orders
         WHERE ${ORDERS_ON_FILE}
         ORDER BY created_at DESC LIMIT 2000
       ) t ORDER BY created_at ASC`,
      [cutoff(days)],
    );
    return r.rows.map((row) => row.data as WorkroomOrder);
  },
  async listReportOrders(days, before, limit) {
    const pool = await pgPool();
    // No count cap: the caller pages until `next` is null. Newest first,
    // then by id, and the next page starts strictly below the last row
    // sent. One more row than the page is asked for, so the page knows
    // whether another follows.
    const r = await pool.query(
      `SELECT id, created_at, data FROM workroom_orders
       WHERE ${ORDERS_ON_FILE}
         AND ($2::bigint IS NULL OR created_at < $2::bigint OR (created_at = $2::bigint AND id COLLATE "C" < $3::text))
       ORDER BY created_at DESC, id COLLATE "C" DESC LIMIT $4`,
      [cutoff(days), before?.at ?? null, before?.id ?? "", limit + 1],
    );
    return cutPage(
      r.rows,
      limit,
      (row) => ({ at: Number(row.created_at), id: row.id as string }),
      (row) => toReportOrder(row.data as WorkroomOrder),
    );
  },
  async getOrder(id) {
    const pool = await pgPool();
    const r = await pool.query(`SELECT data FROM workroom_orders WHERE id = $1`, [id]);
    return r.rows[0] ? (r.rows[0].data as WorkroomOrder) : null;
  },
  async getOrderByNumber(number) {
    const pool = await pgPool();
    const r = await pool.query(`SELECT data FROM workroom_orders WHERE data->>'number' = $1 LIMIT 1`, [number]);
    return r.rows[0] ? (r.rows[0].data as WorkroomOrder) : null;
  },
  async listVoidedOrders(limit) {
    const pool = await pgPool();
    // Put it back writes voided as JSON null; ->> reads that as SQL NULL,
    // so the same test serves both this list and listOrders' exclusion.
    const r = await pool.query(
      `SELECT data FROM workroom_orders WHERE data->>'voided' IS NOT NULL
       ORDER BY (data->'voided'->>'at')::bigint DESC LIMIT $1`,
      [limit],
    );
    return r.rows.map((row) => row.data as WorkroomOrder);
  },
  async setOrderStatus(id, status) {
    const pool = await pgPool();
    await pool.query(
      `UPDATE workroom_orders SET status = $2, data = data || jsonb_build_object('status', $2::text) WHERE id = $1`,
      [id, status],
    );
  },
  async claimDone(id) {
    const pool = await pgPool();
    // One statement: the row is moved only if it is not done already, and
    // RETURNING says whether this caller was the one who moved it.
    const r = await pool.query(
      `UPDATE workroom_orders SET status = 'done', data = data || jsonb_build_object('status', 'done'::text)
       WHERE id = $1 AND status <> 'done' RETURNING id`,
      [id],
    );
    return r.rows.length > 0;
  },
  async patchOrder(id, patch) {
    const pool = await pgPool();
    // COALESCE keeps the column honest when the patch carries no status.
    await pool.query(
      `UPDATE workroom_orders SET status = COALESCE($3, status), data = data || $2::jsonb WHERE id = $1`,
      [id, JSON.stringify(patch), patch.status ?? null],
    );
  },
  async listDeliveryStops(day, late, since) {
    const pool = await pgPool();
    // A removed order's voided key is absent or JSON null; ->> reads both
    // as SQL NULL (the same test ORDERS_ON_FILE uses). A day's deliveries
    // are a few dozen rows; the cap is only a guard.
    const r = await pool.query(
      `SELECT data FROM workroom_orders
       WHERE data->>'voided' IS NULL
         AND data->>'fulfillment' = 'delivery'
         AND status NOT IN ('canceled', 'hold')
         AND (data->>'date' = $1
           OR (data->>'date' <> '' AND data->>'date' < $1 AND (
                ($2::boolean AND status <> 'done')
             OR (status = 'done' AND (data->'deliveredNote'->>'at')::numeric >= $3::numeric))))
       ORDER BY created_at DESC LIMIT 500`,
      [day, late, since],
    );
    return r.rows.map((row) => row.data as WorkroomOrder);
  },
  async replaceOrder(o) {
    const pool = await pgPool();
    // The money keys come from the row as it stands when this writes, in
    // the same statement, never from the copy the edit read.
    const keep = MONEY_KEYS.map((k) => `|| CASE WHEN data ? '${k}' THEN jsonb_build_object('${k}', data->'${k}') ELSE '{}'::jsonb END`).join(" ");
    const strip = MONEY_KEYS.map((k) => ` - '${k}'`).join("");
    await pool.query(`UPDATE workroom_orders SET status = $2, data = ($3::jsonb${strip}) ${keep} WHERE id = $1`, [o.id, o.status, JSON.stringify(o)]);
  },
  async takenBackSquarePaymentIds() {
    const pool = await pgPool();
    const r = await pool.query(
      `SELECT r->>'squarePaymentId' AS id FROM workroom_orders,
         jsonb_array_elements(CASE WHEN jsonb_typeof(data->'reversedPayments') = 'array' THEN data->'reversedPayments' ELSE '[]'::jsonb END) r
       WHERE data ? 'reversedPayments'`,
    );
    return r.rows.map((row) => row.id as string | null).filter((x): x is string => !!x);
  },
  async reversePayment(id, match, mark) {
    const pool = await pgPool();
    const r = await pool.query(`SELECT data FROM workroom_orders WHERE id = $1`, [id]);
    const o = r.rows[0]?.data as WorkroomOrder | undefined;
    if (!o) return null;
    const next = takeBackPayment(o, match, mark);
    if (!next) return null;
    // Compare and swap: written only while the row is the one just read.
    const w = await pool.query(
      `UPDATE workroom_orders SET data = $2::jsonb WHERE id = $1 AND data = $3::jsonb RETURNING id`,
      [id, JSON.stringify(next), JSON.stringify(o)],
    );
    return w.rows.length ? next : null;
  },
  async claimForPrint(ids, at) {
    if (ids.length === 0) return [];
    const pool = await pgPool();
    // One statement, so two callers racing for the same rows cannot both
    // win: the row is stamped only if it has no stamp, and RETURNING says
    // which ones this caller stamped.
    const r = await pool.query(
      `UPDATE workroom_orders SET data = data || jsonb_build_object('printedAt', $2::bigint)
       WHERE id = ANY($1::text[]) AND (data->>'printedAt') IS NULL RETURNING id`,
      [ids, at],
    );
    return r.rows.map((row) => String(row.id));
  },
  async setOrderPayment(id, p) {
    const pool = await pgPool();
    await pool.query(
      `UPDATE workroom_orders SET data = data || jsonb_build_object('payment', $2::jsonb) WHERE id = $1`,
      [id, JSON.stringify(p)],
    );
  },
  async addOrderTopUp(id, p) {
    const pool = await pgPool();
    await pool.query(
      // No first payment (it was taken back in the same moment): this one is it.
      `UPDATE workroom_orders SET data = CASE WHEN data->'payment' IS NULL OR jsonb_typeof(data->'payment') = 'null'
         THEN data || jsonb_build_object('payment', $3::jsonb)
         ELSE data || jsonb_build_object('topUps', COALESCE(data->'topUps', '[]'::jsonb) || $2::jsonb) END WHERE id = $1`,
      [id, JSON.stringify([p]), JSON.stringify(p)],
    );
  },
  async claimPaymentReceipt(id, r) {
    const pool = await pgPool();
    const w = await pool.query(
      `UPDATE workroom_orders SET data = data || jsonb_build_object('paymentReceipts', COALESCE(data->'paymentReceipts', '[]'::jsonb) || $2::jsonb)
       WHERE id = $1 AND NOT (COALESCE(data->'paymentReceipts', '[]'::jsonb) @> jsonb_build_array(jsonb_build_object('for', $3::text))) RETURNING id`,
      [id, JSON.stringify([r]), r.for],
    );
    return w.rows.length > 0;
  },
  async claimPaymentResend(id, r, since) {
    const pool = await pgPool();
    const w = await pool.query(
      `UPDATE workroom_orders SET data = data || jsonb_build_object('paymentReceipts', COALESCE(data->'paymentReceipts', '[]'::jsonb) || $2::jsonb)
       WHERE id = $1 AND NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements(COALESCE(data->'paymentReceipts', '[]'::jsonb)) e
         WHERE e->>'for' = $3 AND ((e ? 'pending' AND (e->>'at')::bigint > $5) OR (COALESCE(e->>'to', '') <> '' AND (e->>'at')::bigint > $4))
       ) RETURNING id`,
      [id, JSON.stringify([r]), r.for, since, r.at - 120_000],
    );
    return w.rows.length > 0;
  },
  async settlePaymentReceipt(id, r) {
    const pool = await pgPool();
    await pool.query(
      `UPDATE workroom_orders SET data = data || jsonb_build_object('paymentReceipts',
         (SELECT COALESCE(jsonb_agg(e), '[]'::jsonb) FROM jsonb_array_elements(COALESCE(data->'paymentReceipts', '[]'::jsonb)) e
          WHERE NOT (e->>'for' = $2 AND e ? 'pending')) || $3::jsonb)
       WHERE id = $1`,
      [id, r.for, JSON.stringify([r])],
    );
  },
  async addOrderRefund(id, r) {
    const pool = await pgPool();
    // The balance arithmetic (derive.ts balanceCents) in SQL, register rule
    // included, so the append happens only while that much is still owed
    // back: two taps, or two tabs, cannot record the same refund twice.
    const res = await pool.query(
      `UPDATE workroom_orders
       SET data = data || jsonb_build_object('refunds', COALESCE(data->'refunds', '[]'::jsonb) || $2::jsonb)
       WHERE id = $1 AND data->'payment' IS NOT NULL
         AND $3::numeric <= (
           WITH m AS (
             SELECT ROUND((data->>'subtotal')::numeric * 100) AS sub,
                    ((data->'payment'->>'totalCents')::numeric - (data->'payment'->>'feeCents')::numeric)
                      + COALESCE((SELECT SUM((t->>'totalCents')::numeric - (t->>'feeCents')::numeric) FROM jsonb_array_elements(COALESCE(data->'topUps', '[]'::jsonb)) t), 0) AS collected,
                    -- refunds against the ticket (a kept one is money back while the ticket stands)
                    COALESCE((SELECT SUM((f->>'cents')::numeric) FROM jsonb_array_elements(COALESCE(data->'refunds', '[]'::jsonb)) f WHERE COALESCE(f->>'kept', 'false') <> 'true'), 0) AS refunded,
                    -- everything that went back, kept or not
                    COALESCE((SELECT SUM((f->>'cents')::numeric) FROM jsonb_array_elements(COALESCE(data->'refunds', '[]'::jsonb)) f), 0) AS back
           )
           -- owed back by the ticket, never more than the shop still holds (derive.ts balanceCents)
           SELECT CASE WHEN data->'payment'->>'method' = 'register'
                       THEN LEAST(collected - refunded - sub, GREATEST(0, collected - back), GREATEST(0, COALESCE((data->'payment'->>'ticketCents')::numeric, sub) - sub) - refunded)
                       ELSE LEAST(collected - refunded - sub, GREATEST(0, collected - back)) END
           FROM m)
       RETURNING id`,
      [id, JSON.stringify([r]), r.cents],
    );
    return res.rows.length > 0;
  },
  async addKeptRefund(id, r) {
    const pool = await pgPool();
    // Appended only while that much of what was paid (every charge as it
    // was made) has not already gone back, so two taps record it once
    // and nothing is refunded past what was taken.
    const res = await pool.query(
      `UPDATE workroom_orders
       SET data = data || jsonb_build_object('refunds', COALESCE(data->'refunds', '[]'::jsonb) || $2::jsonb)
       WHERE id = $1 AND data->'payment' IS NOT NULL AND data->'payment'->>'refundedAt' IS NULL
         AND $3::numeric <= (
           (data->'payment'->>'totalCents')::numeric
           + COALESCE((SELECT SUM((t->>'totalCents')::numeric) FROM jsonb_array_elements(COALESCE(data->'topUps', '[]'::jsonb)) t), 0)
           - COALESCE((SELECT SUM((f->>'cents')::numeric) FROM jsonb_array_elements(COALESCE(data->'refunds', '[]'::jsonb)) f), 0))
       RETURNING id`,
      [id, JSON.stringify([{ ...r, kept: true }]), r.cents],
    );
    return res.rows.length > 0;
  },
  async getDrawerCount(day) {
    const pool = await pgPool();
    const r = await pool.query(`SELECT data FROM workroom_drawer WHERE day = $1`, [day]);
    return r.rows.length ? (r.rows[0].data as DrawerCount) : null;
  },
  async getDrawerCountBefore(day) {
    const pool = await pgPool();
    const r = await pool.query(`SELECT data FROM workroom_drawer WHERE day < $1 ORDER BY day DESC LIMIT 1`, [day]);
    return r.rows.length ? (r.rows[0].data as DrawerCount) : null;
  },
  async setDrawerCount(d) {
    const pool = await pgPool();
    await pool.query(
      `INSERT INTO workroom_drawer (day, data) VALUES ($1, $2) ON CONFLICT (day) DO UPDATE SET data = EXCLUDED.data`,
      [d.day, JSON.stringify(d)],
    );
  },
  async setOrderLines(id, lines, subtotal) {
    const pool = await pgPool();
    await pool.query(
      `UPDATE workroom_orders SET data = data || jsonb_build_object('lines', $2::jsonb, 'subtotal', $3::numeric) WHERE id = $1`,
      [id, JSON.stringify(lines), subtotal],
    );
  },
  async markOrderRefunded(id) {
    const pool = await pgPool();
    // jsonb_set, not ||: the stamp goes INSIDE the existing payment object.
    // The payment-exists guard keeps a stray call from minting a payment
    // out of a bare refund stamp; the not-yet-stamped guard and RETURNING
    // say whether this call was the transition (same shape as the print
    // stamp above).
    const r = await pool.query(
      `UPDATE workroom_orders
       SET data = jsonb_set(data, '{payment,refundedAt}', to_jsonb($2::bigint))
       WHERE id = $1 AND data->'payment' IS NOT NULL AND data->'payment'->>'refundedAt' IS NULL
       RETURNING id`,
      [id, Date.now()],
    );
    return r.rows.length > 0;
  },
  async clearHandPayments(id) {
    const pool = await pgPool();
    // Guarded in SQL: the first payment by hand with no Square id, and no
    // top-up that is anything else; then both keys leave the blob.
    const r = await pool.query(
      `UPDATE workroom_orders
       SET data = (data - 'payment') - 'topUps'
       WHERE id = $1
         AND data->'payment'->>'method' = 'other'
         AND COALESCE(data->'payment'->>'via', '') <> 'credit'
         AND COALESCE(data->'payment'->>'squarePaymentId', '') = ''
         AND COALESCE(jsonb_array_length(data->'refunds'), 0) = 0
         AND NOT EXISTS (
           SELECT 1 FROM jsonb_array_elements(COALESCE(data->'topUps', '[]'::jsonb)) t
           WHERE t->>'method' <> 'other' OR COALESCE(t->>'squarePaymentId', '') <> '' OR COALESCE(t->>'via', '') = 'credit'
         )
       RETURNING id`,
      [id],
    );
    return r.rows.length > 0;
  },
  async listOrderContacts() {
    const pool = await pgPool();
    // A projection, not rows: named contact and address fields, never the
    // card messages, notes, or lines that make the full jsonb blobs heavy.
    const r = await pool.query(
      `SELECT data->>'name' AS name, data->>'phone' AS phone, data->>'email' AS email,
              data->>'fulfillment' AS fulfillment, data->>'recipient' AS recipient,
              COALESCE(data->>'company', '') AS company,
              COALESCE(data->>'business', '') AS business,
              COALESCE(data->>'recipientPhone', '') AS recipient_phone,
              COALESCE(data->>'account', 'false') AS account, COALESCE(data->>'taxExempt', 'false') AS tax_exempt, COALESCE(data->>'taxId', '') AS tax_id, COALESCE(data->>'thirdParty', 'false') AS third_party,
              data->>'street' AS street, data->>'town' AS town, data->>'zip' AS zip, data->'billTo' AS bill_to, created_at
       FROM workroom_orders WHERE status <> 'canceled' AND COALESCE(data->>'quick', 'false') <> 'true' AND data->>'voided' IS NULL ORDER BY created_at DESC LIMIT 5000`,
    );
    return r.rows.map((row) => ({
      name: (row.name as string) ?? "",
      phone: (row.phone as string) ?? "",
      email: (row.email as string) ?? "",
      createdAt: Number(row.created_at),
      fulfillment: row.fulfillment === "pickup" ? ("pickup" as const) : ("delivery" as const),
      recipient: (row.recipient as string) ?? "",
      company: (row.company as string) ?? "",
      business: (row.business as string) ?? "",
      recipientPhone: (row.recipient_phone as string) ?? "",
      account: row.account === "true",
      taxExempt: row.tax_exempt === "true",
      taxId: (row.tax_id as string) ?? "",
      thirdParty: row.third_party === "true",
      street: (row.street as string) ?? "",
      town: (row.town as string) ?? "",
      zip: (row.zip as string) ?? "",
      ...(row.bill_to && typeof row.bill_to === "object" ? { billTo: row.bill_to as BillTo } : {}),
    }));
  },
  async addStemEvent(e) {
    const pool = await pgPool();
    await pool.query(`INSERT INTO workroom_stems (id, created_at, data) VALUES ($1, $2, $3)`, [
      e.id,
      e.createdAt,
      JSON.stringify(e),
    ]);
  },
  async listStemEvents(days) {
    const pool = await pgPool();
    // Same newest-first-inside-the-LIMIT shape as listOrders: at the cap it
    // is the oldest events that fall off, never today's log.
    const r = await pool.query(
      `SELECT data FROM (
         SELECT data, created_at FROM workroom_stems WHERE created_at >= $1
         ORDER BY created_at DESC LIMIT 5000
       ) t ORDER BY created_at ASC`,
      [cutoff(days)],
    );
    return r.rows.map((row) => row.data as StemEvent);
  },
  async deleteStemEvent(id) {
    const pool = await pgPool();
    await pool.query(`DELETE FROM workroom_stems WHERE id = $1`, [id]);
  },
  async upsertRecipe(r) {
    const pool = await pgPool();
    await pool.query(
      `INSERT INTO workroom_recipes (slug, data) VALUES ($1, $2)
       ON CONFLICT (slug) DO UPDATE SET data = $2`,
      [r.slug, JSON.stringify(r)],
    );
  },
  async listRecipes() {
    const pool = await pgPool();
    const r = await pool.query(`SELECT data FROM workroom_recipes`);
    return r.rows.map((row) => row.data as Recipe);
  },
  async upsertQuote(q) {
    const pool = await pgPool();
    await pool.query(
      `INSERT INTO workroom_quotes (id, updated_at, data) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET updated_at = $2, data = $3`,
      [q.id, q.updatedAt, JSON.stringify(q)],
    );
  },
  async listQuotes() {
    const pool = await pgPool();
    const r = await pool.query(`SELECT data FROM workroom_quotes ORDER BY updated_at DESC LIMIT 500`);
    return r.rows.map((row) => row.data as Quote);
  },
  async getQuote(id) {
    const pool = await pgPool();
    const r = await pool.query(`SELECT data FROM workroom_quotes WHERE id = $1`, [id]);
    return r.rows[0] ? (r.rows[0].data as Quote) : null;
  },
  async deleteQuote(id) {
    const pool = await pgPool();
    await pool.query(`DELETE FROM workroom_quotes WHERE id = $1`, [id]);
  },
  async upsertSquareSale(s) {
    const pool = await pgPool();
    // DO UPDATE, not DO NOTHING: Square redelivers on any non-2xx, and a
    // later delivery can carry a corrected payment. Same id, newest wins.
    // EXCEPT A LINK MADE BY HAND (register-tie.ts): Square writes about a
    // payment again (a refund in its dashboard is a payment.updated), and
    // the sale itself names no order, so the newer copy would cut the tie
    // and the money would be a walk-in again beside the order it paid.
    await pool.query(
      `INSERT INTO square_sales (id, created_at, data) VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (id) DO UPDATE SET data = CASE WHEN square_sales.data->>'tied' = 'hand'
         THEN $3::jsonb || jsonb_build_object('workroomOrderId', square_sales.data->'workroomOrderId', 'tied', 'hand')
         ELSE $3::jsonb END`,
      [s.id, s.createdAt, JSON.stringify(s)],
    );
  },
  async getSquareSale(id) {
    const pool = await pgPool();
    const r = await pool.query(`SELECT data FROM square_sales WHERE id = $1`, [id]);
    return (r.rows[0]?.data as SquareSale | undefined) ?? null;
  },
  async listUnlinkedSquareSales(days, limit, cents) {
    const pool = await pgPool();
    // The amount is compared as JSON, so a row with no number in it is
    // simply not a match (a cast would stop the whole list).
    const r = await pool.query(
      `SELECT data FROM square_sales WHERE created_at >= $1 AND COALESCE(data->>'workroomOrderId', '') = ''
         AND ($3::int IS NULL OR data->'totalCents' = to_jsonb($3::int))
       ORDER BY created_at DESC, id COLLATE "C" DESC LIMIT $2`,
      [cutoff(days), limit, cents ?? null],
    );
    return r.rows.map((row) => row.data as SquareSale);
  },
  async listHandTiedSquareSales(orderId) {
    const pool = await pgPool();
    const r = await pool.query(
      `SELECT data FROM square_sales WHERE data->>'workroomOrderId' = $1::text AND data->>'tied' = 'hand' ORDER BY created_at DESC LIMIT 50`,
      [orderId],
    );
    return r.rows.map((row) => row.data as SquareSale);
  },
  async linkSquareSale(id, orderId) {
    const pool = await pgPool();
    const r = await pool.query(
      `UPDATE square_sales SET data = data || jsonb_build_object('workroomOrderId', $2::text, 'tied', 'hand')
       WHERE id = $1 AND (COALESCE(data->>'workroomOrderId', '') = '' OR (data->>'workroomOrderId' = $2::text AND data->>'tied' = 'hand'))
       RETURNING id`,
      [id, orderId],
    );
    return r.rows.length > 0;
  },
  async unlinkSquareSale(id, orderId) {
    const pool = await pgPool();
    const r = await pool.query(
      `UPDATE square_sales SET data = (data - 'workroomOrderId') - 'tied'
       WHERE id = $1 AND data->>'workroomOrderId' = $2::text AND data->>'tied' = 'hand' RETURNING id`,
      [id, orderId],
    );
    return r.rows.length > 0;
  },
  async tieRegisterPayment(id, s, as) {
    const pool = await pgPool();
    let plan: TiePlan = { ok: false, status: 409, error: "That did not save: the order changed on another screen. Reload and look at the card." };
    // Compare and swap, and one more look when the row moved in between.
    for (let tries = 0; tries < 2; tries++) {
      const r = await pool.query(`SELECT data FROM workroom_orders WHERE id = $1`, [id]);
      const o = r.rows[0]?.data as WorkroomOrder | undefined;
      if (!o) return { ok: false, status: 404, error: "No such order." };
      plan = planTie(o, s, as);
      if (!plan.ok) return plan;
      const w = await pool.query(
        `UPDATE workroom_orders SET data = $2::jsonb WHERE id = $1 AND data = $3::jsonb RETURNING id`,
        [id, JSON.stringify(plan.next), JSON.stringify(o)],
      );
      if (w.rows.length) return plan;
    }
    return { ok: false, status: 409, error: "That did not save: the order changed on another screen. Reload and look at the card." };
  },
  async untieRegisterPayment(id, saleId) {
    const pool = await pgPool();
    for (let tries = 0; tries < 2; tries++) {
      const r = await pool.query(`SELECT data FROM workroom_orders WHERE id = $1`, [id]);
      const o = r.rows[0]?.data as WorkroomOrder | undefined;
      if (!o) return { ok: false, status: 404, error: "No such order." };
      const plan = planUntie(o, saleId);
      if (!plan.ok) return plan;
      const w = await pool.query(
        `UPDATE workroom_orders SET data = $2::jsonb WHERE id = $1 AND data = $3::jsonb RETURNING id`,
        [id, JSON.stringify(plan.next), JSON.stringify(o)],
      );
      if (w.rows.length) return plan;
    }
    return { ok: false, status: 409, error: "That did not change: the order moved on another screen. Reload and look at the card." };
  },
  async listSquareSales(days) {
    const pool = await pgPool();
    const r = await pool.query(
      `SELECT data FROM square_sales WHERE created_at >= $1 ORDER BY created_at DESC LIMIT 5000`,
      [cutoff(days)],
    );
    return r.rows.map((row) => row.data as SquareSale);
  },
  async listReportSales(days, before, limit) {
    const pool = await pgPool();
    // The memory copy's rule: no order id on the ring (absent or empty).
    const r = await pool.query(
      `SELECT id, created_at, data FROM square_sales
       WHERE created_at >= $1 AND COALESCE(data->>'workroomOrderId', '') = ''
         AND ($2::bigint IS NULL OR created_at < $2::bigint OR (created_at = $2::bigint AND id COLLATE "C" < $3::text))
       ORDER BY created_at DESC, id COLLATE "C" DESC LIMIT $4`,
      [cutoff(days), before?.at ?? null, before?.id ?? "", limit + 1],
    );
    return cutPage(
      r.rows,
      limit,
      (row) => ({ at: Number(row.created_at), id: row.id as string }),
      (row) => toReportSale(row.data as SquareSale),
    );
  },
  async upsertVariety(v) {
    const pool = await pgPool();
    await pool.query(
      `INSERT INTO workroom_varieties (name, data) VALUES ($1, $2)
       ON CONFLICT (name) DO UPDATE SET data = $2`,
      [v.name, JSON.stringify(v)],
    );
  },
  async listVarieties() {
    const pool = await pgPool();
    const r = await pool.query(`SELECT data FROM workroom_varieties ORDER BY name ASC LIMIT 2000`);
    return r.rows.map((row) => row.data as Variety);
  },
  async deleteVariety(name) {
    const pool = await pgPool();
    await pool.query(`DELETE FROM workroom_varieties WHERE name = $1`, [name]);
  },
  async upsertWeeklyOrder(o) {
    const pool = await pgPool();
    await pool.query(
      `INSERT INTO workroom_weekly_orders (id, updated_at, data) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET updated_at = $2, data = $3`,
      [o.id, o.updatedAt, JSON.stringify(o)],
    );
  },
  async listWeeklyOrders(limit) {
    const pool = await pgPool();
    const r = await pool.query(
      `SELECT data FROM workroom_weekly_orders ORDER BY updated_at DESC LIMIT $1`,
      [Math.min(limit, 200)],
    );
    return r.rows.map((row) => row.data as WeeklyOrder);
  },
  async getWeeklyOrder(id) {
    const pool = await pgPool();
    const r = await pool.query(`SELECT data FROM workroom_weekly_orders WHERE id = $1`, [id]);
    return r.rows[0] ? (r.rows[0].data as WeeklyOrder) : null;
  },
  async deleteWeeklyOrder(id) {
    const pool = await pgPool();
    await pool.query(`DELETE FROM workroom_weekly_orders WHERE id = $1`, [id]);
  },
  async upsertPlantItem(p) {
    const pool = await pgPool();
    await pool.query(
      `INSERT INTO workroom_plants (slug, data) VALUES ($1, $2)
       ON CONFLICT (slug) DO UPDATE SET data = $2`,
      [p.slug, JSON.stringify(p)],
    );
  },
  async listPlantItems() {
    const pool = await pgPool();
    const r = await pool.query(`SELECT data FROM workroom_plants ORDER BY data->>'name' ASC LIMIT 500`);
    return r.rows.map((row) => row.data as PlantItem);
  },
  async deletePlantItem(slug) {
    const pool = await pgPool();
    await pool.query(`DELETE FROM workroom_plants WHERE slug = $1`, [slug]);
  },
  async getSquareTokens() {
    const pool = await pgPool();
    const r = await pool.query(`SELECT data FROM square_oauth WHERE id = 'owner'`);
    return r.rows[0] ? (r.rows[0].data as SquareTokens) : null;
  },
  async setSquareTokens(t) {
    const pool = await pgPool();
    await pool.query(
      `INSERT INTO square_oauth (id, data) VALUES ('owner', $1)
       ON CONFLICT (id) DO UPDATE SET data = $1`,
      [JSON.stringify(t)],
    );
  },
  async clearSquareTokens() {
    const pool = await pgPool();
    await pool.query(`DELETE FROM square_oauth WHERE id = 'owner'`);
  },
  async addAgreementAcceptance(a) {
    const pool = await pgPool();
    await pool.query(`INSERT INTO agreement_acceptances (id, created_at, data) VALUES ($1, $2, $3)`, [
      a.id,
      a.createdAt,
      JSON.stringify(a),
    ]);
  },
  async listAgreementAcceptances() {
    const pool = await pgPool();
    const r = await pool.query(`SELECT data FROM agreement_acceptances ORDER BY created_at DESC LIMIT 100`);
    return r.rows.map((row) => row.data as AgreementAcceptance);
  },
  async upsertPhotoSubmission(p) {
    const pool = await pgPool();
    await pool.query(
      `INSERT INTO photo_submissions (slug, created_at, data) VALUES ($1, $2, $3)
       ON CONFLICT (slug) DO UPDATE SET created_at = $2, data = $3`,
      [p.slug, p.createdAt, JSON.stringify(p)],
    );
  },
  async listPhotoSubmissions() {
    const pool = await pgPool();
    const r = await pool.query(`SELECT data FROM photo_submissions ORDER BY created_at DESC LIMIT 200`);
    return r.rows.map((row) => row.data as PhotoSubmission);
  },
  async upsertContacts(list) {
    const pool = await pgPool();
    // Multi-row inserts in chunks: 17,000 single statements over a pooled
    // serverless connection is the slow way to say the same thing.
    const CHUNK = 400;
    let written = 0;
    for (let i = 0; i < list.length; i += CHUNK) {
      const slice = list.slice(i, i + CHUNK);
      const values: unknown[] = [];
      const tuples = slice.map((c, j) => {
        const b = j * 6;
        values.push(c.id, c.kind, contactSearchText(c), c.phone.replace(/\D/g, ""), c.createdAt, JSON.stringify(c));
        return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6})`;
      });
      await pool.query(
        `INSERT INTO workroom_contacts (id, kind, search, phone_digits, created_at, data) VALUES ${tuples.join(", ")}
         ON CONFLICT (id) DO UPDATE SET kind = EXCLUDED.kind, search = EXCLUDED.search, phone_digits = EXCLUDED.phone_digits, data = EXCLUDED.data`,
        values,
      );
      written += slice.length;
    }
    return written;
  },
  async searchContacts(kind, q, limit) {
    const needle = q.trim().toLowerCase();
    const digits = needle.replace(/\D/g, "");
    if (!needle) return [];
    const pool = await pgPool();
    // A scan of a few thousand short rows is milliseconds; no trigram
    // extension to depend on. Escape the LIKE wildcards in what was typed.
    const esc = needle.replace(/[\\%_]/g, (m) => `\\${m}`);
    const r = await pool.query(
      `SELECT data FROM workroom_contacts
       WHERE kind = $1 AND (search LIKE '%' || $2 || '%' ESCAPE '\\' OR ($3 <> '' AND phone_digits LIKE '%' || $3 || '%'))
       ORDER BY created_at DESC LIMIT $4`,
      [kind, esc, digits.length >= 3 ? digits : "", limit],
    );
    return r.rows.map((row) => row.data as Contact);
  },
  async countContacts() {
    const pool = await pgPool();
    const r = await pool.query(`SELECT kind, count(*)::int AS n FROM workroom_contacts GROUP BY kind`);
    const out = { customer: 0, recipient: 0 };
    for (const row of r.rows) if (row.kind === "customer" || row.kind === "recipient") out[row.kind as "customer" | "recipient"] = Number(row.n);
    return out;
  },
  async listCatalogProducts() {
    const pool = await pgPool();
    const r = await pool.query(`SELECT data FROM catalog_products`);
    return r.rows.map((row) => row.data as Product);
  },
  async upsertCatalogProduct(p) {
    const pool = await pgPool();
    await pool.query(
      `INSERT INTO catalog_products (slug, updated_at, data) VALUES ($1, $2, $3)
       ON CONFLICT (slug) DO UPDATE SET updated_at = EXCLUDED.updated_at, data = EXCLUDED.data`,
      [p.slug, Date.now(), JSON.stringify(p)],
    );
  },
  async insertCatalogProduct(p) {
    const pool = await pgPool();
    const r = await pool.query(
      `INSERT INTO catalog_products (slug, updated_at, data) VALUES ($1, $2, $3)
       ON CONFLICT (slug) DO NOTHING
       RETURNING slug`,
      [p.slug, Date.now(), JSON.stringify(p)],
    );
    return r.rows.length === 1;
  },
  async seedCatalogProducts(list) {
    if (list.length === 0) return;
    const pool = await pgPool();
    const now = Date.now();
    await pool.query(
      `INSERT INTO catalog_products (slug, updated_at, data)
       SELECT s, $2::bigint, d::jsonb FROM unnest($1::text[], $3::text[]) AS t(s, d)
       ON CONFLICT (slug) DO NOTHING`,
      [list.map((p) => p.slug), now, list.map((p) => JSON.stringify(p))],
    );
  },
  async seedCatalogCategories(list) {
    if (list.length === 0) return;
    const pool = await pgPool();
    await pool.query(
      `INSERT INTO catalog_categories (slug, position, data)
       SELECT s, pos, d::jsonb FROM unnest($1::text[], $2::int[], $3::text[]) AS t(s, pos, d)
       ON CONFLICT (slug) DO NOTHING`,
      [list.map((r) => r.category.slug), list.map((r) => r.position), list.map((r) => JSON.stringify(r.category))],
    );
  },
  async listCatalogCategories() {
    const pool = await pgPool();
    const r = await pool.query(`SELECT data, position FROM catalog_categories ORDER BY position ASC, slug ASC`);
    return r.rows.map((row) => ({ category: row.data as Category, position: Number(row.position) }));
  },
  async upsertCatalogCategory(c, position) {
    const pool = await pgPool();
    await pool.query(
      `INSERT INTO catalog_categories (slug, position, data) VALUES ($1, $2, $3)
       ON CONFLICT (slug) DO UPDATE SET position = EXCLUDED.position, data = EXCLUDED.data`,
      [c.slug, position, JSON.stringify(c)],
    );
  },
  async deleteCatalogCategory(slug) {
    const pool = await pgPool();
    await pool.query(`DELETE FROM catalog_categories WHERE slug = $1`, [slug]);
  },
  async putCatalogPhoto(key, bytes, w, h) {
    const pool = await pgPool();
    await pool.query(
      `INSERT INTO catalog_photos (key, bytes, w, h, updated_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (key) DO UPDATE SET bytes = EXCLUDED.bytes, w = EXCLUDED.w, h = EXCLUDED.h, updated_at = EXCLUDED.updated_at`,
      [key, bytes, w, h, Date.now()],
    );
  },
  async getCatalogPhoto(key) {
    const pool = await pgPool();
    const r = await pool.query(`SELECT bytes, w, h, updated_at FROM catalog_photos WHERE key = $1`, [key]);
    const row = r.rows[0];
    if (!row) return null;
    return { bytes: row.bytes as Buffer, w: Number(row.w), h: Number(row.h), updatedAt: Number(row.updated_at) };
  },
};

export function getStore(): Store {
  return connectionString() ? postgresStore : memoryStore;
}
