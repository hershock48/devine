import { resolveSquare, squareApp } from "@/lib/square/oauth";
import { square, squareConfig, SquareError } from "@/lib/square/client";
import { NextResponse } from "next/server";
import { deliveryFeeFor, fiveDigitZip, site } from "@/lib/site";
import { deliveryLabel } from "@/lib/delivery-miles";
import { isWorkroomAuthed, isWorkroomOwner, LOCKED_ERROR } from "@/lib/workroom/auth";
import { getStore, newId, type DeliveredWhy, type OrderStatus, type WorkroomLine, type WorkroomOrder } from "@/lib/workroom/store";
import { duplicateMessage, looksLikeDuplicate, sameDelivery } from "@/lib/workroom/duplicate";
import { getCatalog } from "@/lib/catalog-live";
import { balanceCents, deliveryLineName, isDeliveryLine, isTaxLine, normalizeVariety, squareMoney, withTaxLine, refundableCents } from "@/lib/workroom/derive";
import { INITIALS_ERROR } from "@/lib/workroom/initials";
import { accountEmailFor, ownEmail } from "@/lib/workroom/account-email";
import { looksLikeEmail, QUICK_EMAIL_ERROR } from "@/lib/workroom/receipt-words";
import { sendDeliveredEmail, sendRefundEmail, sendWorkroomReceipt } from "@/lib/intake";

/**
 * The board's orders. GET lists the last 60 days (a wedding sits on the board
 * for weeks; a birthday for a day). POST creates a phone/walk-in order — the
 * counter's version of the web checkout. PATCH moves one along.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STATUSES: OrderStatus[] = ["hold", "new", "confirmed", "made", "out", "done", "canceled"];

export async function GET(req: Request) {
  if (!(await isWorkroomAuthed())) return NextResponse.json({ error: LOCKED_ERROR }, { status: 401 });
  // The board reads its 60 days; the dashboard's year view asks for 400.
  const params = new URL(req.url).searchParams;
  const days = Math.min(400, Math.max(1, Math.round(Number(params.get("days"))) || 60));
  const store = getStore();
  // The Accounts tab asks for account orders only (open ones never age
  // off the list, the store's own rule, so a year-old unpaid account
  // order is still here) and has no use for the contacts projection.
  const accountOnly = params.get("account") === "1";
  // REMOVED ORDERS, for the owner's dashboard: the ones taken off the
  // books as written up twice, with who did it, where Put it back lives.
  if (params.get("voided") === "1") {
    if (!(await isWorkroomOwner())) return NextResponse.json({ error: "The owner's PIN opens this." }, { status: 403 });
    return NextResponse.json({ orders: await getStore().listVoidedOrders(200) });
  }
  const [all, contacts] = await Promise.all([store.listOrders(days), accountOnly ? Promise.resolve([]) : store.listOrderContacts()]);
  const orders = accountOnly ? all.filter((o) => o.account) : all;
  // contacts spans the whole history, so "her third order this year" still
  // counts after the first two age off the 60-day board.
  return NextResponse.json({ orders, contacts, backend: store.backend });
}

/** "board" when the cash sale is one this workroom created in Square (its
    order carries this order's id, or a group's "batch:" id), "register" when
    Square's record says otherwise, "unknown" when Square could not be asked,
    "missing" when Square has no such sale in the account connected now.
    "board" only when this deployment has no Square at all (no app, no env
    token: a local copy, a test). A deployment WITH Square whose grant is
    dead or unreadable answers "unknown": failing open there would let a
    register ring through on the one day the check cannot run. */
async function whoMadeCash(paymentId: string, orderId: string): Promise<"board" | "register" | "unknown" | "missing"> {
  const cfg = await resolveSquare().catch(() => null);
  if (!cfg) return squareApp() || squareConfig() ? "unknown" : "board";
  const ask = async (): Promise<"board" | "register"> => {
    const got = await square<{ payment?: { order_id?: string } }>(cfg, "GET", `/v2/payments/${encodeURIComponent(paymentId)}`);
    const squareOrder = got.payment?.order_id;
    if (!squareOrder) return "register";
    const { order } = await square<{ order?: { reference_id?: string } }>(cfg, "GET", `/v2/orders/${encodeURIComponent(squareOrder)}`);
    const ref = order?.reference_id ?? "";
    return ref === orderId || ref.startsWith("batch:") ? "board" : "register";
  };
  try {
    // Square hanging must not hold the screen until the function dies.
    return await Promise.race([ask(), new Promise<never>((_, no) => setTimeout(() => no(new Error("Square took longer than 8s")), 8000))]);
  } catch (err) {
    console.error(`[devine] take-back: Square could not be asked about ${paymentId}`, err);
    if (err instanceof SquareError && (err.status === 404 || err.status === 403)) return "missing";
    return "unknown";
  }
}

const str = (v: unknown, max: number): string => (typeof v === "string" ? v.trim().slice(0, max) : "");


type ParsedBody = { fields: Omit<WorkroomOrder, "id" | "number" | "source" | "status" | "createdAt" | "payment" | "canceledFrom" | "madeBy">; } | { error: string };

/**
 * One reading of a written-up order, shared by POST (new) and PUT (edit),
 * so an edited order is parsed by exactly the rules that made it.
 */
/** The stem library's prices, read once per request and shared by every
    order on a write-up (a ten-stop sale with by-stems pieces read the
    whole table ten times before this). */
