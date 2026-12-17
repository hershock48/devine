import "server-only";

import { shopMail } from "@/lib/mail";
import { money, type Product } from "@/lib/catalog";
import { getCatalog } from "@/lib/catalog-live";
import { site, addressOneLine, deliveryFeeFor, deliveryMinimumFor, fiveDigitZip } from "@/lib/site";
import { byMileOn, milesWords, type DeliveryPrice } from "@/lib/delivery-miles";
import { priceDelivery } from "@/lib/delivery-lookup";
import { clock12, isTaxLine, refundableCents, squareMoney, taxFor, taxLineName } from "@/lib/workroom/derive";
import { occasions as OCCASIONS } from "@/lib/occasions";
import { block, esc, logoAttachment, longDay, orderTable, phoneLink, shell, textBlock, type MoneyRow } from "@/lib/email-html";

/**
 * ORDER INTAKE. The order leaves the browser, arrives in an inbox, and the shop
 * takes it from there by phone. No card is taken online in this phase.
 *
 * Mail is SMTP through a mailbox, per glaze.md: "Mail is SMTP through a mailbox
 * the client already owns, not a hosted API." Until DeVine's signs and hands over
 * a mailbox, the sending account is a glazedweb.com mailbox and ORDER_TO points
 * at Glazed, so a stray order on the pitch host reaches a person who will pick
 * up the phone, not a void. Flipping to the shop is an env edit, not a deploy:
 * ORDER_TO becomes their inbox and nothing in this file changes.
 *
 * THE THREE STATES, in order of honesty:
 *
 *   configured, send succeeds  ->  order emailed to the shop, confirmation
 *                                  emailed to the customer if they gave one.
 *   not configured             ->  "unconfigured". The API says so and the cart
 *                                  falls back to the prefilled mailto, so the
 *                                  visitor still has a working route. Payload
 *                                  logged whole so nothing is lost.
 *   configured, send fails     ->  "send-failed". Same fallback, same log.
 *
 * glaze.md says an unconfigured contact form should still succeed for the
 * visitor and log the payload. This file deliberately diverges for the failure
 * case: a CONTACT message that quietly reaches only the log is an operator
 * problem, but an ORDER that reaches only the log is a customer waiting for
 * flowers nobody is making. Sympathy orders make the stakes plain. So when the
 * send fails the customer is told, and handed the phone number and a prefilled
 * email instead of a false receipt. The log still gets the whole payload either
 * way, so even the worst case loses nothing but the visitor's next tap.
 */

export type IntakeLine = { slug: string; qty: number };

export type IntakePayload = {
  lines: IntakeLine[];
  name: string;
  phone: string;
  email: string; // may be ""
  fulfillment: "delivery" | "pickup";
  recipient: string; // delivery only; "" on pickup
  recipientPhone: string; // delivery only, required there; "" on pickup
  street: string; // delivery only
  town: string; // delivery only
  zip: string; // delivery only
  date: string; // yyyy-mm-dd, requested; the shop confirms by phone
  occasion: string; // may be ""
  cardMessage: string; // may be ""
  notes: string; // may be ""
  /** Card payments only (Katy, 2026-10-06: billing separate from delivery,
      with a same-as box). Where the card lives; printed on the ticket, never
      used to deliver. Absent on pay-on-call orders. */
  billing?: { street: string; town: string; state: string; zip: string };
};

export type PricedLine = { slug: string; name: string; qty: number; each: number; line: number };

export type PricedOrder = Omit<IntakePayload, "lines"> & {
  number: string;
  lines: PricedLine[];
  /** The items. The delivery minimum is judged on this. */
  subtotal: number;
  /** Michigan sales tax on the items (site.taxRate), never on delivery or
      the online fee. Charged and shown everywhere the subtotal is. */
  tax: number;
  /** What the delivery costs and how that was reached (by the miles, or by
      the zip sheet). Absent on a pickup, and on a delivery to a zip off the
      sheet, which the website does not price. */
  delivery?: DeliveryPrice;
  /** The delivery figure the cart showed, in cents, when it sent one. The
      card route will not charge a different one (order/route.ts). */
  shownDeliveryCents?: number;
};

