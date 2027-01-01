import { NextResponse } from "next/server";
import { balanceCents, owedNowCents, saleInstantMs } from "@/lib/workroom/derive";
import { isWorkroomAuthed, LOCKED_ERROR } from "@/lib/workroom/auth";
import { getStore, type SquareSale } from "@/lib/workroom/store";
import { bareMark, nearestSale, planTie, planUntie, saleOnOrder, TIE_DAYS, TIE_OTHER_DAYS } from "@/lib/workroom/register-tie";
import { paymentKey, receiptsAfterPayment, type ReceiptOutcome } from "@/lib/workroom/payment-receipt";

/**
 * RUNG ON THE REGISTER (Katy, 2026-12-29). The board's side of
 * lib/workroom/register-tie.ts: the register sales that belong to no
 * order, and tying one to the order it paid, so the money is counted once.
 *
 *   GET  ?id=<order>&as=pay|mark   the sales this order could be tied to
 *   POST { id, saleId, as }         tie one
 *   POST { id, saleId, untie }      tied to the wrong sale: let it go
 *
 * Behind the workroom cookie like the pay route. Nothing here talks to
 * Square or moves money: the sale is already in Square and already in the
 * day's figures; this only says which order it was for.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** How many unmatched sales each of the two looks returns. Asked for by
    amount first (below), so a busy counter's walk-ins, which stay
    unmatched for good, cannot push the one sale wanted off the list. */
const LIST_MAX = 300;

/** What was rung, in a few words, for telling two sales of one amount apart. */
function whatOf(s: SquareSale): string {
  const names = s.lines.map((l) => `${l.qty > 1 ? `${l.qty} ` : ""}${l.name}`.trim()).filter(Boolean);
  const shown = names.slice(0, 3).join(", ");
  const said = names.length > 3 ? `${shown}, and ${names.length - 3} more` : shown;
  return said.length > 90 ? `${said.slice(0, 89)}…` : said;
}

const asOf = (v: unknown): "pay" | "mark" | null => (v === "pay" || v === "mark" ? v : null);

export async function GET(req: Request) {
  if (!(await isWorkroomAuthed())) return NextResponse.json({ error: LOCKED_ERROR }, { status: 401 });
  const url = new URL(req.url);
  const id = url.searchParams.get("id") ?? "";
  const as = asOf(url.searchParams.get("as"));
  if (!id || !as) return NextResponse.json({ error: "Which order?" }, { status: 400 });
  const store = getStore();
  const order = await store.getOrder(id);
  if (!order) return NextResponse.json({ error: "No such order." }, { status: 404 });
  // What the order is looking for: the mark's amount, or what it owes now
  // (the delivery fee the first payment appends included, as the pay pane
  // quotes it).
  const dueCents = as === "mark" ? (bareMark(order)?.totalCents ?? 0) : owedNowCents(order);
  // THREE LOOKS, not one capped list. Every walk-in stays unmatched for
  // good, so "the newest 300 unmatched sales" stops reaching back 45 days
  // at a counter with more than a handful of walk-ins a day, and the pane
  // would say nothing is waiting for a sale that is. So: the sales of the
  // amount wanted, the whole 45 days; any amount, the last week (a guess,
  // behind a link); and the sales already claimed for THIS order by hand.
  // That last one finds a tie that stopped between its two writes (the
  // sale claimed, the order not yet written): it is on no sheet until the
  // same tap finishes it, and it must not vanish from the only list that
  // can.
  const [exact, recent, mine] = await Promise.all([
    dueCents > 0 ? store.listUnlinkedSquareSales(TIE_DAYS, LIST_MAX, dueCents) : Promise.resolve([] as SquareSale[]),
    as === "pay" ? store.listUnlinkedSquareSales(TIE_OTHER_DAYS, LIST_MAX) : Promise.resolve([] as SquareSale[]),
    store.listHandTiedSquareSales(order.id),
  ]);
  // THE ONE "PAID ANOTHER WAY" WOULD TIE BY ITSELF (register-tie.ts
  // AUTO_TIE_MS), by the pay route's own rule, so the pane can say what
  // Mark paid is about to do before it is tapped.
  const self = as === "pay" && dueCents > 0 ? nearestSale(order, exact, dueCents, Date.now()) : null;
  const seen = new Set<string>();
  const rows = [...mine, ...exact, ...recent].flatMap((s) => {
    if (seen.has(s.id)) return [];
    seen.add(s.id);
    // Only what could really be tied: the plan is the route's own, so the
    // list never offers a sale the tap would refuse (one the order already
    // carries among them).
    const plan = planTie(order, s, as);
    if (!plan.ok) return [];
    return [{ id: s.id, at: saleInstantMs(s.paidAt, s.createdAt), kind: s.source === "CASH" ? "cash" : "card", cents: s.totalCents, what: whatOf(s), afterCents: plan.afterCents, ...(s.workroomOrderId === order.id ? { started: true } : {}), ...(self && s.id === self.id ? { self: true } : {}) }];
  });
  rows.sort((a, b) => b.at - a.at);
  // Said when a look came back full: there may be more than is listed.
  const more = exact.length >= LIST_MAX || recent.length >= LIST_MAX;
  return NextResponse.json({ ok: true, number: order.number, dueCents, sales: rows, days: TIE_DAYS, ...(more ? { more: true } : {}) });
}