type PriceCache = { stemPrices: Map<string, number> | null };
async function parseBody(p: Record<string, unknown>, cache: PriceCache = { stemPrices: null }, lock?: Map<string, { each: number; name: string }>): Promise<ParsedBody> {
  /*
    Catalog lines are re-priced from the catalog, same rule as the web checkout.
    Custom lines ("casket spray, $250") keep the typed price: the person typing
    is the shop, and half of what a florist sells has no catalog entry.
  */
  /*
    BUILT BY STEMS (Katy, 2026-10-06): a line may carry parts, variety and
    stem count, and then its price is the sum of stems times her per-stem
    retail from the stem library, never the catalog price and never a
    number the browser sent. This is the wedding builder's arithmetic at
    the counter, for Designer's Choice and custom pieces. A variety the
    library does not price is refused by name rather than priced at zero:
    a $0 rose on a $100 arrangement is the kind of wrong that ships.
  */
  const priceParts = async (rawParts: unknown): Promise<{ parts: WorkroomLine["parts"]; each: number } | { error: string } | null> => {
    if (!Array.isArray(rawParts) || rawParts.length === 0) return null;
    if (!cache.stemPrices) {
      cache.stemPrices = new Map();
      for (const v of await getStore().listVarieties()) {
        if (v.sellStem != null && v.sellStem > 0) cache.stemPrices.set(v.name, v.sellStem);
      }
    }
    const stemPrices = cache.stemPrices;
    const parts: { variety: string; stems: number }[] = [];
    const unpriced: string[] = [];
    let cents = 0;
    for (const rp of rawParts.slice(0, 30)) {
      const r = (rp ?? {}) as Record<string, unknown>;
      const variety = normalizeVariety(str(r.variety, 80));
      const stems = Math.min(999, Math.max(0, Math.round(Number(r.stems) || 0)));
      if (!variety || stems === 0) continue;
      const price = stemPrices.get(variety);
      if (price === undefined) unpriced.push(variety);
      else cents += Math.round(price * 100) * stems;
      parts.push({ variety, stems });
    }
    if (parts.length === 0) return null;
    if (unpriced.length) return { error: `No per-stem price in the stem library for: ${unpriced.join(", ")}. Add it on the Inventory tab, then try again.` };
    return { parts, each: cents / 100 };
  };

  // THE OWNER'S PRICES OR NO TICKET: a write-up never prices from the
  // seed file because the database blinked (catalog-live.ts, strict).
  let catalog: Awaited<ReturnType<typeof getCatalog>>;
  try {
    catalog = await getCatalog({ strict: true });
  } catch {
    return { error: "The catalog could not be read just now, so nothing was written up. Try again in a moment." };
  }
  const lines: WorkroomLine[] = [];
  for (const l of (Array.isArray(p.lines) ? p.lines : []).slice(0, 40)) {
    if (!l || typeof l !== "object") continue;
    const raw = l as Record<string, unknown>;
    const qty = Math.min(99, Math.max(1, Math.round(Number(raw.qty) || 1)));
    const slug = str(raw.slug, 80);
    const product = catalog.bySlug.get(slug);
    const built = await priceParts(raw.parts);
    if (built && "error" in built) return { error: built.error };
    // Parts were sent but none had a flower and a count: the form refuses
    // this first; the route refuses it too rather than writing a $0 piece.
    if (!built && Array.isArray(raw.parts) && !product && !(Number(raw.each) > 0)) {
      return { error: `"${str(raw.name, 120) || "An item"}" is marked by stems but has no flowers with a count. Add one, or give it a price.` };
    }
    if (product) {
      lines.push(built ? { slug, name: product.name, qty, each: built.each, parts: built.parts } : { slug, name: lock?.get(slug)?.name ?? product.name, qty, each: lock?.get(slug)?.each ?? product.price });
    } else {
      const name = str(raw.name, 120) || (built ? "Custom arrangement" : "");
      const each = built ? built.each : Math.max(0, Math.round((Number(raw.each) || 0) * 100) / 100);
      // Food (a candy bar, a tin of tea not in the catalog): untaxed, and
      // the mark rides on the line so every reading of it agrees.
      const food = raw.food === true ? { food: true as const } : {};
      if (name) lines.push(built ? { slug: null, name, qty, each, parts: built.parts, ...food } : { slug: null, name, qty, each, ...food });
    }
  }
  const name = str(p.name, 120);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(str(p.date, 10)) ? str(p.date, 10) : "";
  if (!name || !date || lines.length === 0) {
    // A quick sale has its name and date filled in by the route, so its
    // only possible miss is the items.
    return { error: "An order needs a name, a date, and at least one item (pick a product or type a custom one with a price)." };
  }
  /*
    THE DELIVERY FEE IS A LINE ON THE TICKET, set while the order is rung up
    (Katy, 2026-10-06 meeting: the zip sheet is the default, and the person
    on the phone can change it while quoting the price). The form sends the
    number it showed, sheet or adjusted; a missing number falls back to the
    sheet, and a zip off the sheet with nothing typed gets no line, which
    the pay route also leaves alone (that fee is the call's business). 0 is
    a real answer ("no charge for delivery") and writes a $0 line, so the
    pay route does not later append the sheet fee over the top of it.
  */
  const fulfillment = p.fulfillment === "pickup" ? "pickup" : "delivery";
  const zip = fiveDigitZip(str(p.zip, 10));
  if (fulfillment === "delivery") {
    const typed = typeof p.deliveryFee === "number" && Number.isFinite(p.deliveryFee) && p.deliveryFee >= 0 ? p.deliveryFee : undefined;
    const fee = typed !== undefined ? Math.round(typed * 100) / 100 : deliveryFeeFor(zip);
    // By the mile (2026-12): when the form's fee is the by-the-mile price
    // it sends the miles too, and the line says them ("Delivery (49015,
    // 12.4 miles)"). A label only; the fee is the number the form showed.
    const miles = typed !== undefined && typeof p.deliveryMiles === "number" && Number.isFinite(p.deliveryMiles) && p.deliveryMiles >= 0 && p.deliveryMiles <= 200 ? p.deliveryMiles : undefined;
    if (fee !== undefined) lines.push({ slug: null, name: miles !== undefined ? deliveryLabel(zip, { by: "mile", miles, fee }) : deliveryLineName(zip), qty: 1, each: fee });
  }
  // NEEDED BY: HH:MM on the clock, "9:30" padded to "09:30", anything
  // else refused in words rather than dropped, so a time the form showed
  // cannot quietly vanish from the saved order.
  const neededByRaw = str(p.neededBy, 8);
  const neededByMatch = /^(\d{1,2}):(\d{2})$/.exec(neededByRaw);
  const neededBy = neededByMatch ? `${neededByMatch[1].padStart(2, "0")}:${neededByMatch[2]}` : "";
  if (neededByRaw && (!neededByMatch || Number(neededByMatch[1]) > 23 || Number(neededByMatch[2]) > 59)) {
    return { error: "The needed-by time did not read as a time. Use the clock picker, or clear it." };
  }
  // SALES TAX, as a line (Kevin, 2026-10-14: on every order). Computed
  // here from the items, so the quote pads, the phone form and an edit
  // all tax by one rule; a tax line that arrived with a quote is replaced.
  // Tax exempt means no line at all, and the box is remembered.
  // A quote pad states its tax (its own rate, on the unrounded piece
  // money); the phone form does not, and the route computes it.
  const account = p.account === true;
  const taxExempt = p.taxExempt === true;
  // A third-party order (Tribute): no tax line either, the service bills
  // its own customer for it; kept apart from exempt on the record.
  const thirdParty = p.thirdParty === true && !taxExempt;
  const stated = typeof p.tax === "number" && Number.isFinite(p.tax) && p.tax >= 0 ? p.tax : undefined;
  const taxed = withTaxLine(lines, taxExempt || thirdParty, stated);
  lines.splice(0, lines.length, ...taxed);
  // WHO TOOK IT (Katy, 2026-10-14): initials, two or three letters, on
  // every order written up here, so a question later knows who to ask.
  // Required, not merely asked for: an order with nobody's name on it is
  // the one nobody can answer for. An edit keeps asking (the form carries
  // the original initials, so the person fixing a typo is not re-blamed).
  // Checked whole, not clipped first: "KEVIN" is refused, not stored as KEV.
  const takenBy = str(p.takenBy, 12).toUpperCase();
  if (!/^[A-Z]{2,3}$/.test(takenBy)) return { error: INITIALS_ERROR };
  // Where the bill goes, when the counter typed one (Katy, 2026-11-09).
  const bt = p.billTo && typeof p.billTo === "object" ? (p.billTo as Record<string, unknown>) : null;
  const billTo = bt && [bt.street, bt.town, bt.state, bt.zip].some((v) => typeof v === "string" && v.trim())
    ? { street: str(bt.street, 160), town: str(bt.town, 80), ...(/^[A-Za-z]{2}$/.test(str(bt.state, 20)) ? { state: str(bt.state, 20).toUpperCase() } : {}), zip: str(bt.zip, 12) }
    : null;
  return {
    fields: {
      takenBy,
      batchId: /^[A-Za-z0-9_-]{4,48}$/.test(str(p.batchId, 48)) ? str(p.batchId, 48) : "",
      account,
      taxExempt,
      taxId: taxExempt ? str(p.taxId, 40) : "",
      thirdParty,
      poNumber: str(p.poNumber, 40),
      billTo: billTo ?? undefined,
      name,
      business: str(p.business, 120),
      phone: str(p.phone, 40),
      email: str(p.email, 160),
      fulfillment,
      recipient: str(p.recipient, 120),
      recipientPhone: fulfillment === "delivery" ? str(p.recipientPhone, 40) : "",
      company: str(p.company, 120),
      street: str(p.street, 160),
      town: str(p.town, 80),
      zip,
      date,
      neededBy,
      occasion: str(p.occasion, 40),
      cardMessage: str(p.cardMessage, site.cardMessageMax),
      notes: str(p.notes, 600),
      lines,
      subtotal: Math.round(lines.reduce((s, l) => s + l.each * l.qty, 0) * 100) / 100,
    },
  };
}