const str = (v: unknown, max: number): string =>
  typeof v === "string" ? v.trim().slice(0, max) : "";

/**
 * Validate and PRICE ON THE SERVER. The browser sends slugs and quantities and
 * nothing else about money; every price on the ticket comes from the catalog at
 * the moment of ordering. A client-supplied total is a number a customer chose.
 */
export async function priceOrder(raw: unknown): Promise<{ order: PricedOrder } | { error: string }> {
  // THE OWNER'S PRICES OR NO ORDER: never the seed file's (catalog-live.ts).
  let bySlug: Map<string, Product>;
  try {
    ({ bySlug } = await getCatalog({ strict: true }));
  } catch {
    return { error: "Our prices could not be read just now, so nothing was charged. Try again in a moment, or call the shop." };
  }
  if (!raw || typeof raw !== "object") return { error: "Empty order." };
  const p = raw as Record<string, unknown>;

  const linesRaw = Array.isArray(p.lines) ? p.lines : [];
  const lines: PricedLine[] = [];
  for (const l of linesRaw.slice(0, 40)) {
    if (!l || typeof l !== "object") continue;
    const slug = str((l as IntakeLine).slug, 80);
    const qtyN = Number((l as IntakeLine).qty);
    const product = bySlug.get(slug);
    // Off the menu is off sale: a line for it is dropped like an unknown
    // slug (the cart drops it on load too, so the customer sees it go).
    if (!product || product.offMenu || !Number.isFinite(qtyN)) continue;
    const qty = Math.min(99, Math.max(1, Math.round(qtyN)));
    lines.push({
      slug,
      name: product.name,
      qty,
      each: product.price,
      line: Math.round(product.price * qty * 100) / 100,
    });
  }
  if (lines.length === 0) return { error: "The cart is empty." };

  const name = str(p.name, 120);
  const phone = str(p.phone, 40);
  if (!name) return { error: "A name is required." };
  // The confirm call is the whole payment plan, so a phone number is the one
  // field the order cannot exist without.
  if (phone.replace(/\D/g, "").length < 7) return { error: "A phone number we can call is required." };

  const fulfillment = p.fulfillment === "pickup" ? "pickup" : "delivery";
  const recipient = str(p.recipient, 120);
  const recipientPhone = fulfillment === "delivery" ? str(p.recipientPhone, 40) : "";
  const street = str(p.street, 160);
  const town = str(p.town, 80);
  const zip = fiveDigitZip(str(p.zip, 10));
  const date = /^\d{4}-\d{2}-\d{2}$/.test(str(p.date, 10)) ? str(p.date, 10) : "";

  if (!date) return { error: "A requested date is required." };
  if (fulfillment === "delivery" && (!street || !town)) {
    return { error: "A delivery order needs a street address and a town." };
  }
  // The driver calls it (Katy, 2026-12-14). The cart's box is required too;
  // this holds for a page left open since before that, and for spaces.
  if (fulfillment === "delivery" && recipientPhone.replace(/\D/g, "").length < 7) {
    return { error: "A delivery needs the recipient's phone number, for the driver. If it is coming to you, use your own." };
  }
  // Required since 2026-10-13 (Kevin): the receipt, the copy of the order
  // and the delivered note all go here; an online order without one has
  // no paper trail for the buyer.
  const email = str(p.email, 160);
  if (!email || !email.includes("@")) return { error: "An email address is required, for your receipt." };

  const subtotal = Math.round(lines.reduce((s, l) => s + l.line, 0) * 100) / 100;
  // THE TOTAL SHE SAW IS THE TOTAL SHE PAYS. The cart prices from the
  // catalog its page was loaded with; the owner can change a price while
  // that page sits open (Products tab). The cart sends the subtotal it
  // showed, and a different one here stops the order before any charge.
  // An older cart that sends nothing is priced as before.
  const shown = (p as { shownSubtotalCents?: unknown }).shownSubtotalCents;
  if (typeof shown === "number" && Number.isFinite(shown) && Math.round(shown) !== Math.round(subtotal * 100)) {
    return { error: "A price changed while this page was open, so nothing was charged. Reload the page to see today's prices, then check out again." };
  }
  const tax = taxFor(lines);
  // THE DELIVERY MINIMUM IS A GATE, not a note (Kevin, 2026-10-13): her
  // sheet says $45 in Marshall, $55 elsewhere, before the delivery fee,
  // and an order under it is not a delivery order. Checked for paid and
  // pay-on-call alike; the cart says the same thing before this is reached.
  if (fulfillment === "delivery") {
    const inMarshall = zip === site.marshallZip;
    const min = deliveryMinimumFor(zip);
    if (subtotal < min) {
      return {
        error: `Delivery orders are $${min} and up before the delivery fee ${inMarshall ? "in Marshall" : "outside Marshall"}. Add $${(min - subtotal).toFixed(2)} more to qualify for delivery, or choose pickup.`,
      };
    }
  }

  // THE DELIVERY PRICE, worked out once, here, for every order shape: by
  // the miles to the address when that switch is on and the address is
  // found, else by her zip sheet (delivery-lookup.ts). By the mile, the
  // order must carry the delivery figure its page showed (every cart
  // since 2026-12 sends one). A page old enough to send none is showing
  // a price that no longer holds, so it is asked to reload, and a
  // hand-built request cannot leave the figure out to be handed the
  // cheaper of the two prices.
  const shownDeliveryRaw = (p as { shownDeliveryCents?: unknown }).shownDeliveryCents;
  const shownDeliveryCents = typeof shownDeliveryRaw === "number" && Number.isFinite(shownDeliveryRaw) && shownDeliveryRaw >= 0 ? Math.round(shownDeliveryRaw) : undefined;
  let delivery: DeliveryPrice | undefined;
  if (fulfillment === "delivery") {
    const sheet = deliveryFeeFor(zip);
    if (sheet !== undefined && byMileOn() && shownDeliveryCents === undefined) {
      return { error: "Our delivery prices changed while this page was open, so the order was not placed and nothing was charged. Reload the page to see the delivery price, then check out again." };
    }
    delivery = sheet === undefined ? undefined : await priceDelivery({ street, town, zip });
  }

  const occasionRaw = str(p.occasion, 40);
  const occasion = (OCCASIONS as readonly string[]).includes(occasionRaw) ? occasionRaw : "";

  const b = p.billing && typeof p.billing === "object" ? (p.billing as Record<string, unknown>) : null;
  const billing = b && (str(b.street, 160) || str(b.zip, 10))
    ? { street: str(b.street, 160), town: str(b.town, 80), state: str(b.state, 2).toUpperCase(), zip: str(b.zip, 10) }
    : undefined;

  return {
    order: {
      number: orderNumber(),
      lines,
      subtotal,
      tax,
      name,
      phone,
      email,
      fulfillment,
      recipient,
      recipientPhone,
      street,
      town,
      zip,
      date,
      occasion,
      cardMessage: str(p.cardMessage, site.cardMessageMax),
      notes: str(p.notes, 600),
      ...(billing ? { billing } : {}),
      ...(delivery ? { delivery } : {}),
      ...(shownDeliveryCents !== undefined ? { shownDeliveryCents } : {}),
    },
  };
}

