import { NextResponse } from "next/server";
import { priceDelivery } from "@/lib/delivery-lookup";
import { byMileOn } from "@/lib/delivery-miles";
import { deliveryFeeFor, fiveDigitZip } from "@/lib/site";

/*
  WHAT WOULD THIS DELIVERY COST? The cart asks here once the street, town
  and zip are typed, and shows the answer before the card is asked for.
  The checkout route prices the order again by the same function and
  refuses to charge a figure the customer was not shown, so this answer is
  a quote, never the thing that sets the charge.

  Kept from being a free map service for strangers: only zips on her
  delivery sheet are looked up at all, and one address gets 120 asks every
  ten minutes (the shop's own counter shares one, on its busiest day).
*/

export const dynamic = "force-dynamic";

const WINDOW_MS = 10 * 60 * 1000;
const LIMIT = 120;

function throttled(ip: string): boolean {
  const g = globalThis as typeof globalThis & { __devineQuoteBuckets?: Map<string, { n: number; resetAt: number }> };
  if (!g.__devineQuoteBuckets) g.__devineQuoteBuckets = new Map();
  const now = Date.now();
  if (g.__devineQuoteBuckets.size > 5000) g.__devineQuoteBuckets.clear();
  const b = g.__devineQuoteBuckets.get(ip);
  if (!b || now > b.resetAt) {
    g.__devineQuoteBuckets.set(ip, { n: 1, resetAt: now + WINDOW_MS });
    return false;
  }
  b.n += 1;
  return b.n > LIMIT;
}

const str = (v: unknown, max: number): string => (typeof v === "string" ? v.trim().slice(0, max) : "");

export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    const raw: unknown = await req.json();
    body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  } catch {
    return NextResponse.json({ ok: false, error: "Nothing to price." }, { status: 400 });
  }
  const street = str(body.street, 160), town = str(body.town, 80), zip = fiveDigitZip(str(body.zip, 10));
  const sheet = deliveryFeeFor(zip);
  if (sheet === undefined) return NextResponse.json({ ok: false, reason: "zip" });

  // Past the limit the answer is the sheet price, the same one a failed
  // lookup gives, so a busy shop counter sharing one address is slowed to
  // the old price and never shown an error.
  const ip = (req.headers.get("x-forwarded-for") || "local").split(",")[0].trim();
  const price = !byMileOn() || throttled(ip) ? ({ fee: sheet, by: "sheet" } as const) : await priceDelivery({ street, town, zip });
  if (!price) return NextResponse.json({ ok: false, reason: "zip" });
  return NextResponse.json({
    ok: true,
    by: price.by,
    feeCents: Math.round(price.fee * 100),
    ...(price.by === "mile" ? { miles: price.miles } : {}),
  });
}
