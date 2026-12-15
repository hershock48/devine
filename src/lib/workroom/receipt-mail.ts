import "server-only";

import { site } from "@/lib/site";
import { shopMail } from "@/lib/mail";
import { block, esc, logoAttachment, phoneLink, shell } from "@/lib/email-html";
import type { SendResult } from "@/lib/intake";
import { balanceCents, isDeliveryLine, isTaxLine, payWord, zipFeeCentsToAppend } from "@/lib/workroom/derive";
import type { OrderPayment, WorkroomOrder } from "@/lib/workroom/store";

/**
 * A PAYMENT RECEIVED, SENT TO THE ACCOUNT (Katy, 2026-12-01: "when we get a
 * payment on account, when it's paid it sends them an email with the
 * invoice marked paid. It could still have a balance but just so they can
 * see and have record a payment was made.").
 *
 * One email per payment per address: a check dealt across three orders is
 * one email naming all three. Each order is its invoice as it stands after
 * the payment: the lines, every payment on it with this one marked, and
 * PAID IN FULL or the balance still due.
 */

const INK = "#211b15";
const MUTED = "#6b6058";
const LINE = "#e2dacc";
const GREEN = "#37543c";
const ROSE = "#8a3a3a";
const SANS = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

const mailTo = `${site.mailing.name}, ${site.mailing.street}, ${site.mailing.city}, ${site.mailing.state} ${site.mailing.zip}`;
// Always with cents: a receipt says $100.00, as a statement does.
const c$ = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const oneLine = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
const day = (ms: number) => new Date(ms).toLocaleDateString("en-US", { timeZone: site.timeZone, month: "long", day: "numeric", year: "numeric" });
const dayShort = (ms: number) => new Date(ms).toLocaleDateString("en-US", { timeZone: site.timeZone, month: "short", day: "numeric", year: "numeric" });
// The date the flowers were for, as the ticket and the invoice say it: an
// order's `date` is its delivery or pickup day, not when it was written up.
const forDay = (o: WorkroomOrder) => `${o.fulfillment === "delivery" ? "Delivery" : "Pickup"} ${orderedOn(o.date)}`;
const orderedOn = (iso: string) => (/^\d{4}-\d{2}-\d{2}$/.test(iso) ? new Date(iso + "T12:00:00").toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }) : iso);
const net = (p: OrderPayment) => p.totalCents - p.feeCents;
const isThis = (q: OrderPayment, p: OrderPayment) => (p.squarePaymentId ? q.squarePaymentId === p.squarePaymentId : q.at === p.at && q.method === p.method);

/** "by check #1042", "by card", "in cash"; nothing for a bare by-hand mark. */
const how = (p: OrderPayment): string =>
  p.via === "check" ? ` by ${payWord(p)}` : p.method === "card" ? " by card" : p.method === "cash" ? " in cash" : p.method === "register" ? " at the shop" : "";

/** The order as an invoice after the payment, with this payment marked. */
function orderRows(o: WorkroomOrder, p: OrderPayment) {
  const bal = balanceCents(o);
  const items = o.lines.filter((l) => !isTaxLine(l) && !isDeliveryLine(l)).map((l) => ({ label: `${l.qty} × ${l.name}`, cents: Math.round(l.each * l.qty * 100) }));
  const extras = o.lines.filter((l) => isTaxLine(l) || isDeliveryLine(l)).map((l) => ({ label: l.name, cents: Math.round(l.each * l.qty * 100) }));
  const fee = zipFeeCentsToAppend(o);
  if (fee > 0) extras.push({ label: "Delivery", cents: fee });
  const total = Math.round(o.subtotal * 100) + fee;
  // A $0 record (a $0 ticket settled) is no payment to show.
  const pays = [o.payment, ...(o.topUps ?? [])].filter((q): q is OrderPayment => !!q && net(q) !== 0);
  // A ring at the register over the ticket (a tip, a rounded-up ring) is
  // the register's business and not owed back (derive.ts balanceCents), so
  // the rows say so instead of not adding up to the balance.
  const backCents = (o.refunds ?? []).reduce((t, r) => t + (r.kept ? 0 : r.cents), 0);
  const raw = total - pays.reduce((t, q) => t + net(q), 0) + backCents;
  const over = bal >= 0 && raw < bal ? bal - raw : 0;
  // A website card payment carries the convenience fee on top of the
  // order; a card keyed at the board with the fee ticked carries the
  // shop's card service fee (lib/card-fee.ts). It is said
  // after the Total and the payment shows what the card was charged, as
  // the board's ticket and the checkout email do, so the rows still add
  // up and match the customer's card statement (review, 2026-12-02).
  const fees = pays.reduce((t, q) => t + q.feeCents, 0);
  const feeName = o.source === "web" ? "Convenience fee" : "Card service fee";
  return { bal, items, extras, total, fees, feeName, pays, over, thisOne: (q: OrderPayment) => isThis(q, p) };
}

