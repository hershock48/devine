import { createHmac, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { getCatalog } from "@/lib/catalog-live";
import { square, type SquareConfig } from "@/lib/square/client";
import { resolveSquare } from "@/lib/square/oauth";
import { getStore, type SquareSale, type SquareSaleLine } from "@/lib/workroom/store";
import { receiptsAfterPayment } from "@/lib/workroom/payment-receipt";
import { confirmFromNotice } from "@/lib/web-held";

/**
 * Sales in: Square calls this URL when a payment changes, and completed
 * payments become square_sales rows. This is the pipe that kills the double
 * entry: the counter is rung once, on the register, and the workroom finds
 * out by itself.
 *
 * SIGNATURE FIRST, ALWAYS. Square signs each delivery with the subscription's
 * signature key: HMAC-SHA256 over (notification url + raw body), base64, in
 * the x-square-hmacsha256-signature header. An unsigned or mis-signed POST is
 * refused before parsing, because this endpoint is public by necessity and
 * writes to the shop's database. With no signature key configured the
 * endpoint refuses everything rather than trusting anonymously; there is no
 * dev-mode bypass, since the sandbox signs too.
 *
 * THE URL IN THE SIGNATURE IS THE ONE TYPED INTO SQUARE'S DASHBOARD. Behind
 * Vercel's proxy, req.url can differ from it (scheme, host casing), and then
 * every real delivery fails verification while looking like an attack. So
 * SQUARE_WEBHOOK_URL holds the exact dashboard string and req.url is only the
 * fallback for local tunnels.
 *
 * Status codes are the retry contract: Square redelivers on any non-2xx. So
 * "not for us" events return 200 (retrying them would change nothing) and
 * genuine processing failures return 500 on purpose, so the sale is not lost
 * to one cold Neon start. The store dedupes redeliveries by payment id.
 *
 * A WEBSITE ORDER WHOSE ANSWER WAS LOST IS FINISHED HERE (2026-12-23). The
 * checkout keeps each card order aside before it charges (store.ts,
 * HeldWebOrder). When Square took the money and the checkout never heard,
 * this notice is the proof: the kept order goes onto the board as paid and
 * its two emails are sent from here, awaited, before Square is answered.
 * If the shop's ticket does not send, the answer is 500 so Square brings
 * the notice again and the ticket is tried again.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type PaymentEvent = {
  type?: string;
  data?: {
    object?: {
      payment?: {
        id?: string;
        status?: string;
        order_id?: string;
        location_id?: string;
        source_type?: string;
        created_at?: string;
        note?: string;
        total_money?: { amount?: number };
        receipt_url?: string;
      };
    };
  };
};

type OrderResponse = {
  order?: {
    reference_id?: string;
    line_items?: {
      catalog_object_id?: string;
      name?: string;
      quantity?: string;
      base_price_money?: { amount?: number };
      total_money?: { amount?: number };
    }[];
  };
};

type BatchRetrieveResponse = {
  objects?: { id: string; item_variation_data?: { sku?: string } }[];
};

function verified(raw: string, header: string | null, url: string): boolean {
  const key = process.env.SQUARE_WEBHOOK_SIGNATURE_KEY?.trim();
  if (!key || !header) return false;
  const expected = createHmac("sha256", key).update(url + raw).digest();
  const got = Buffer.from(header, "base64");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** Line items name what sold; variation SKUs say which are OUR products.
    The order's reference_id rides back too: our own API payments carry the
    workroom order id there, which is how a sale gets linked to its ticket. */
async function toLines(
  cfg: SquareConfig,
  orderId: string,
): Promise<{ lines: SquareSaleLine[]; referenceId: string }> {
  const { order } = await square<OrderResponse>(cfg, "GET", `/v2/orders/${orderId}`);
  const items = order?.line_items ?? [];
  const ids = [...new Set(items.map((l) => l.catalog_object_id).filter((id): id is string => !!id))];
  const skuById = new Map<string, string>();
  if (ids.length > 0) {
    const got = await square<BatchRetrieveResponse>(cfg, "POST", "/v2/catalog/batch-retrieve", {
      object_ids: ids,
    });
    for (const o of got.objects ?? []) {
      const sku = o.item_variation_data?.sku;
      if (sku) skuById.set(o.id, sku);
    }
  }
  const { bySlug } = await getCatalog();
  const lines = items.map((l) => {
    const sku = l.catalog_object_id ? skuById.get(l.catalog_object_id) : undefined;
    return {
      // Only a SKU that is genuinely one of our slugs links to a recipe. A
      // custom-amount sale has no catalog object at all and lands as null,
      // which the workroom can then SHOW: "rung without an item" is the
      // habit that starves the inventory, and it should be visible, not
      // silently dropped.
      slug: sku && bySlug.has(sku) ? sku : null,
      name: l.name ?? "(unnamed)",
      qty: Math.max(1, Math.round(Number(l.quantity) || 1)),
      eachCents: l.base_price_money?.amount ?? 0,
      totalCents: l.total_money?.amount ?? 0,
    };
  });
  return { lines, referenceId: order?.reference_id ?? "" };
}

/**
 * Which board order this sale settles, if any. Two recognizers, strongest
 * first: the reference id our own API payments always carry, then a DV
 * number typed into a register ring's note (the fallback for the day staff
 * rings a board order at the counter anyway). "" means a plain walk-out.
 */
async function matchWorkroomOrder(referenceId: string, note: string): Promise<string> {
  const store = getStore();
  // "batch:<id>" is our own pay route's mark for one payment over several
  // orders: the sale links to the first order, the marking is the route's.
  if (referenceId.startsWith("batch:")) {
    const o = await store.getOrder(referenceId.slice(6)).catch(() => null);
    return o ? `batch:${o.id}` : "";
  }
  if (referenceId) {
    const o = await store.getOrder(referenceId).catch(() => null);
    // Never an order removed as written up twice: its number may still be
    // on a printed ticket, and money rung against it would vanish with it.
    if (o && !o.voided) return o.id;
    // A payment carrying one of OUR order ids is that order's and no
    // other's. When the order is not there (a website checkout whose row
    // is not written yet, or whose write failed), the sale stays unlinked
    // rather than matched by the number in its note: website numbers are
    // four random digits, so the note could name another customer's
    // order, and the payment and its receipt would go to them (review,
    // 2026-12-02). A reference that is not ours falls through as before.
    if (referenceId.startsWith("wr_")) return "";
  }
  // Both number shapes: website DV-MMDD-#### and phone DV-MMDD-P###.
  const dv = note.match(/DV-\d{4}-(?:P\d{3,4}|\d{4})/i)?.[0]?.toUpperCase();
  if (dv) {
    const o = await store.getOrderByNumber(dv).catch(() => null);
    if (o && !o.voided) return o.id;
  }
  return "";
}

export async function POST(req: Request) {
  // Signature first, always: nothing below (a database read, a possible
  // token refresh against Square) runs for a POST that is not Square's.
  const raw = await req.text();
  const url = process.env.SQUARE_WEBHOOK_URL?.trim() || req.url;
  if (!verified(raw, req.headers.get("x-square-hmacsha256-signature"), url)) {
    return NextResponse.json({ error: "Bad signature." }, { status: 401 });
  }
  const cfg = await resolveSquare();
  if (!cfg) return NextResponse.json({ error: "Square is not configured." }, { status: 503 });

  const event = JSON.parse(raw) as PaymentEvent;
  if (event.type !== "payment.created" && event.type !== "payment.updated") {
    return NextResponse.json({ ok: true, ignored: event.type ?? "unknown" });
  }
  const payment = event.data?.object?.payment;
  // Payments arrive APPROVED first and COMPLETED after capture; only the
  // completed delivery is money in the drawer.
  if (!payment?.id || payment.status !== "COMPLETED") {
    return NextResponse.json({ ok: true, ignored: payment?.status ?? "no payment" });
  }

  try {
    const detail = payment.order_id
      ? await toLines(cfg, payment.order_id)
      : { lines: [], referenceId: "" };
    // A website order still kept aside goes onto the board first, so the
    // match below finds it and the sale is stored linked to it. A failure
    // here throws to the 500 below: Square sends the notice again.
    const fromWeb = await confirmFromNotice(detail.referenceId, {
      id: payment.id,
      orderId: payment.order_id ?? "",
      totalCents: payment.total_money?.amount ?? 0,
      receiptUrl: payment.receipt_url ?? "",
    });
    const workroomOrderId = await matchWorkroomOrder(detail.referenceId, payment.note ?? "");
    const batch = workroomOrderId.startsWith("batch:");
    const sale: SquareSale = {
      id: payment.id,
      workroomOrderId: batch ? workroomOrderId.slice(6) : workroomOrderId || undefined,
      orderId: payment.order_id ?? "",
      locationId: payment.location_id ?? "",
      source: payment.source_type ?? "UNKNOWN",
      totalCents: payment.total_money?.amount ?? 0,
      paidAt: payment.created_at ?? "",
      lines: detail.lines,
      createdAt: Date.now(),
    };
    await getStore().upsertSquareSale(sale);

    // TIED BY HAND TO ANOTHER ORDER (register-tie.ts): the shop said which
    // order this sale paid, and the store kept that tie just above. A note
    // naming a different order must not pay that one as well, or one sale
    // would sit on two orders. Read back only when there is an order to
    // mark; a failed read marks as before.
    const kept = workroomOrderId && !batch ? await getStore().getSquareSale(payment.id).catch(() => null) : null;
    const tiedElsewhere = kept?.tied === "hand" && !!kept.workroomOrderId && kept.workroomOrderId !== workroomOrderId;

    // A linked sale marks its board order paid, unless the order already is
    // (our /pay route marks synchronously; this covers the register-rung
    // fallback and any race). Best effort: a failed mark is a log line, the
    // sale itself is already stored and Square must not redeliver over it.
    if (workroomOrderId && !batch && !tiedElsewhere) {
      try {
        const order = await getStore().getOrder(workroomOrderId);
        // A held order is not chargeable (2026-10-12); a register ring
        // naming its number stays an unlinked sale rather than settling a
        // ticket that still has open questions.
        // The method as the board would have written it: a payment the
        // board itself started carries the order's id as the reference
        // (card entry on a card or in the quick sale, cash recorded
        // there), so it is "card" or "cash"; one matched only by a DV
        // number typed into a register ring stays "register".
        const viaReference = !!detail.referenceId;
        const record = {
          at: Date.now(),
          method: (payment.source_type === "CASH" ? "cash" : viaReference ? "card" : "register") as "cash" | "card" | "register",
          squarePaymentId: payment.id,
          // Cash rung on the register, matched only by the DV number in its
          // note: real money, never taken back as recorded by mistake.
          ...(payment.source_type === "CASH" && !viaReference ? { rung: true } : {}),
          totalCents: payment.total_money?.amount ?? 0,
          feeCents: 0,
          // The ticket as rung, so a later trim (a fee off) is owed back
          // while a tip or a rounded-up ring is not (derive.ts balanceCents).
          ...(order ? { ticketCents: Math.round(order.subtotal * 100) } : {}),
        };
        // TAKEN BACK as recorded by mistake (derive.ts takeBackPayment):
        // the shop said this payment was not real. Square writes again
        // about a payment it already sent (a refund in the dashboard is a
        // payment.updated), and it must not come back onto the order.
        const takenBack = !!order?.reversedPayments?.some((x) => x.squarePaymentId === payment.id);
        if (takenBack) {
          // nothing to do
        } else if (order && !order.payment && order.status !== "hold") {
          await getStore().setOrderPayment(workroomOrderId, record);
          // A board order paid at the register gets its receipt too (any
          // order with an email, or on account; sendReceiptsFor decides).
          // A website order never reaches here: it is written with its
          // payment already on it (by its checkout, or just above from the
          // kept copy), so this payment is "known" below.
          await receiptsAfterPayment([workroomOrderId], payment.id);
        } else if (order && order.payment && order.status !== "hold") {
          const known = order.payment.squarePaymentId === payment.id || (order.topUps ?? []).some((t) => t.squarePaymentId === payment.id);
          // A bare "Paid another way" mark only: a check keeps its number,
          // and credit moved from another order keeps its other half.
          const byHand = order.payment.method === "other" && !order.payment.squarePaymentId && !order.payment.via;
          if (known) {
            // already on the order
          } else if (byHand && order.payment.totalCents === record.totalCents && !(order.topUps ?? []).length) {
            // The counter marked it "Paid another way" for exactly this
            // amount after a charge the board missed (the quick sale and
            // the card both say to): this IS that charge, so the mark
            // becomes the real record instead of a second payment.
            await getStore().setOrderPayment(workroomOrderId, record);
          } else {
            // Paid once already: a payment the board does not know (a
            // top-up whose board write failed, or a second ring at the
            // register) is added as a top-up, never dropped, so the
            // balance the card shows is what was really collected.
            await getStore().addOrderTopUp(workroomOrderId, record);
            await receiptsAfterPayment([workroomOrderId], payment.id);
          }
        }
      } catch (err) {
        console.error(`square webhook: sale ${payment.id} stored but order ${workroomOrderId} not marked paid`, err);
      }
    }
    if (fromWeb?.mail === "failed" || fromWeb?.mail === "pending") {
      // On the board and stored; the shop's ticket did not send, or is in
      // someone else's hands (the checkout's, most often) and they have
      // not said it went. Not a 200: Square brings the notice again, and
      // by then the emails are sent, or free to be sent from here.
      console.error(`square webhook: website order ${fromWeb.number} is on the board but its ticket ${fromWeb.mail === "failed" ? "did not send" : "is not known to have sent"}; Square will retry`);
      return NextResponse.json({ error: "Ticket not sent." }, { status: 500 });
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("square webhook: sale not stored, Square will retry", err);
    return NextResponse.json({ error: "Not stored." }, { status: 500 });
  }
}

/** For a browser poke while wiring things up. Says whether the pieces exist. */
export async function GET() {
  return NextResponse.json({
    configured: !!(await resolveSquare()),
    signatureKey: !!process.env.SQUARE_WEBHOOK_SIGNATURE_KEY,
  });
}