/** A DELIVERY NEEDS THE RECIPIENT'S PHONE (Katy, 2026-12-14), the same rule
    and words as the write-up form's own check. Asked of that form's new
    orders (the `deliveries` list) and NOT of a flat new one: those come
    from the wedding and funeral quote pads, which deliver to a venue and
    have no recipient phone to give. An edit may not take the phone off, or
    turn a pickup into a delivery without one; a delivery that never had
    one can still be edited. */
const needsRecipientPhone = (f: { fulfillment: string; recipientPhone?: string }) => f.fulfillment === "delivery" && !f.recipientPhone;
const RECIPIENT_PHONE_ERROR = "A delivery needs the recipient's phone number, for the driver.";

/** EVERY WRITE-UP NEEDS THE SENDER'S ADDRESS (Katy, 2026-12-21: "We need
    that due to charge backs from credit card fraud. Can you make that a
    mandatory field in the form please?"). The customer's own address,
    where their card is billed; the order's billTo. Asked of the write-up
    form's new orders (the `deliveries` list), like the recipient's phone,
    and not of a quick sale or a flat new one from the quote pads. An edit
    may not take it off; an order that never had one can still be edited.
    The state is the form's to ask for: a screen left open since before
    the rule has no box for it, and must still be able to save. */
const needsSenderAddress = (f: { billTo?: { street: string; town: string; zip: string } | null }) => !f.billTo || !f.billTo.street || !f.billTo.town || !f.billTo.zip;
/* For a NEW write-up, only a screen left open since before the rule ever
   reads this (the new form checks first), so it says how to finish on
   THAT form, where the address sits behind a tick box, without losing
   what was typed. */
const SENDER_ADDRESS_ERROR = "This order needs the sender's address. On this screen, tick \"The bill goes to a different address\" under Account and tax, fill in the street, town and zip, and save again. Refresh the page afterward to get the new form.";
/* An EDIT that would take the address off, or leave it short. The new
   form reaches this too: a screen opened on an order before another
   screen added its address saves from what it saw, with the boxes blank.
   Either way the answer is to look at the order as it stands. */
const SENDER_ADDRESS_KEEP_ERROR = "This order has a sender's address, and this save would leave it without a street, town or zip. Refresh the page to see the order as it stands, then make your change again.";

/** A DV- number nobody on the board has. Same shape as the email tickets,
    P for phone so the two streams cannot collide. A thousand values per
    date is few enough that a busy holiday would repeat one, so each
    candidate is checked against the board before it is used. */
async function freshNumber(date: string, taken: Set<string>): Promise<string> {
  const mmdd = date.slice(5).replace("-", "");
  for (let tries = 0; tries < 4; tries++) {
    const candidate = `DV-${mmdd}-P${String(Math.floor(Math.random() * 1000)).padStart(3, "0")}`;
    if (taken.has(candidate)) continue;
    if (!(await getStore().getOrderByNumber(candidate).catch(() => null))) {
      taken.add(candidate);
      return candidate;
    }
  }
  // Four digits, checked the same way: two orders on one write-up must
  // never draw the same number, nor one already on the board.
  for (;;) {
    const fallback = `DV-${mmdd}-P${String(Math.floor(Math.random() * 10000)).padStart(4, "0")}`;
    if (taken.has(fallback)) continue;
    if (await getStore().getOrderByNumber(fallback).catch(() => null)) continue;
    taken.add(fallback);
    return fallback;
  }
}

/**
 * ONE SALE, ONE OR MORE ORDERS (Kevin, 2026-10-14: "oaklawn hospital calls
 * and they want to place multiple orders, but use one card"). The form
 * sends the customer once and a `deliveries` list, one entry per recipient
 * or stop; each entry becomes its own order (its own ticket, card, driver
 * stub and make-list line, because the workroom makes and drives them one
 * at a time) and all of them share a batch id, so the board can take one
 * card for the lot and the customer gets one receipt. A flat body (the
 * quote pads, a single write-up) is one delivery. Adding to a group that
 * is already on the board sends that group's batch id.
 */