/** "Delivery (49015)", or "Delivery (12.4 miles)" when the miles priced it:
    the row label on the customer's emailed copy. */
const deliveryRowLabel = (o: PricedOrder): string =>
  o.delivery?.by === "mile" ? `Delivery (${milesWords(o.delivery.miles)})` : `Delivery (${o.zip})`;

/**
 * DV-0821-4183: date so the counter reads at a glance on a fridge printout, then
 * four random digits. No database in this phase means no sequence; at this
 * shop's volume a same-day collision is a 1-in-10,000 lottery, and two tickets
 * with different names on them survive one anyway.
 */
function orderNumber(): string {
  // The shop's clock, not the server's: a 9 pm order on the 14th is a
  // 1014 number, whatever UTC says.
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: site.timeZone, month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const mm = parts.find((p) => p.type === "month")?.value ?? "00";
  const dd = parts.find((p) => p.type === "day")?.value ?? "00";
  const rand = String(Math.floor(Math.random() * 10000)).padStart(4, "0");
  return `DV-${mm}${dd}-${rand}`;
}

/**
 * The shop's copy. Shaped like the paper ticket a designer works from: who,
 * where, when, what, the message, in that order, nothing decorative. Plain text
 * so it prints from any mail client onto any printer in the building.
 */
/** Set when the order was paid online by card at checkout; both email
    copies change their money sentences accordingly. deliveryCents is 0
    for pickups. */