function orderHtml(o: WorkroomOrder, p: OrderPayment): string {
  const { bal, items, extras, total, fees, feeName, pays, over, thisOne } = orderRows(o, p);
  const td = `padding:6px 0;border-bottom:1px solid ${LINE};font:14px/1.45 ${SANS};color:${INK};vertical-align:top;`;
  const amt = `padding:6px 0 6px 14px;border-bottom:1px solid ${LINE};font:14px/1.45 ${SANS};color:${INK};white-space:nowrap;text-align:right;vertical-align:top;`;
  const row = (label: string, value: string, style = "") => `<tr><td style="${td}${style}">${label}</td><td align="right" style="${amt}${style}">${value}</td></tr>`;
  const stamp =
    bal > 0
      ? `<span style="display:inline-block;padding:3px 9px;border:2px solid ${ROSE};color:${ROSE};font:700 12px/1.3 ${SANS};letter-spacing:.12em;text-transform:uppercase;">Payment received · ${esc(c$(bal))} still due</span>`
      : `<span style="display:inline-block;padding:3px 9px;border:2px solid ${GREEN};color:${GREEN};font:700 12px/1.3 ${SANS};letter-spacing:.12em;text-transform:uppercase;">Paid in full</span>`;
  const po = oneLine(o.poNumber);
  const facts = [`Order no. <strong>${esc(o.number)}</strong>`, po ? `PO no. <strong>${esc(po)}</strong>` : "", esc(forDay(o)), o.recipient && o.recipient !== o.name ? `For ${esc(o.recipient)}` : ""]
    .filter(Boolean)
    .join("<br>");
  const body = [
    `<div style="padding:0 0 10px;">${facts}</div>`,
    `<div style="padding:0 0 10px;">${stamp}</div>`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">`,
    ...items.map((x) => row(esc(x.label), esc(c$(x.cents)))),
    ...extras.map((x) => row(esc(x.label), esc(c$(x.cents)), `color:${MUTED};`)),
    row("<strong>Total</strong>", `<strong>${esc(c$(total))}</strong>`),
    ...(fees > 0 ? [row(esc(feeName), esc(c$(fees)), `color:${MUTED};`)] : []),
    ...pays.map((q) =>
      thisOne(q)
        ? row(`<strong>Paid${esc(how(q))}, ${esc(dayShort(q.at))} (this payment)</strong>`, `<strong>−${esc(c$(q.totalCents))}</strong>`, `color:${GREEN};`)
        : row(`Paid${esc(q.via === "credit" ? `, ${q.note || "credit from another order"}` : how(q))}, ${esc(dayShort(q.at))}`, `−${esc(c$(q.totalCents))}`, `color:${MUTED};`),
    ),
    ...(o.refunds ?? []).map((r) => row(esc(`${r.how === "transfer" ? r.note : `Refunded${r.kept && r.note ? ` (${r.note})` : ""}`}, ${dayShort(r.at)}`), esc(r.kept ? `(${c$(r.cents)})` : c$(r.cents)), `color:${MUTED};`)),
    ...(over > 0 ? [row(esc("Over the ticket at the shop (a tip or rounding)"), esc(`+${c$(over)}`), `color:${MUTED};`)] : []),
    bal < 0
      ? row("<strong>Credit on this order</strong>", `<strong>${esc(c$(-bal))}</strong>`, "border-bottom:0;")
      : row("<strong>Balance due</strong>", `<strong>${esc(c$(bal))}</strong>`, "border-bottom:0;"),
    `</table>`,
  ].join("");
  return block(`Invoice ${o.number}`, body);
}