export async function POST(req: Request) {
  if (!(await isWorkroomAuthed())) return NextResponse.json({ error: LOCKED_ERROR }, { status: 401 });
  const raw = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!raw) return NextResponse.json({ error: "Malformed." }, { status: 400 });
  /*
    A QUICK SALE (Kevin, 2026-10-14: "when someone walks in and just
    purchases something small it just goes through and we don't have to
    ask them a million questions"). The panel sends items, initials and
    the tax-exempt box, nothing else; the route fills in the rest: a
    pickup for "Walk-in", dated today, born DONE because it walked out
    the door, one order and never a group. No phone and no email, so no
    receipt goes out and nothing is waiting to print. Paid right after,
    by the pay route, from the same panel.
  */
  // An allowlist, not the body with holes punched in it: only the three
  // things the panel asks for ride through, so a stated tax, a tax ID, a
  // delivery fee or any field added later cannot slip onto a walk-in.
  const quick = raw.quick === true;
  // A quick sale's name and date are the route's; its only possible miss
  // is the items, said in its own words before the shared parse.
  if (quick && (!Array.isArray(raw.lines) || raw.lines.length === 0)) {
    return NextResponse.json({ error: "A quick sale needs at least one item (pick a product or type a custom one with a price)." }, { status: 400 });
  }
  const p: Record<string, unknown> = quick
    ? { lines: raw.lines, taxExempt: raw.taxExempt, takenBy: raw.takenBy, email: raw.email, name: "Walk-in", fulfillment: "pickup", date: site.todayISO() }
    : raw;
  const stops: Record<string, unknown>[] = Array.isArray(p.deliveries)
    ? p.deliveries.map((d) => (d && typeof d === "object" ? (d as Record<string, unknown>) : {}))
    : [p];
  if (stops.length === 0) return NextResponse.json({ error: "Nothing to write up: add at least one order." }, { status: 400 });
  if (stops.length > 20) return NextResponse.json({ error: "Twenty orders at most on one write-up. Put the rest on a second one." }, { status: 400 });
  // Every entry is read by the one set of rules before anything is written,
  // so a typo in the fourth delivery stops the whole sale and nothing is
  // half on the board. The error names the order it is about.
  // The customer's own fields come from the body, never from an entry:
  // one sale is one customer, one way of paying, one receipt address.
  const shared: Record<string, unknown> = {};
  for (const k of ["name", "business", "phone", "email", "takenBy", "account", "taxExempt", "taxId", "thirdParty", "poNumber", "billTo", "batchId", "tax", "hold"]) {
    if (k in p) shared[k] = p[k];
  }
  const cache: PriceCache = { stemPrices: null };
  const parsedAll: Extract<ParsedBody, { fields: unknown }>["fields"][] = [];
  for (let i = 0; i < stops.length; i++) {
    const parsed = await parseBody({ ...stops[i], ...shared }, cache);
    if ("error" in parsed) {
      return NextResponse.json({ error: stops.length > 1 ? `Order ${i + 1}: ${parsed.error}` : parsed.error }, { status: 400 });
    }
    if (Array.isArray(p.deliveries) && needsRecipientPhone(parsed.fields)) {
      return NextResponse.json({ error: stops.length > 1 ? `Order ${i + 1}: ${RECIPIENT_PHONE_ERROR}` : RECIPIENT_PHONE_ERROR }, { status: 400 });
    }
    // One customer, one address: said once, not per order.
    if (Array.isArray(p.deliveries) && needsSenderAddress(parsed.fields)) return NextResponse.json({ error: SENDER_ADDRESS_ERROR }, { status: 400 });
    parsedAll.push(parsed.fields);
  }
  // A $0 quick sale would be born done, never paid, and so invisible on
  // the board (nothing owed, nothing finished). The panel refuses it in
  // the same words; the route refuses it too.
  if (quick && parsedAll[0].lines.some((l) => !isTaxLine(l) && !(l.each > 0))) {
    return NextResponse.json({ error: "A quick sale needs a price on every item." }, { status: 400 });
  }
  if (quick && parsedAll[0].email && !looksLikeEmail(parsedAll[0].email)) {
    return NextResponse.json({ error: QUICK_EMAIL_ERROR }, { status: 400 });
  }
  // WRITTEN UP TWICE, CAUGHT AT THE DOOR (Katy, 2026-11-02; the rule is in
  // duplicate.ts). Same customer, same recipient, same day as an order
  // already open: refused with the number, and the form offers to insist
  // (force) when it really is a second order for that day. A quick sale
  // has nobody to match. An edit (PUT) is the same order and never comes
  // through here.
  if (!quick && raw.force !== true) {
    // Two entries on this write-up for one recipient on one day first:
    // the same slip, before the board is even asked.
    for (let i = 1; i < parsedAll.length; i++) {
      const j = parsedAll.slice(0, i).findIndex((e) => sameDelivery(e, parsedAll[i]));
      if (j >= 0) {
        const who = parsedAll[i].recipient || parsedAll[i].name;
        return NextResponse.json(
          { error: `Orders ${j + 1} and ${i + 1} on this write-up are both for ${who} on ${parsedAll[i].date}. If they are two different pieces for the same day, write it up anyway.`, duplicate: { id: "", number: `order ${j + 1}`, name: parsedAll[i].name, recipient: parsedAll[i].recipient, date: parsedAll[i].date } },
          { status: 409 },
        );
      }
    }
    const open = await getStore().listOrders(60);
    for (let i = 0; i < parsedAll.length; i++) {
      const dup = looksLikeDuplicate(parsedAll[i], open);
      if (dup) {
        return NextResponse.json(
          { error: duplicateMessage(dup), duplicate: { id: dup.id, number: dup.number, name: dup.name, recipient: dup.recipient, date: dup.date } },
          { status: 409 },
        );
      }
    }
  }
  const now = Date.now();
  const ids = parsedAll.map(() => newId("wr"));
  // The group: the one the form was adding to, else the first order's own
  // id when there are several, else none (a single order is not a group).
  const batchId = parsedAll[0].batchId || (ids.length > 1 ? ids[0] : "");
  const taken = new Set<string>();
  const orders: WorkroomOrder[] = [];
  for (let i = 0; i < parsedAll.length; i++) {
    orders.push({
      id: ids[i],
      number: await freshNumber(parsedAll[i].date, taken),
      source: "phone",
      // A phone order is born confirmed: the shop is already talking to the
      // customer, which is the whole thing "confirmed" means here. ON HOLD
      // (Katy, 2026-10-12) is the exception: written up with questions still
      // open, parked until someone finishes it. A group holds together,
      // and is then finished one card at a time, on whatever days the
      // questions close; each sends its own receipt as it is released.
      status: p.hold === true ? "hold" : quick ? "done" : "confirmed",
      ...parsedAll[i],
      ...(quick ? { quick: true } : {}),
      batchId,
      // A millisecond apart, so "order 2 of 3" is the second one typed,
      // on every reload (the store lists by creation time).
      createdAt: now + i,
    });
  }
  const placed: WorkroomOrder[] = [];
  for (const order of orders) {
    try {
      await getStore().createOrder(order);
      placed.push(order);
    } catch (err) {
      console.error(`[devine] write-up failed after ${placed.length} of ${orders.length}:`, err);
      // What landed is real and gets its receipt; the form drops those
      // entries and retries the rest into the same group.
      if (placed.length && placed[0].email && placed[0].status !== "hold") await sendWorkroomReceipt(placed);
      return NextResponse.json(
        {
          error: placed.length
            ? `${placed.map((o) => o.number).join(", ")} went on the board; order ${placed.length + 1} did not save. The form keeps the rest: look it over and put them on again.`
            : "That did not save. Look it over and try again.",
          orders: placed,
        },
        { status: 500 },
      );
    }
  }
  // The form asks for an email "for their receipt"; this is the receipt,
  // one for the whole sale. Best-effort and awaited; a bounced copy never
  // fails the write-up. Not for a held order: nothing has been promised yet.
  // Nor for a quick sale: it is paid in the next breath, and the payment
  // sends the one receipt (two went out before 2026-12-16, the first of
  // them before any money was taken).
  if (!quick && orders[0].email && orders[0].status !== "hold") await sendWorkroomReceipt(orders);
  return NextResponse.json({ ok: true, order: orders[0], orders });
}

/**
 * EDITING A WRITTEN-UP ORDER (Katy, 2026-10-12, from the on-hold story:
 * "she went back in, found the order that was on hold, edited it and
 * finished it"). Allowed while the order is on hold, new, or confirmed and
 * unpaid: nothing has been made and no money has moved, so the ticket is
 * still a conversation. Once it is made, paid, out or done, the ticket is
 * a record and the counter writes a fresh one. The number, source, who
 * made it and the created time survive the edit; everything typed is
 * re-read by the same rules as a new order. A held order released here
 * becomes confirmed and gets its receipt then.
 */
export async function PUT(req: Request) {
  if (!(await isWorkroomAuthed())) return NextResponse.json({ error: LOCKED_ERROR }, { status: 401 });
  const p = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const id = p && typeof p.id === "string" ? p.id : "";
  if (!p || !id) return NextResponse.json({ error: "Malformed." }, { status: 400 });
  const existing = await getStore().getOrder(id);
  if (!existing) return NextResponse.json({ error: "No such order." }, { status: 404 });
  if (existing.voided) return NextResponse.json({ error: "That order was removed as written up twice. Put it back from the dashboard first." }, { status: 409 });
  // EDITABLE UNTIL CANCELED (Kevin, 2026-10-14): a paid, made or
  // delivered order can still take a tax ID, a new address, a longer
  // card message or another item. The payment taken stays what it was;
  // the balance after the edit is derive.ts's to say, and the board and
  // the ticket show it. Only a canceled order is a closed book.
  if (existing.status === "canceled") return NextResponse.json({ error: "That order is canceled. Uncancel it first, or write up a new one." }, { status: 409 });
  // THE PRICE AN ORDER WAS WRITTEN AT IS THE PRICE IT KEEPS. The form sends
  // a catalog line as its slug and a count, and the parse prices it from
  // the catalog; now that the owner can change a price any afternoon
  // (Products tab), an address fix on a paid $65 order must not turn its
  // line into $70 and leave a $5 balance. A line whose design was already
  // on the order keeps its each; a design added by this edit takes today's.
  const lock = new Map(existing.lines.filter((l) => l.slug && !l.parts).map((l) => [l.slug as string, { each: l.each, name: l.name }]));
  const parsed = await parseBody(p, undefined, lock);
  if ("error" in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 });
  if (needsRecipientPhone(parsed.fields) && !needsRecipientPhone(existing)) return NextResponse.json({ error: RECIPIENT_PHONE_ERROR }, { status: 400 });
  if (needsSenderAddress(parsed.fields) && !needsSenderAddress(existing)) return NextResponse.json({ error: SENDER_ADDRESS_KEEP_ERROR }, { status: 400 });
  // Hold is for a ticket nobody has made or paid yet; anywhere else the
  // status stays where it is.
  const canHold = !existing.payment && ["hold", "new", "confirmed"].includes(existing.status);
  const status: OrderStatus = p.hold === true && canHold ? "hold" : existing.status === "hold" ? "confirmed" : existing.status;
  // A quick sale stays one only while it is still anonymous: give the
  // walk-in a name, a phone, an email, or make it a delivery, and it is
  // an ordinary order again (printable, suggestible, groupable).
  // An email alone (for the receipt, Katy 2026-12-14) keeps a walk-in a
  // walk-in; a name, a phone or a delivery makes it an order.
  const stillQuick = existing.quick && parsed.fields.name === "Walk-in" && !parsed.fields.phone && parsed.fields.fulfillment === "pickup";
  const order: WorkroomOrder = { ...existing, ...parsed.fields, status, quick: stillQuick ? true : undefined };
  await getStore().replaceOrder(order);
  if (existing.status === "hold" && status === "confirmed" && order.email) await sendWorkroomReceipt(order);
  return NextResponse.json({ ok: true, order });
}