export type PaidOnline = { totalCents: number; feeCents: number; deliveryCents?: number };

export function shopTicket(o: PricedOrder, paid?: PaidOnline): string {
  const lines = o.lines.map((l) => `  ${l.qty} x ${l.name}   ${money(l.each)} each   ${money(l.line)}`);
  const where =
    o.fulfillment === "delivery"
      ? [
          `Deliver to: ${o.recipient || o.name}${o.recipientPhone ? ` (${o.recipientPhone})` : ""}`,
          `Address: ${o.street}, ${o.town}${o.zip ? ` ${o.zip}` : ""}`,
          deliveryAreaLine(o),
        ]
      : [`Pickup at the shop, ${addressOneLine}`];

  return [
    `ORDER ${o.number}`,
    "",
    `Ordered by: ${o.name}`,
    `Phone: ${o.phone}`,
    o.email ? `Email: ${o.email}` : null,
    "",
    `${o.fulfillment === "delivery" ? "DELIVERY" : "PICKUP"} requested for ${o.date}`,
    ...where,
    paid && o.billing ? `Card billing address: ${[o.billing.street, [o.billing.town, o.billing.state].filter(Boolean).join(" "), o.billing.zip].filter(Boolean).join(", ")}` : null,
    o.occasion ? `Occasion: ${o.occasion}` : null,
    "",
    ...lines,
    "",
    paid
      ? `Subtotal ${money(o.subtotal)} + ${money(o.tax)} sales tax${paid.deliveryCents ? ` + ${money(paid.deliveryCents / 100)} delivery` : ""} + ${money(paid.feeCents / 100)} convenience fee = ${money(paid.totalCents / 100)} PAID`
      : o.fulfillment === "delivery" && o.delivery?.by === "mile"
        // By the mile the zip sheet on the wall no longer gives this
        // figure, so the ticket carries it: the customer's copy shows the
        // same delivery and the same total.
        ? `Subtotal ${money(o.subtotal)} + ${money(o.tax)} sales tax + ${money(o.delivery.fee)} delivery (${milesWords(o.delivery.miles)}, by the mile) = ${money(Math.round((o.subtotal + o.tax + o.delivery.fee) * 100) / 100)} due. The customer was shown this total.`
        : `Subtotal ${money(o.subtotal)} + ${money(o.tax)} sales tax (delivery not in this figure; settled on the confirm call)`,
    "",
    `Card message: ${o.cardMessage || "(none)"}`,
    o.notes ? `Notes: ${o.notes}` : null,
    "",
    paid
      ? `PAID ONLINE BY CARD: ${money(paid.totalCents / 100)}. Nothing to collect; just make it.`
      : "No payment has been taken. Call the customer to confirm and take payment.",
  ]
    .filter((l): l is string => l !== null)
    .join("\n");
}

/**
 * A delivery zip off the published list is a flag on the ticket, never a wall in
 * the checkout. ZipCheck's rule holds here too: a near miss is a phone call, not
 * a refusal, and the person who decides is the one holding the van keys.
 */
function deliveryAreaLine(o: PricedOrder): string | null {
  if (!o.zip) return null;
  return (site.deliveryZips as readonly string[]).includes(o.zip)
    ? null
    : `NOTE: ${o.zip} is not on the published delivery list. Confirm before promising.`;
}