export async function POST(req: Request) {
  if (!(await isWorkroomAuthed())) return NextResponse.json({ error: LOCKED_ERROR }, { status: 401 });
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ error: "Empty request." }, { status: 400 });
  }
  const p = (raw ?? {}) as Record<string, unknown>;
  const id = typeof p.id === "string" ? p.id : "";
  const saleId = typeof p.saleId === "string" ? p.saleId : "";
  if (!id || !saleId) return NextResponse.json({ error: "Which order, and which register sale?" }, { status: 400 });
  const store = getStore();
  const order = await store.getOrder(id);
  if (!order) return NextResponse.json({ error: "No such order." }, { status: 404 });

  /* ---------------------------- untie ---------------------------- */
  if (p.untie === true) {
    // The sale first: if the second half fails, the money shows twice
    // (a walk-in and the order), which is seen and fixed by tapping
    // again. The other order would hide it: on no sheet at all.
    // Asked of the order as it stands first, so a refusal touches nothing.
    const dry = planUntie(order, saleId);
    if (!dry.ok) return NextResponse.json({ error: dry.error }, { status: dry.status });
    const sale = await store.getSquareSale(saleId);
    if (!sale) return NextResponse.json({ error: "That register sale is not on file any more, so the payment stays. Call Glazed Web to straighten it out." }, { status: 409 });
    // THE SALE IS ANOTHER ORDER'S NOW (an untie here that let the sale go
    // and then failed to write, and the sale tied elsewhere since): it is
    // counted there, so this order's copy is the extra one. It comes off,
    // and the sale is left where it is. Refusing would leave one sale on
    // two orders with no way to put it right.
    const elsewhere = !!sale.workroomOrderId && sale.workroomOrderId !== order.id;
    const let_go = elsewhere ? false : await store.unlinkSquareSale(saleId, order.id);
    const plan = await store.untieRegisterPayment(order.id, saleId);
    if (!plan.ok) {
      // Nothing came off the order: the sale goes back to it.
      if (let_go && saleOnOrder((await store.getOrder(order.id)) ?? order, saleId)) await store.linkSquareSale(saleId, order.id).catch(() => false);
      return NextResponse.json({ error: plan.error }, { status: plan.status });
    }
    return NextResponse.json({ ok: true, cents: plan.payment.totalCents });
  }

  /* ----------------------------- tie ----------------------------- */
  const as = asOf(p.as);
  if (!as) return NextResponse.json({ error: "Malformed." }, { status: 400 });
  const sale = await store.getSquareSale(saleId);
  if (!sale) return NextResponse.json({ error: "That register sale is not on file. Look at the list again." }, { status: 404 });

  // THE SAME TAP AGAIN (an answer lost on the way back, a second screen):
  // the sale is on the order already. Said as done, and the link is made
  // sure of, never written twice.
  if (saleOnOrder(order, saleId)) {
    if (!sale.workroomOrderId) await store.linkSquareSale(saleId, order.id);
    // What the order owes as it stands, not "nothing": a part payment
    // tapped twice must not tell the Quick sale it is settled.
    return NextResponse.json({ ok: true, known: true, kind: "known", cents: sale.totalCents, afterCents: balanceCents(order), receipts: [] });
  }

  const dry = planTie(order, sale, as);
  if (!dry.ok) {
    if (sale.workroomOrderId && sale.workroomOrderId !== order.id) {
      const other = await store.getOrder(sale.workroomOrderId).catch(() => null);
      return NextResponse.json({ error: `That register sale is already tied to ${other?.number ?? "another order"}. Look at the list again.` }, { status: 409 });
    }
    return NextResponse.json({ error: dry.error }, { status: dry.status });
  }

  // THE CLAIM, then the order. Two screens tying one sale to two orders:
  // one of them is told so here, before anything is written.
  const mine = sale.workroomOrderId === order.id;
  if (!mine && !(await store.linkSquareSale(saleId, order.id))) {
    const now = await store.getSquareSale(saleId);
    const other = now?.workroomOrderId ? await store.getOrder(now.workroomOrderId).catch(() => null) : null;
    return NextResponse.json({ error: `That register sale was just tied to ${other?.number ?? "another order"} on another screen. Look at the list again.` }, { status: 409 });
  }
  let plan;
  try {
    plan = await store.tieRegisterPayment(order.id, sale, as);
  } catch (err) {
    // The write may or may not have landed. Let the sale go only when the
    // order does not carry it; tapping again finishes either way.
    const fresh = await store.getOrder(order.id).catch(() => null);
    if (!mine && fresh && !saleOnOrder(fresh, saleId)) await store.unlinkSquareSale(saleId, order.id).catch(() => false);
    console.error(`[devine] register sale ${saleId} not tied to ${order.number}:`, err);
    return NextResponse.json({ error: "That did not save. Tap it again; nothing is counted twice." }, { status: 500 });
  }
  if (!plan.ok) {
    // Refused at the write. If that is because another tap of the same
    // sale got there first, it is done: the sale stays with the order
    // (letting it go here would leave a paid order beside a walk-in, the
    // very double count this is for).
    const fresh = await store.getOrder(order.id).catch(() => null);
    if (fresh && saleOnOrder(fresh, saleId)) return NextResponse.json({ ok: true, known: true, kind: "known", cents: sale.totalCents, afterCents: balanceCents(fresh), receipts: [] });
    if (!mine && fresh) await store.unlinkSquareSale(saleId, order.id).catch(() => false);
    return NextResponse.json({ error: plan.error }, { status: plan.status });
  }
  // THE RECEIPT, as for any payment (sendReceiptsFor decides who gets
  // one). Not when a mark was swapped: its receipt went when it was made.
  const receipts: ReceiptOutcome[] = plan.kind === "convert" ? [] : await receiptsAfterPayment([order.id], paymentKey(plan.payment));
  return NextResponse.json({ ok: true, kind: plan.kind, cents: plan.payment.totalCents, afterCents: plan.afterCents, receipts });
}
