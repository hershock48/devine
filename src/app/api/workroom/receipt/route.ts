import { NextResponse } from "next/server";
import { isWorkroomAuthed, LOCKED_ERROR } from "@/lib/workroom/auth";
import { paymentKey, sendReceiptsFor } from "@/lib/workroom/payment-receipt";
import { getStore } from "@/lib/workroom/store";
import { ownEmail } from "@/lib/workroom/account-email";

/**
 * A RECEIPT, SENT AGAIN OR SENT LATE (2026-12-01: "Can there be something
 * on each order that allows us to send them an email of their receipt?").
 * The receipt goes by itself when a payment is recorded; this is the button
 * on each order, for one that did not reach anyone (no email at the time,
 * the mailbox down) or that the customer asks for again. The newest payment
 * on the order, to the address the order, or its account, has now.
 */
export const runtime = "nodejs";

export async function POST(req: Request) {
  if (!(await isWorkroomAuthed())) return NextResponse.json({ error: LOCKED_ERROR }, { status: 401 });
  const p = (await req.json().catch(() => null)) as { id?: unknown } | null;
  const id = typeof p?.id === "string" ? p.id : "";
  if (!id) return NextResponse.json({ error: "Malformed." }, { status: 400 });
  const o = await getStore().getOrder(id);
  if (!o) return NextResponse.json({ error: "No such order." }, { status: 404 });
  if (!o.account && !ownEmail(o)) return NextResponse.json({ error: "There is no email on this order. Edit the order to add one, then send the receipt." }, { status: 409 });
  if (o.voided) return NextResponse.json({ error: "That order was removed as written up twice, so no receipt goes for it." }, { status: 409 });
  if (o.status === "canceled") return NextResponse.json({ error: "That order is canceled, so no receipt goes for it." }, { status: 409 });
  const pays = [o.payment, ...(o.topUps ?? [])].filter((q): q is NonNullable<typeof q> => !!q && q.via !== "credit" && q.totalCents - q.feeCents > 0);
  const last = pays.sort((a, b) => b.at - a.at)[0];
  if (!last) return NextResponse.json({ error: "No payment is on this order to send a receipt for." }, { status: 409 });
  // A double tap, or two screens: the claim lets one through, and not
  // within ten seconds of one that went (payment-receipt.ts). A receipt
  // that could not go does not count, so a late send goes at once.
  const receipts = await sendReceiptsFor([id], paymentKey(last), { again: true });
  if (!receipts.length) return NextResponse.json({ error: "That receipt went out just now. Give it a few seconds before sending it again." }, { status: 409 });
  return NextResponse.json({ ok: true, receipts });
}