/** The customer's copy. Says what happens next, promises nothing it cannot keep. */
function customerCopy(o: PricedOrder, paid?: PaidOnline): string {
  return [
    `Thank you, ${o.name}. We have your order.`,
    "",
    `Order ${o.number}`,
    ...o.lines.map((l) => `  ${l.qty} x ${l.name}   ${money(l.line)}`),
    `Subtotal ${money(o.subtotal)}`,
    `${taxLineName} ${money(o.tax)}`,
    paid && paid.deliveryCents ? `Delivery ${money(paid.deliveryCents / 100)}` : null,
    paid ? `Convenience fee ${money(paid.feeCents / 100)}` : null,
    paid ? `Paid by card ${money(paid.totalCents / 100)}` : null,
    "",
    o.fulfillment === "delivery"
      ? `Requested for delivery on ${o.date} to ${o.recipient || o.name}${o.recipientPhone ? ` (${o.recipientPhone})` : ""}, ${o.street}, ${o.town}.`
      : `Requested for pickup on ${o.date} at ${addressOneLine}.`,
    o.cardMessage ? `Card message: ${o.cardMessage}` : null,
    "",
    paid
      ? "Your card has been charged; this email is your record. Questions, changes, anything at all: call us."
      : "No payment has been taken online. We will call you at " + o.phone + " to confirm the details and take payment.",
    "",
    `${site.name}`,
    `${site.phone}`,
  ]
    .filter((l): l is string => l !== null)
    .join("\n");
}

/** The same copy, branded (Kevin, 2026-10-13). The text version above
    rides along as the alternative. */
function customerCopyHtml(o: PricedOrder, paid?: PaidOnline): string {
  const rows: MoneyRow[] = [{ label: "Subtotal", value: money(o.subtotal) }, { label: taxLineName, value: money(o.tax) }];
  const withTax = Math.round((o.subtotal + o.tax) * 100) / 100;
  if (paid) {
    if (paid.deliveryCents) rows.push({ label: deliveryRowLabel(o), value: money(paid.deliveryCents / 100) });
    rows.push({ label: "Online ordering fee", value: money(paid.feeCents / 100), muted: true });
    rows.push({ label: "Paid by card", value: money(paid.totalCents / 100), strong: true });
  } else if (o.fulfillment === "delivery") {
    // The same arithmetic the cart showed: the zip's fee and the total
    // due on the call, or a plain word that delivery is priced on the call.
    const fee = o.delivery?.fee ?? deliveryFeeFor(o.zip);
    if (fee !== undefined) {
      rows.push({ label: deliveryRowLabel(o), value: money(fee) });
      rows.push({ label: "Total due when we call", value: money(Math.round((withTax + fee) * 100) / 100), strong: true });
    } else {
      rows.push({ label: "Delivery", value: "priced on the call", muted: true });
    }
  } else {
    rows.push({ label: "Total due at pickup", value: money(withTax), strong: true });
  }
  const when = longDay(o.date);
  const sections = [
    block(`Order ${o.number}`, orderTable(o.lines.map((l) => ({ qty: l.qty, name: l.name, total: l.line })), rows)),
    o.fulfillment === "delivery"
      ? block("Delivery", `${esc(when)}<br>${esc(o.recipient || o.name)}${o.recipientPhone ? ` · ${esc(o.recipientPhone)}` : ""}<br>${esc(o.street)}, ${esc(o.town)} ${esc(o.zip)}`)
      : block("Pickup", `${esc(when)}<br>${esc(addressOneLine)}`),
    textBlock("Card message", o.cardMessage),
    textBlock("Notes", o.notes),
  ];
  return shell({
    title: `Your ${site.shortName} order ${o.number}`,
    heading: `Thank you, ${o.name}.`,
    intro: paid
      ? "We have your order and your card has been charged. This email is your record."
      : `We have your order. No payment has been taken online; we will call you at <strong>${esc(o.phone)}</strong> to confirm the details and take payment.`,
    sections,
  });
}

export type SendResult = "sent" | "unconfigured" | "send-failed";