export async function PATCH(req: Request) {
  if (!(await isWorkroomAuthed())) return NextResponse.json({ error: LOCKED_ERROR }, { status: 401 });
  const p = (await req.json().catch(() => ({}))) as {
    id?: unknown; status?: unknown; markRefunded?: unknown; unmarkPaid?: unknown; refunded?: unknown; refund?: unknown; reversePayment?: unknown; how?: unknown; reason?: unknown; deliveryFee?: unknown; uncancel?: unknown; madeBy?: unknown; takenBy?: unknown; account?: unknown;
    void?: unknown; unvoid?: unknown; by?: unknown;
    dropOff?: unknown; attempt?: unknown; from?: unknown;
  };
  const id = typeof p.id === "string" ? p.id : "";
  // REMOVE A DUPLICATE (Katy, 2026-11-02: "is there a way to delete a
  // duplicate order after it's put on account?"). Not a cancel and not a
  // delete: the order leaves every list (store.ts hides it) and stays in
  // the database for the owner's dashboard, which can put it back. Only
  // an order the shop wrote up, with no money on it: a web order is the
  // customer's, and anything paid is refunded through the cancel path,
  // never hidden. Initials, same as writing one up.
  if (p.void === true) {
    if (!id) return NextResponse.json({ error: "Malformed." }, { status: 400 });
    const by = typeof p.by === "string" ? p.by.trim().toUpperCase() : "";
    if (!/^[A-Z]{2,3}$/.test(by)) return NextResponse.json({ error: INITIALS_ERROR }, { status: 400 });
    const o = await getStore().getOrder(id);
    if (!o) return NextResponse.json({ error: "No such order." }, { status: 404 });
    if (o.voided) return NextResponse.json({ error: "Already removed." }, { status: 409 });
    if (o.source !== "phone") return NextResponse.json({ error: "A website order is the customer's. Cancel it instead." }, { status: 409 });
    if (o.payment || (o.topUps?.length ?? 0) > 0) return NextResponse.json({ error: "Money is on this one. Cancel it instead, and refund it from the card." }, { status: 409 });
    // A payment was taken back on it: its record stays on the books.
    if ((o.reversedPayments ?? []).length) return NextResponse.json({ error: "A payment was taken back on this order, so it stays on the books with that record. Cancel it instead if it is not wanted." }, { status: 409 });
    await getStore().patchOrder(id, { voided: { at: Date.now(), by } });
    return NextResponse.json({ ok: true });
  }
  if (p.unvoid === true) {
    if (!id) return NextResponse.json({ error: "Malformed." }, { status: 400 });
    const o = await getStore().getOrder(id);
    if (!o) return NextResponse.json({ error: "No such order." }, { status: 404 });
    if (!o.voided) return NextResponse.json({ error: "That order is not removed." }, { status: 409 });
    await getStore().patchOrder(id, { voided: null });
    return NextResponse.json({ ok: true });
  }
  // A REMOVED ORDER STAYS STILL. A tab opened before someone removed it can
  // still send its id; nothing below (uncancel included) may move it, bill
  // it or change its fee while it is off the books. Put it back from the
  // dashboard first.
  if (id) {
    const cur = await getStore().getOrder(id);
    if (cur?.voided) return NextResponse.json({ error: "That order was removed as written up twice. Put it back from the dashboard first." }, { status: 409 });
  }
  // UNCANCEL (Katy, 2026-10-06): a canceled order goes back to the status
  // it was canceled from, or to confirmed when that was never recorded
  // (orders canceled before this shipped). Refused once the money has been
  // refunded: the PAID badge would lie, and a refunded sale is a closed
  // book; the counter writes that one up again.
  if (p.uncancel === true) {
    if (!id) return NextResponse.json({ error: "Malformed." }, { status: 400 });
    const o = await getStore().getOrder(id);
    if (!o) return NextResponse.json({ error: "No such order." }, { status: 404 });
    if (o.status !== "canceled") return NextResponse.json({ error: "That order is not canceled." }, { status: 409 });
    if (o.payment?.refundedAt) {
      return NextResponse.json({ error: "Its payment was refunded, so this one stays canceled. Write it up again." }, { status: 409 });
    }
    const back: OrderStatus = o.canceledFrom && o.canceledFrom !== "canceled" ? o.canceledFrom : "confirmed";
    await getStore().patchOrder(id, { status: back });
    return NextResponse.json({ ok: true, status: back });
  }
  // ON OR OFF ACCOUNT, after the fact (Katy, 2026-10-14). Unpaid orders
  // only: a paid order is settled, and "on account" means billed instead.
  if (typeof p.account === "boolean") {
    if (!id) return NextResponse.json({ error: "Malformed." }, { status: 400 });
    const o = await getStore().getOrder(id);
    if (!o) return NextResponse.json({ error: "No such order." }, { status: 404 });
    if (o.payment) return NextResponse.json({ error: "Already paid; it is settled, not on account." }, { status: 409 });
    if (o.status === "canceled") return NextResponse.json({ error: "That order is canceled." }, { status: 409 });
    await getStore().patchOrder(id, { account: p.account });
    return NextResponse.json({ ok: true, account: p.account });
  }
  // INITIALS alone (fixing or adding who made it, or who took it, after
  // the fact: a typo in the taker's initials would otherwise be permanent
  // once the order is made or paid, exactly when the field matters).
  const madeBy = typeof p.madeBy === "string" ? p.madeBy.trim().toUpperCase().slice(0, 4) : undefined;
  const takenBy = typeof p.takenBy === "string" ? p.takenBy.trim().toUpperCase() : undefined;
  if (takenBy !== undefined && !/^[A-Z]{2,3}$/.test(takenBy)) return NextResponse.json({ error: INITIALS_ERROR }, { status: 400 });
  if (p.status === undefined && (madeBy !== undefined || takenBy !== undefined)) {
    if (!id) return NextResponse.json({ error: "Malformed." }, { status: 400 });
    await getStore().patchOrder(id, { ...(madeBy !== undefined ? { madeBy } : {}), ...(takenBy !== undefined ? { takenBy } : {}) });
    return NextResponse.json({ ok: true });
  }
  // COULD NOT DELIVER (the driver's list, 2026-12-22): nobody home, a
  // locked lobby, a wrong address. The try is written on the order with
  // its time and what happened, and the order stays where it is: still
  // out, still on the list, until it is delivered or brought back.
  if (p.status === undefined && p.attempt !== undefined) {
    const note = typeof p.attempt === "string" ? p.attempt.trim().replace(/\s+/g, " ").slice(0, 200) : "";
    if (!id || !note) return NextResponse.json({ error: "Say what happened, in a few words." }, { status: 400 });
    const o = await getStore().getOrder(id);
    if (!o || o.voided) return NextResponse.json({ error: "No such order." }, { status: 404 });
    if (o.fulfillment !== "delivery") return NextResponse.json({ error: "A pickup order has no delivery to try." }, { status: 400 });
    if (o.status === "done" || o.status === "canceled") return NextResponse.json({ error: `That order is already ${o.status === "done" ? "delivered" : "canceled"}.` }, { status: 409 });
    const tries = o.attempts ?? [];
    const last = tries[tries.length - 1];
    // The same words again inside a minute are a second tap, not a
    // second try.
    if (!(last && last.note === note && Date.now() - last.at < 60_000)) {
      await getStore().patchOrder(id, { attempts: [...tries, { at: Date.now(), note }].slice(-20) });
    }
    return NextResponse.json({ ok: true });
  }
  // Adjusting the delivery fee on an order already on the board (Katy,
  // 2026-10-06): web orders arrive with no delivery line and phone orders
  // with the sheet's, and either may need changing before the card is
  // taken. Replaces the Delivery line (or adds one) and recomputes the
  // subtotal. On a paid order too (2026-10-15): the balance then says what
  // is still due or owed back, and the card asks for the refund.
  if (p.deliveryFee !== undefined) {
    const fee = typeof p.deliveryFee === "number" && Number.isFinite(p.deliveryFee) && p.deliveryFee >= 0 ? Math.round(p.deliveryFee * 100) / 100 : null;
    if (!id || fee === null) return NextResponse.json({ error: "A delivery fee is a number, zero or more." }, { status: 400 });
    const o = await getStore().getOrder(id);
    if (!o) return NextResponse.json({ error: "No such order." }, { status: 404 });
    if (o.fulfillment !== "delivery") return NextResponse.json({ error: "A pickup order has no delivery fee." }, { status: 400 });
    if (o.status === "canceled") return NextResponse.json({ error: "That order is canceled." }, { status: 409 });
    // A paid ticket's fee can still change (Katy, 2026-10-15: the customer
    // picks up instead): the card then says what is owed back, and the
    // refund is marked once Square has given it.
    const lines: WorkroomLine[] = [...o.lines.filter((l) => !isDeliveryLine(l)), { slug: null, name: deliveryLineName(o.zip), qty: 1, each: fee }];
    const subtotal = Math.round(lines.reduce((s, l) => s + l.each * l.qty, 0) * 100) / 100;
    await getStore().setOrderLines(id, lines, subtotal);
    return NextResponse.json({ ok: true, lines, subtotal });
  }

  // The refund attestation: the shop says the Square refund happened, and
  // the money-to-return section clears. Guarded in the store to orders
  // that actually carry a payment. The customer hears that it is done
  // (Kevin, 2026-10-14): once, on the mark that actually transitions, so
  // a second tap or an order already stamped sends nothing. Best-effort
  // after the stamp is safely stored.
  // A REFUND WHILE THE TICKET STANDS (Katy, 2026-11-09: "how can she
  // refund? full or partial or even refunding delivery. She does it on
  // Square, but wants to do it for her workroom for her books"). The
  // money goes back where it came from (the Square dashboard for a card,
  // the till for cash, a check); this records that it did, with a reason,
  // and the ticket is left as written. It is the record, not the refund:
  // the workroom still moves no money out.
  if (p.refund && typeof p.refund === "object") {
    if (!id) return NextResponse.json({ error: "Malformed." }, { status: 400 });
    const r = p.refund as Record<string, unknown>;
    const o = await getStore().getOrder(id);
    if (!o) return NextResponse.json({ error: "No such order." }, { status: 404 });
    if (!o.payment) return NextResponse.json({ error: "That order has no payment to refund from." }, { status: 409 });
    if (o.status === "canceled") return NextResponse.json({ error: "A canceled order is refunded whole: use the refund button on its card." }, { status: 409 });
    if (o.payment.refundedAt) return NextResponse.json({ error: "That payment was already refunded whole." }, { status: 409 });
    if (balanceCents(o) < 0) return NextResponse.json({ error: `This order already shows ${(-balanceCents(o) / 100).toFixed(2)} to give back after a change. Mark that on its card first.` }, { status: 409 });
    const cents = typeof r.cents === "number" ? Math.round(r.cents) : NaN;
    if (!Number.isInteger(cents) || cents <= 0) return NextResponse.json({ error: "The refund has to be more than zero." }, { status: 400 });
    const left = refundableCents(o);
    if (cents > left) return NextResponse.json({ error: left > 0 ? `Only ${(left / 100).toFixed(2)} of what was paid is left to refund.` : "Everything paid on this order has already gone back." }, { status: 409 });
    const how = r.how === "square" || r.how === "hand" || r.how === "check" ? r.how : squareMoney(o) ? "square" : "hand";
    // "Through Square" is only true where Square holds some of the money;
    // on a check or a by-hand order the day sheet would file it wrong.
    if (how === "square" && !squareMoney(o)) return NextResponse.json({ error: "None of this order's money went through Square (it was paid by check or by hand), so the refund is cash or a check." }, { status: 400 });
    const reason = str(r.reason, 120);
    if (!reason) return NextResponse.json({ error: "Say what the refund is for (late delivery, wrong flowers, the delivery fee)." }, { status: 400 });
    const now = Date.now();
    if ((o.refunds ?? []).some((x) => x.kept && x.cents === cents && x.note === reason && now - x.at < 60_000)) {
      return NextResponse.json({ error: "That refund was recorded a moment ago (another screen, or a second tap). Reload and look at the card; record it again in a minute if it really is a second one." }, { status: 409 });
    }
    const written = await getStore().addKeptRefund(id, { at: now, cents, how, note: reason, kept: true });
    if (!written) return NextResponse.json({ error: "That did not record: it may already be on the order. Reload the board and look at the card." }, { status: 409 });
    // The note says where the money really went (review, 2026-11-09: a
    // card-paid order refunded in cash told the customer to watch their card).
    if (o.email) await sendRefundEmail(o, cents, { how, all: cents === left });
    return NextResponse.json({ ok: true });
  }
  // PART OF IT GIVEN BACK (Katy, 2026-10-15: "refund a delivery off of an
  // order... we did it off Square but I also want to run it through our
  // system so they match up"). The shop refunds in Square; this records
  // that it did, for the amount the card said was owed back, so the
  // balance returns to zero and the order leaves "Money to return".
  if (typeof p.refunded === "number") {
    if (!id) return NextResponse.json({ error: "Malformed." }, { status: 400 });
    const o = await getStore().getOrder(id);
    if (!o) return NextResponse.json({ error: "No such order." }, { status: 404 });
    if (!o.payment) return NextResponse.json({ error: "That order has no payment to refund from." }, { status: 409 });
    if (o.status === "canceled") return NextResponse.json({ error: "A canceled order is refunded whole: use \"Refunded in Square\" on its card." }, { status: 409 });
    const cents = Math.round(p.refunded);
    const owedBack = -balanceCents(o);
    if (!Number.isInteger(cents) || cents <= 0) return NextResponse.json({ error: "The refund has to be more than zero." }, { status: 400 });
    if (cents > owedBack) return NextResponse.json({ error: owedBack > 0 ? `Only ${(owedBack / 100).toFixed(2)} is owed back on this order.` : "Nothing is owed back on this order." }, { status: 409 });
    // Where the money went back from: Square for a card, cash or register
    // payment; by hand (cash or a check) for a by-hand mark.
    // Said by the counter when it knows (cash out of the drawer on a cash
    // order, a check): the day sheet's drawer count depends on it.
    const how = p.how === "check" ? "check" : p.how === "hand" ? "hand" : squareMoney(o) ? "square" : "hand";
    const why = str(p.reason, 120);
    const written = await getStore().addOrderRefund(id, { at: Date.now(), cents, how, note: why || (how === "square" ? "Refunded from the Square dashboard" : how === "check" ? "Given back by check" : "Given back in cash") });
    if (!written) return NextResponse.json({ error: "That refund is already recorded, or more than is owed back. Reload the board and look at the card." }, { status: 409 });
    // The customer hears that it is done (Kevin, 2026-10-14), for a part
    // as for the whole.
    if (o.email) await sendRefundEmail(o, cents, { how });
    return NextResponse.json({ ok: true });
  }
  // A PAYMENT RECORDED BY MISTAKE, TAKEN BACK (Katy, 2026-11-13: "Can you
  // reverse the cash payment for DV-1026-P649?"). Cash recorded at the
  // board, a check or a by-hand mark, one at a time, with initials; the
  // order owes again and keeps the record (derive.ts takeBackPayment). A
  // card or a register ring is real money, refunded in Square, not here.
  if (p.reversePayment && typeof p.reversePayment === "object") {
    if (!id) return NextResponse.json({ error: "Malformed." }, { status: 400 });
    const m = p.reversePayment as Record<string, unknown>;
    const match = { at: Number(m.at), method: str(m.method, 12), totalCents: Number(m.totalCents) };
    if (!Number.isFinite(match.at) || !Number.isInteger(match.totalCents)) return NextResponse.json({ error: "Which payment?" }, { status: 400 });
    // Checked whole, not clipped first: "KEVIN" is refused, not stored as KEV.
    const by = str(p.by, 12).toUpperCase();
    if (!/^[A-Z]{2,3}$/.test(by)) return NextResponse.json({ error: INITIALS_ERROR }, { status: 400 });
    const o = await getStore().getOrder(id);
    if (!o) return NextResponse.json({ error: "No such order." }, { status: 404 });
    if (o.status === "canceled") return NextResponse.json({ error: "That order is canceled, so its money goes back as a refund: Refunded in Square, or Mark refunded." }, { status: 409 });
    const all = [o.payment, ...(o.topUps ?? [])].filter(Boolean) as NonNullable<typeof o.payment>[];
    const target = all.find((q) => q.at === match.at && q.method === match.method && q.totalCents === match.totalCents);
    if (!target) return NextResponse.json({ error: "That payment is not on this order any more. Reload and look at the card." }, { status: 409 });
    if (target.method === "card" || target.method === "register") {
      return NextResponse.json({ error: "That payment went through a card or the register, so the money is real. Refund it from the Square dashboard instead." }, { status: 409 });
    }
    if (target.via === "credit") return NextResponse.json({ error: "That was credit moved from another order, so it stays." }, { status: 409 });
    if (target.rung) return NextResponse.json({ error: "That cash was rung on the Square register, so it is real. Refund it from the Square dashboard instead." }, { status: 409 });
    // Taking back cash takes a figure off the day it was recorded: the
    // owner's call, with the owner's PIN.
    if (target.method === "cash" && !(await isWorkroomOwner())) return NextResponse.json({ error: "Taking back cash needs the owner's PIN. Lock the workroom and open it with the owner's PIN." }, { status: 403 });
    // WHO MADE THE CASH SALE, asked of Square itself: cash recorded at the
    // board is a Square order this workroom created, carrying the order's id
    // (or a group's "batch:" id); cash rung on the register is not. Cash
    // recorded before register rings were marked (target.rung) carries no
    // mark, so Square's own record decides. Asked whenever Square is set up.
    if (target.method === "cash" && target.squarePaymentId) {
      const made = await whoMadeCash(target.squarePaymentId, o.id);
      if (made === "register") return NextResponse.json({ error: "Square says that cash was rung on the register, so it is real. Refund it from the Square dashboard instead." }, { status: 409 });
      if (made === "unknown") return NextResponse.json({ error: "Square could not be asked about that sale just now, so nothing changed. Try again in a minute; if it keeps saying this, check Square is connected on the Dashboard." }, { status: 503 });
      if (made === "missing") return NextResponse.json({ error: "Square has no record of that sale in the account connected now, so nothing changed. Call Glazed Web to straighten it out." }, { status: 409 });
    }
    if (o.payment?.refundedAt || (o.refunds ?? []).length) {
      return NextResponse.json({ error: "Money was already given back on this order, so its payments stay as they are. Call Glazed Web to straighten it out." }, { status: 409 });
    }
    const note = target.method === "cash" ? "Cash recorded by mistake" : target.via === "check" ? "Check recorded by mistake" : target.via === "ach" ? "Direct deposit recorded by mistake" : "Marked paid by mistake";
    const next = await getStore().reversePayment(id, match, { at: Date.now(), by, note });
    if (!next) return NextResponse.json({ error: "That did not change: the order moved on another screen. Reload and look at the card." }, { status: 409 });
    return NextResponse.json({ ok: true, order: next, squareRefund: target.method === "cash" && !!target.squarePaymentId ? target.totalCents : 0 });
  }
  // UNDO A BY-HAND MARK (Katy, 2026-10-15: two account orders marked "Paid
  // another way" that nobody had paid). Only a mark with no Square money
  // behind it can be taken back; a card or cash payment is real and stays.
  if (p.unmarkPaid === true) {
    if (!id) return NextResponse.json({ error: "Malformed." }, { status: 400 });
    const o = await getStore().getOrder(id);
    if (!o) return NextResponse.json({ error: "No such order." }, { status: 404 });
    if (!o.payment) return NextResponse.json({ error: "That order is not marked paid." }, { status: 409 });
    // A refunded mark is a closed book (the customer was told): it stays.
    if (o.payment.refundedAt) return NextResponse.json({ error: "That payment was marked refunded, so it stays as it is." }, { status: 409 });
    // Part of it was given back already: the mark is a record now, not a slip.
    if ((o.refunds ?? []).length) return NextResponse.json({ error: "Part of that payment was refunded, so the paid mark stays." }, { status: 409 });
    // Credit moved here from another order left a record on that order
    // too; taking this half back would lose the customer's money.
    if ([o.payment, ...(o.topUps ?? [])].some((q) => q.via === "credit")) return NextResponse.json({ error: "Part of this was credit moved from another order, so the paid mark stays." }, { status: 409 });
    const cleared = await getStore().clearHandPayments(id);
    if (!cleared) {
      return NextResponse.json(
        {
          error: squareMoney(o)
            ? "That payment is Square's record (a card, cash or a register ring), so it cannot be undone here. If it was wrong, refund it from the Square dashboard."
            : "That did not change. Reload the board and look at the card.",
        },
        { status: 409 },
      );
    }
    return NextResponse.json({ ok: true });
  }
  if (p.markRefunded === true) {
    if (!id) return NextResponse.json({ error: "Malformed." }, { status: 400 });
    const o = await getStore().getOrder(id);
    if (!o) return NextResponse.json({ error: "No such order." }, { status: 404 });
    // Only a canceled order is refunded whole; anything else still has
    // its money, and the note would tell the customer a thing that is
    // not so.
    if (o.status !== "canceled") return NextResponse.json({ error: "Only a canceled order is marked refunded." }, { status: 409 });
    const changed = await getStore().markOrderRefunded(id);
    // Everything had already gone back: nothing to tell the customer.
    if (changed && o?.email && refundableCents(o) > 0) await sendRefundEmail(o);
    return NextResponse.json({ ok: true });
  }

  const status = STATUSES.includes(p.status as OrderStatus) ? (p.status as OrderStatus) : null;
  if (!id || !status) return NextResponse.json({ error: "Malformed." }, { status: 400 });
  // Looked up by id, not scanned from a windowed list: the old 60-day scan
  // quietly skipped the checks for any order older than its window.
  const before = await getStore().getOrder(id);
  if (!before) return NextResponse.json({ error: "No such order." }, { status: 404 });
  // A SCREEN THAT IS BEHIND (the driver's list, 2026-12-22). The list is
  // read once a minute and tapped from a van; between the two the shop
  // can cancel an order or another phone can deliver it. A tap that says
  // which status it saw (`from`) is refused when the order has moved on,
  // so a stale "Out the door" cannot bring a canceled order back or reopen
  // a delivered one (and send its email twice). A tap asking for where
  // the order already is has nothing left to do. The board sends no
  // `from` and is as it was.
  if (typeof p.from === "string" && before.status !== p.from) {
    if (before.status === status) return NextResponse.json({ ok: true, already: true });
    const now = before.status === "canceled" ? "canceled" : before.status === "done" ? "already delivered" : before.status === "out" ? "out for delivery" : before.status === "made" ? "made and waiting" : before.status === "hold" ? "on hold" : "not made yet";
    return NextResponse.json({ error: `${before.number} changed on another screen: it is ${now}. This list is up to date now.`, stale: true }, { status: 409 });
  }
  if (status === "out" && before.fulfillment !== "delivery") {
    // "out" means on the van. A pickup order cannot be en route; refusing
    // here keeps a stray client from inventing a state the flow cannot leave.
    return NextResponse.json({ error: "A pickup order has no van to be out on." }, { status: 400 });
  }
  if (status === "hold" && (before.payment || (before.status !== "new" && before.status !== "confirmed" && before.status !== "hold"))) {
    // Hold is for an order nothing has happened to yet (2026-10-12). A made
    // or paid one cannot go back into limbo from a stale tab.
    return NextResponse.json({ error: `Already ${before.payment ? "paid" : before.status}; it cannot go on hold.` }, { status: 409 });
  }
  // The delivered note (Kevin, 2026-09-04): a DELIVERY order marked done
  // tells its customer so by email. A real transition into done, not a
  // repeat tap; best-effort after the status is safely stored.
  // ON ACCOUNT TOO (Katy, 2026-11-19). The note always went to the email
  // typed on the order, and an account order is often written up without
  // one, because the account's address is already on file from an earlier
  // order. So an account order with no email of its own sends its note to
  // the email on file for the account, the one statements go to.
  // ONE NOTE PER DELIVERY. The move into done is claimed in one statement
  // (store claimDone), so of two taps on Delivered, or two screens, only
  // the one that made the move sends the note.
  const delivering = status === "done" && before.fulfillment === "delivery" && before.status !== "done" && (await getStore().claimDone(id));
  // Released from hold by the Ready-to-make button: the receipt a new phone
  // order would have had goes now, same as a release through the form.
  const released = before.status === "hold" && status === "confirmed" && !!before.email;

  if (status === "canceled") {
    // Remember where it came from, for Uncancel. A repeat tap on an
    // already-canceled order must not overwrite that with "canceled".
    await getStore().patchOrder(id, {
      status,
      ...(before.status !== "canceled" ? { canceledFrom: before.status } : {}),
    });
  } else if (madeBy !== undefined || takenBy !== undefined) {
    // Both sets of initials: the card's "fix" sends its status along, and
    // taken-by used to be dropped here (found 2026-11-19).
    await getStore().patchOrder(id, { status, ...(madeBy !== undefined ? { madeBy } : {}), ...(takenBy !== undefined ? { takenBy } : {}) });
  } else {
    await getStore().setOrderStatus(id, status);
  }
  // HOW IT WAS LEFT (the driver's list, 2026-12-22), said with the
  // Delivered tap: handed over, at the door, at a front desk, and a few
  // words. Written only by the tap that made the delivery (the same claim
  // that sends the one delivered email), so of two taps the one that
  // counted is the one kept. A delivery marked by mistake and put back
  // out loses it.
  if (before.fulfillment === "delivery") {
    const d = (p.dropOff && typeof p.dropOff === "object" ? p.dropOff : null) as { how?: unknown; note?: unknown } | null;
    const how = d && (d.how === "hand" || d.how === "door" || d.how === "desk") ? d.how : null;
    if (status === "done" && how && delivering) {
      const note = typeof d?.note === "string" ? d.note.trim().replace(/\s+/g, " ").slice(0, 200) : "";
      // Never in the way of the delivered email below: the delivery is
      // already claimed, so a failed write here must not end the request.
      await getStore()
        .patchOrder(id, { dropOff: { at: Date.now(), how, ...(note ? { note } : {}) } })
        .catch((err) => console.error(`[devine] ${before.number}: how the delivery was left was not written`, err));
    } else if (status !== "done" && before.status === "done" && before.dropOff) {
      await getStore()
        .patchOrder(id, { dropOff: null })
        .catch((err) => console.error(`[devine] ${before.number}: how the delivery was left was not cleared`, err));
    }
  }
  // What became of the note is kept on the order and answered here, so
  // the board says it out loud: silence is how a missing email went
  // unnoticed.
  let delivered: { to: string; via: "order" | "account"; tried?: string; why?: DeliveredWhy } | undefined;
  if (delivering) {
    // Only a real address counts as the order's own: the field is free
    // text, and "none" or a phone number typed there must not stand in
    // the way of the account's address.
    let noteTo = ownEmail(before);
    let noteVia: "order" | "account" = "order";
    let why: DeliveredWhy | undefined;
    if (!noteTo && before.account) {
      noteVia = "account";
      try {
        noteTo = await accountEmailFor(before);
      } catch (err) {
        console.error(`[devine] delivered note for ${before.number}: the account's email could not be read`, err);
        why = "lookup";
      }
    }
    let went = false;
    if (noteTo) {
      const sent = await sendDeliveredEmail({ number: before.number, name: before.name, email: noteTo, recipient: before.recipient, poNumber: before.poNumber });
      went = sent === "sent";
      if (!went) why = sent === "unconfigured" ? "mail-off" : "refused";
    } else if (!why) why = "none";
    delivered = { to: went ? noteTo : "", via: noteVia, ...(noteTo && !went ? { tried: noteTo } : {}), ...(why ? { why } : {}) };
    await getStore()
      .patchOrder(id, { deliveredNote: { at: Date.now(), ...delivered } })
      .catch((err) => console.error(`[devine] delivered note for ${before.number}: the record was not written`, err));
  }
  if (released) await sendWorkroomReceipt(before);
  return NextResponse.json({ ok: true, ...(delivered ? { delivered } : {}) });
}
