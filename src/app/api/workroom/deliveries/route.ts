import { NextResponse } from "next/server";
import { site } from "@/lib/site";
import { findPlace, recallPlace } from "@/lib/delivery-lookup";
import { isWorkroomAuthed, LOCKED_ERROR } from "@/lib/workroom/auth";
import { getStore, type WorkroomOrder } from "@/lib/workroom/store";
import { isDeliveryLine, isSetupLine, isTaxLine } from "@/lib/workroom/derive";
import { ownEmail } from "@/lib/workroom/account-email";
import { geoKey, suggestOrder } from "@/lib/workroom/route-order";

/**
 * THE DRIVER'S LIST (Katy, 2026-12-21, the first of the "next builds"):
 * one day's deliveries as stops, in driving order.
 *
 * GET ?day=YYYY-MM-DD (today when absent) answers the stops still to go,
 * in order, and the ones already delivered. Today's list also carries
 * anything dated earlier that never went out, marked late, because a
 * delivery that missed its day is still a delivery to make.
 *
 * The order is the one someone set by hand for that day when there is
 * one, else the suggested one (route-order.ts). To suggest, each address
 * has to be placed on the map: the same US Census address finder that
 * prices a delivery by the mile is asked once per address, and the answer
 * is kept on the order, so a list looked at all day asks once.
 *
 * POST { day, order: [ids] } keeps an order set by hand; { day, clear:
 * true } goes back to the suggested one.
 *
 * Marking a stop out, delivered, or tried is the orders route's PATCH,
 * the same one the board uses, so the delivered email and its record are
 * one code path.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const realDay = (s: string) => DAY.test(s) && !Number.isNaN(Date.parse(`${s}T12:00:00Z`)) && new Date(`${s}T12:00:00Z`).toISOString().slice(0, 10) === s;
const shopDay = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: site.timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));

/** When the address finder does not answer, it is left alone for a
    couple of minutes: a list that polls must not wait on it every time. */
let finderQuietUntil = 0;
const FINDER_QUIET_MS = 2 * 60_000;
/** How many addresses are asked for at once. */
const LOOKUPS_AT_ONCE = 5;
/** How long one look at the list spends placing addresses. A holiday's
    list can hold a hundred new ones; the rest are placed on the next
    look, a few seconds later, and the list says so meanwhile. */
const PLACING_MS = 5000;

const geoOf = (o: WorkroomOrder) => (o.geo && o.geo.key === geoKey(o) ? o.geo : null);

/** Place the stops that have no place yet. `down` when the finder was
    down (now or a moment ago), so the list can say its order is a rough
    one; `waiting` is how many addresses this look did not get to. */
async function placeStops(orders: WorkroomOrder[]): Promise<{ down: boolean; waiting: number }> {
  const need = orders.filter((o) => o.status !== "done" && !geoOf(o));
  if (!need.length) return { down: false, waiting: 0 };
  const keep = async (o: WorkroomOrder, at: { lat: number; lng: number } | null) => {
    const geo = at ? { key: geoKey(o), lat: at.lat, lng: at.lng } : { key: geoKey(o) };
    o.geo = geo;
    await getStore()
      .patchOrder(o.id, { geo })
      .catch((err) => console.error(`[devine] driver's list: the map place for ${o.number} was not kept`, err));
  };
  if (Date.now() < finderQuietUntil) {
    // The finder is being left alone, but what this server already knows
    // costs nothing to use: an address priced this morning, or the same
    // address on another order.
    let unknown = 0;
    for (const o of need) {
      const at = recallPlace({ street: o.street, town: o.town, zip: o.zip });
      if (at === undefined) unknown++;
      else await keep(o, at);
    }
    return { down: unknown > 0, waiting: 0 };
  }
  let down = false;
  const queue = [...need];
  const until = Date.now() + PLACING_MS;
  const worker = async () => {
    while (!down && Date.now() < until) {
      const o = queue.shift();
      if (!o) return;
      const at = await findPlace({ street: o.street, town: o.town, zip: o.zip });
      if (at === "down") {
        down = true;
        return;
      }
      await keep(o, at);
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOOKUPS_AT_ONCE, need.length) }, worker));
  if (down) finderQuietUntil = Date.now() + FINDER_QUIET_MS;
  return { down, waiting: down ? 0 : queue.length };
}

/** The day's orders: [still to go, already delivered]. */
async function dayOrders(day: string, today: string): Promise<[WorkroomOrder[], WorkroomOrder[]]> {
  // Fourteen hours before midnight UTC covers the shop's clock in any
  // season; the exact day is then read off each stamp on that clock.
  const since = Date.parse(`${day}T00:00:00Z`) - 14 * 3600_000;
  const rows = await getStore().listDeliveryStops(day, day === today, since);
  const open = rows.filter((o) => o.status !== "done");
  const done = rows.filter((o) => o.status === "done" && (o.date === day || shopDay(o.dropOff?.at ?? o.deliveredNote?.at ?? 0) === day));
  return [open, done];
}