/**
 * The delivered note (Kevin, 2026-09-04, from the shop's meeting): when a
 * DELIVERY order is marked done on the board, the customer hears so by
 * email. Best-effort and awaited (the serverless freeze rule); a missing
 * address or unconfigured mail is a log line, never a failed status move.
 * Answers whether it went, so the board can say so. The customer's own PO
 * number rides along when the order has one (Katy, 2026-11-19): a payables
 * desk matches on it.
 */
export async function sendDeliveredEmail(o: {
  number: string;
  name: string;
  email: string;
  recipient: string;
  poNumber?: string;
}): Promise<SendResult> {
  const mail = shopMail();
  if (!mail || !o.email) {
    console.log(`[devine] delivered note for ${o.number} not sent (no ${o.email ? "SMTP" : "email on the order"}).`);
    return "unconfigured";
  }
  const transport = mail.transport;
  const po = (o.poNumber ?? "").trim();
  return transport
    .sendMail({
      from: mail.from,
      to: o.email,
      replyTo: mail.replyTo,
      subject: `Delivered: your ${site.shortName} order ${o.number}`,
      text: [
        `Your order ${o.number}${po ? ` (PO ${po})` : ""} has been delivered${o.recipient && o.recipient !== o.name ? ` to ${o.recipient}` : ""}.`,
        "",
        `Thank you for ordering from ${site.name}. If anything about the delivery needs a word, call the shop at ${site.phone}.`,
      ].join("\n"),
      html: shell({
        title: `Delivered: your ${site.shortName} order ${o.number}`,
        heading: "Delivered.",
        intro: `Your order ${esc(o.number)}${po ? ` (PO ${esc(po)})` : ""} has been delivered${o.recipient && o.recipient !== o.name ? ` to <strong>${esc(o.recipient)}</strong>` : ""}. Thank you for ordering from ${esc(site.name)}.`,
        sections: [],
        outro: `If anything about the delivery needs a word, call the shop at ${phoneLink()}.`,
      }),
      attachments: [logoAttachment()],
    })
    .then((): SendResult => "sent")
    .catch((err): SendResult => {
      console.error(`[devine] delivered note for ${o.number} not sent:`, err);
      return "send-failed";
    });
}

/**
 * The phone-order receipt (found by Kevin's double-check, 2026-09-04): the
 * write-up form asks for an email "for their receipt", and until this
 * function nothing sent one - web orders emailed a copy, phone orders
 * emailed nothing. Best-effort and awaited, same rules as every send.
 */
type ReceiptOrder = {
  number: string;
  name: string;
  email: string;
  date: string;
  neededBy?: string;
  fulfillment: string;
  recipient: string;
  lines: { name: string; qty: number; each: number }[];
  subtotal: number;
};

/** One order's lines as the receipt shows them: items, then tax, then total. */
function receiptRows(o: ReceiptOrder): { items: { qty: number; name: string; total: number }[]; rows: MoneyRow[]; text: string[] } {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return {
    items: o.lines.filter((l) => !isTaxLine(l)).map((l) => ({ qty: l.qty, name: l.name, total: r2(l.each * l.qty) })),
    rows: [
      ...o.lines.filter(isTaxLine).map((l) => ({ label: l.name, value: money(r2(l.each * l.qty)) })),
      { label: "Total", value: money(o.subtotal), strong: true },
    ],
    text: [
      ...o.lines.filter((l) => !isTaxLine(l)).map((l) => `  ${l.qty} x ${l.name}  ${money(l.each * l.qty)}`),
      ...o.lines.filter(isTaxLine).map((l) => `  ${l.name}  ${money(l.each * l.qty)}`),
      `  Total ${money(o.subtotal)}`,
    ],
  };
}

/** When and for whom, in pieces, so the text and HTML copies cannot drift. */
const when = (o: ReceiptOrder) => ({
  how: o.fulfillment === "delivery" ? "Delivery" : "Pickup",
  day: `${longDay(o.date)}${o.neededBy ? ` by ${clock12(o.neededBy)}` : ""}`,
  forWhom: o.recipient && o.recipient !== o.name ? o.recipient : "",
});
const whenLine = (o: ReceiptOrder) => {
  const w = when(o);
  return `${w.how} on ${w.day}${w.forWhom ? `, for ${w.forWhom}` : ""}`;
};