function orderText(o: WorkroomOrder, p: OrderPayment): string {
  const { bal, items, extras, total, fees, feeName, pays, over, thisOne } = orderRows(o, p);
  const po = oneLine(o.poNumber);
  return [
    `Order no. ${o.number}${po ? `  PO no. ${po}` : ""}  ${forDay(o)}${o.recipient && o.recipient !== o.name ? `  For ${o.recipient}` : ""}`,
    bal > 0 ? `PAYMENT RECEIVED, ${c$(bal)} STILL DUE` : "PAID IN FULL",
    ...items.map((x) => `  ${x.label}  ${c$(x.cents)}`),
    ...extras.map((x) => `  ${x.label}  ${c$(x.cents)}`),
    `  Total  ${c$(total)}`,
    ...(fees > 0 ? [`  ${feeName}  ${c$(fees)}`] : []),
    ...pays.map((q) => `  Paid${q.via === "credit" ? `, ${q.note || "credit from another order"}` : how(q)}, ${dayShort(q.at)}${thisOne(q) ? " (this payment)" : ""}  -${c$(q.totalCents)}`),
    ...(o.refunds ?? []).map((r) => `  ${r.how === "transfer" ? r.note : "Refunded"}, ${dayShort(r.at)}  ${r.kept ? `(${c$(r.cents)})` : c$(r.cents)}`),
    ...(over > 0 ? [`  Over the ticket at the shop (a tip or rounding)  +${c$(over)}`] : []),
    bal < 0 ? `  Credit on this order  ${c$(-bal)}` : `  Balance due  ${c$(bal)}`,
  ].join("\n");
}

export async function sendPaymentReceipt(s: { to: string; items: { o: WorkroomOrder; p: OrderPayment }[] }): Promise<SendResult> {
  const mail = shopMail();
  if (!mail) {
    console.log(`[devine] payment receipt for ${s.items.map((x) => x.o.number).join(", ")} not sent (no SMTP).`);
    return "unconfigured";
  }
  const first = s.items[0];
  const many = s.items.length > 1;
  // What the customer paid, any convenience fee included (orderRows).
  const sum = s.items.reduce((t, x) => t + x.p.totalCents, 0);
  const stillDue = s.items.reduce((t, x) => t + Math.max(0, balanceCents(x.o)), 0);
  const po = oneLine(first.o.poNumber);
  // Where to mail a check is for an account, which pays by invoice. A
  // deposit on a counter order is paid at pickup or delivery, as before.
  const byMail = stillDue > 0 && s.items.some((x) => !!x.o.account);
  const subject = many
    ? `Receipt: ${c$(sum)} on ${s.items.length} ${site.shortName} orders`
    : `Receipt for ${site.shortName} order ${first.o.number}${po ? `, PO ${po}` : ""}: ${stillDue > 0 ? `${c$(stillDue)} still due` : "paid in full"}`;
  const lead = `Thank you. We received your payment of ${c$(sum)}${how(first.p)} on ${day(first.p.at)}, ${many ? `applied to the ${s.items.length} orders below` : `for order ${first.o.number}`}.`;
  const after = stillDue > 0 ? `${c$(stillDue)} is still due on ${many ? "these orders" : "this order"}.` : many ? "Each of them is paid in full." : "This order is paid in full.";
  const text = [
    site.name,
    "Receipt",
    "",
    lead,
    after,
    "",
    ...s.items.map((x) => orderText(x.o, x.p) + "\n"),
    byMail ? `Checks can be mailed to ${mailTo}.` : "",
    `Questions: ${site.phone}. Thank you for your business.`,
  ]
    .filter((l, i, all) => l !== "" || all[i - 1] !== "")
    .join("\n");
  try {
    await mail.transport.sendMail({
      from: mail.from,
      to: s.to,
      replyTo: mail.replyTo,
      subject,
      text,
      html: shell({
        title: subject,
        heading: "Your receipt.",
        intro: `${esc(lead)} ${esc(after)}`,
        sections: s.items.map((x) => orderHtml(x.o, x.p)),
        outro:
          byMail
            ? `To pay the rest by check, make it out to <strong>${esc(site.mailing.name)}</strong> and mail it to ${esc(`${site.mailing.street}, ${site.mailing.city}, ${site.mailing.state} ${site.mailing.zip}`)}. Questions: call the shop at ${phoneLink()}.`
            : `Questions: call the shop at ${phoneLink()}. Thank you for your business.`,
        ...(byMail ? { addressLine: mailTo } : {}),
      }),
      attachments: [logoAttachment()],
    });
    return "sent";
  } catch (err) {
    console.error(`[devine] payment receipt for ${s.items.map((x) => x.o.number).join(", ")} to ${s.to} not sent:`, err);
    return "send-failed";
  }
}