const manualPos = (o: WorkroomOrder, day: string) => (o.route && o.route.day === day && Number.isFinite(o.route.pos) ? o.route.pos : null);

function stopOf(o: WorkroomOrder, day: string) {
  const geo = geoOf(o);
  return {
    id: o.id,
    number: o.number,
    status: o.status,
    date: o.date,
    late: o.status !== "done" && o.date < day,
    recipient: o.recipient || o.name,
    recipientPhone: o.recipientPhone ?? "",
    company: o.company ?? "",
    street: o.street,
    town: o.town,
    zip: o.zip,
    neededBy: o.neededBy ?? "",
    orderedBy: o.business ? `${o.business}${o.name ? ` (${o.name})` : ""}` : o.name,
    orderedByPhone: o.phone,
    notes: o.notes,
    sympathy: o.occasion === "Sympathy or funeral",
    // What goes on the van: the pieces, not the fee and tax lines.
    items: o.lines.filter((l) => !isDeliveryLine(l) && !isTaxLine(l) && !isSetupLine(l) && !/\bfee\b/i.test(l.name)).map((l) => ({ name: l.name, qty: l.qty })),
    placed: !!geo && typeof geo.lat === "number",
    // Asked for and not found, as against not asked for yet.
    unknown: !!geo && typeof geo.lat !== "number",
    // Whether the Delivered tap will email someone, without putting the
    // customer's address on a phone that has no use for it.
    emailTo: ownEmail(o) ? "order" : o.account ? "account" : "none",
    deliveredAt: o.status === "done" ? o.dropOff?.at ?? o.deliveredNote?.at ?? null : null,
    dropOff: o.dropOff ?? null,
    attempts: o.attempts ?? [],
    noteWent: o.status === "done" && o.deliveredNote ? !!o.deliveredNote.to : null,
  };
}

export async function GET(req: Request) {
  if (!(await isWorkroomAuthed())) return NextResponse.json({ error: LOCKED_ERROR }, { status: 401 });
  const today = site.todayISO();
  const asked = new URL(req.url).searchParams.get("day") ?? "";
  if (asked && !realDay(asked)) return NextResponse.json({ error: "That is not a day." }, { status: 400 });
  const day = asked || today;

  const [open, done] = await dayOrders(day, today);
  const { down: finderDown, waiting } = await placeStops(open);

  const suggested = suggestOrder(
    open.map((o) => {
      const geo = geoOf(o);
      return { id: o.id, lat: geo?.lat, lng: geo?.lng, neededBy: o.neededBy, town: o.town, street: o.street };
    }),
  );
  const rank = new Map(suggested.map((id, i) => [id, i]));
  // An order set by hand comes first, in its own places; a stop written
  // up since then has no place and follows, in the suggested order.
  const manual = open.some((o) => manualPos(o, day) !== null);
  open.sort((a, b) => {
    const pa = manualPos(a, day), pb = manualPos(b, day);
    if (pa !== null && pb !== null) return pa - pb || (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0);
    if (pa !== null || pb !== null) return pa !== null ? -1 : 1;
    return (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0);
  });
  done.sort((a, b) => (a.dropOff?.at ?? a.deliveredNote?.at ?? 0) - (b.dropOff?.at ?? b.deliveredNote?.at ?? 0));

  return NextResponse.json({
    day,
    today,
    manual,
    finderDown,
    waiting,
    stops: open.map((o) => stopOf(o, day)),
    delivered: done.map((o) => stopOf(o, day)),
    backend: getStore().backend,
  });
}

export async function POST(req: Request) {
  if (!(await isWorkroomAuthed())) return NextResponse.json({ error: LOCKED_ERROR }, { status: 401 });
  const p = (await req.json().catch(() => null)) as { day?: unknown; order?: unknown; clear?: unknown } | null;
  const day = p && typeof p.day === "string" && realDay(p.day) ? p.day : "";
  if (!p || !day) return NextResponse.json({ error: "Malformed." }, { status: 400 });
  const [open] = await dayOrders(day, site.todayISO());
  const store = getStore();

  if (p.clear === true) {
    await Promise.all(open.filter((o) => o.route).map((o) => store.patchOrder(o.id, { route: null })));
    return NextResponse.json({ ok: true });
  }

  const ids = Array.isArray(p.order) ? p.order.filter((x): x is string => typeof x === "string") : [];
  const onList = new Set(open.map((o) => o.id));
  // Only stops that are on this day's list take a place; one delivered or
  // canceled since the screen was drawn is skipped, and one written up
  // since then keeps no place and follows the rest.
  const wanted = [...new Set(ids)].filter((id) => onList.has(id));
  if (!wanted.length) return NextResponse.json({ error: "None of those stops are on that day's list any more. Reload the list." }, { status: 409 });
  await Promise.all(wanted.map((id, pos) => store.patchOrder(id, { route: { day, pos } })));
  return NextResponse.json({ ok: true });
}