/**
 * The customer's copy of a write-up. One order, or several placed on one
 * call (Kevin, 2026-10-14: a hospital's five deliveries on one card): then
 * it is one email with a section per order and the total for all of them,
 * the way the one card will be charged, not five emails.
 */
export async function sendWorkroomReceipt(input: ReceiptOrder | ReceiptOrder[]): Promise<void> {
  const orders = Array.isArray(input) ? input : [input];
  const o = orders[0];
  if (!o) return;
  const mail = shopMail();
  if (!mail || !o.email) {
    if (o.email) console.log(`[devine] receipt for ${o.number} not sent: SMTP incomplete.`);
    return;
  }
  const transport = mail.transport;
  const many = orders.length > 1;
  const grand = Math.round(orders.reduce((s, x) => s + x.subtotal, 0) * 100) / 100;
  const numbers = orders.map((x) => x.number).join(", ");
  const subject = many ? `Your ${site.shortName} orders (${orders.length})` : `Your ${site.shortName} order ${o.number}`;
  const intro = many
    ? `Here are your ${orders.length} orders, written up by the shop on one call.`
    : `Here is your ${site.shortName} order, written up by the shop.`;
  const text = [
    `Thanks, ${o.name}. ${intro}`,
    ...orders.flatMap((x) => ["", `Order ${x.number}`, whenLine(x), "", ...receiptRows(x).text]),
    ...(many ? ["", `Total for all ${orders.length} orders: ${money(grand)}`] : []),
    "",
    `Questions or changes: call the shop at ${site.phone}.`,
  ].join("\n");
  const sections = orders.flatMap((x) => {
    const r = receiptRows(x);
    const w = when(x);
    return [
      block(`Order ${x.number}`, orderTable(r.items, r.rows)),
      block(w.how, `${esc(w.day)}${w.forWhom ? `<br>For ${esc(w.forWhom)}` : ""}${x.fulfillment === "pickup" ? `<br>${esc(addressOneLine)}` : ""}`),
    ];
  });
  if (many) sections.push(block(`All ${orders.length} orders`, orderTable([], [{ label: "Total", value: money(grand), strong: true }])));
  await transport
    .sendMail({
      from: mail.from,
      to: o.email,
      replyTo: mail.replyTo,
      subject,
      text,
      html: shell({
        title: subject,
        heading: `Thanks, ${o.name}.`,
        intro: esc(intro),
        sections,
      }),
      attachments: [logoAttachment()],
    })
    .catch((err) => console.error(`[devine] receipt for ${numbers} not sent:`, err));
}

/**
 * The refund note (Kevin, 2026-10-14): when the shop marks a canceled
 * order's payment refunded in Square, the customer hears that it is
 * done. The amount is what the card (or the till) took: the payment and
 * any top-ups, fee line included, the same "Paid $X" the board told the
 * shop to refund; a full Square refund returns the whole charge. Where
 * it goes is worded by the payment's method; a register ring or a
 * by-hand mark cannot say more than "the way you paid". Best-effort and
 * awaited, same rules as every send; the route only calls it on the
 * mark that transitioned.
 */
export async function sendRefundEmail(
  o: {
    number: string;
    name: string;
    email: string;
    payment?: { method: string; squarePaymentId?: string; totalCents: number } | null;
    topUps?: { method: string; squarePaymentId?: string; totalCents: number }[];
    refunds?: { cents: number }[];
  },
  /** A part given back (a delivery fee off a ticket picked up instead):
      that amount; left out, the whole refund of a canceled order. */
  partCents?: number,
  /** How it went back, when the counter said (a refund recorded with its
      own "how"), and whether it was everything paid on a standing order.
      Without it the wording follows the payment, as it always did. */
  opts?: { how?: "square" | "hand" | "check" | "transfer"; all?: boolean },
): Promise<void> {
  const mail = shopMail();
  if (!mail || !o.email) {
    console.log(`[devine] refund note for ${o.number} not sent (no ${o.email ? "SMTP" : "email on the order"}).`);
    return;
  }
  const transport = mail.transport;
  const amount = money((partCents ?? refundableCents(o)) / 100);
  const part = partCents !== undefined && !opts?.all;
  // How it went back, when the counter said; otherwise by how it was paid.
  const how =
    opts?.how === "check"
      ? "By check from the shop."
      : opts?.how === "hand"
        ? "In cash at the shop."
        : o.payment?.method === "card"
          ? "Back to the card you paid with. Allow a few business days for your bank to show it."
          : o.payment?.method === "cash" || (part && !squareMoney(o))
            ? "In cash at the shop."
            : "The way you paid.";
  const subject = `Your refund from ${site.shortName}, order ${o.number}`;
  await transport
    .sendMail({
      from: mail.from,
      to: o.email,
      replyTo: mail.replyTo,
      subject,
      text: [
        `Hi ${o.name}. Your refund is complete.`,
        "",
        `Order ${o.number}`,
        `Refunded ${amount}${part ? " (part of the order; the rest stands)" : ""}`,
        how,
        "",
        `Questions: call the shop at ${site.phone}.`,
      ].join("\n"),
      html: shell({
        title: subject,
        heading: "Your refund is complete.",
        intro: `Hi ${esc(o.name)}. ${esc(site.shortName)} has refunded <strong>${amount}</strong> ${part ? "of" : "for"} order ${esc(o.number)}.${part ? " The rest of the order stands." : ""}`,
        sections: [
          block(`Order ${o.number}`, orderTable([], [{ label: part ? "Refunded (part)" : "Refunded", value: amount, strong: true }])),
          block("Where it goes", esc(how)),
        ],
        outro: `Questions: call the shop at ${phoneLink()}.`,
      }),
      attachments: [logoAttachment()],
    })
    .catch((err) => console.error(`[devine] refund note for ${o.number} not sent:`, err));
}

export async function sendOrder(o: PricedOrder, paid?: PaidOnline): Promise<SendResult> {
  const mail = shopMail();
  const to = process.env.ORDER_TO;

  // Nothing is lost even in the best case: the log always carries the whole
  // ticket, so an inbox mishap after a 200 is recoverable from Vercel's logs.
  console.log(`[devine] order ${o.number}:\n` + shopTicket(o, paid));

  if (!mail || !to) {
    console.log(`[devine] order ${o.number} NOT emailed: SMTP_HOST/SMTP_USER/SMTP_PASS/ORDER_TO incomplete.`);
    return "unconfigured";
  }

  const transport = mail.transport;

  try {
    // The shop's ticket is the send that matters; it alone decides success.
    await transport.sendMail({
      from: mail.from,
      to,
      replyTo: o.email || undefined, // shop hits reply, reaches the customer
      subject: `${paid ? "PAID order" : "Order"} ${o.number}: ${o.fulfillment} ${o.date}, ${o.name}`,
      text: shopTicket(o, paid),
    });
  } catch (err) {
    console.error(`[devine] order ${o.number} send FAILED:`, err);
    return "send-failed";
  }

  // The customer's receipt is best-effort, pjs style: a customer whose order is
  // in the shop and whose receipt bounced has an order. But it is AWAITED,
  // because a fire-and-forget send dies on serverless: the lambda freezes the
  // moment the response returns, and the agreement flow's first live test
  // delivered exactly one of its two emails for exactly this reason. The
  // catch keeps a bounced receipt from failing the order.
  if (o.email) {
    await transport
      .sendMail({
        from: mail.from,
        to: o.email,
        replyTo: to,
        subject: `Your ${site.shortName} order ${o.number}`,
        text: customerCopy(o, paid),
        html: customerCopyHtml(o, paid),
        attachments: [logoAttachment()],
      })
      .catch((err) => console.error(`[devine] order ${o.number} confirmation not sent:`, err));
  }

  return "sent";
}
