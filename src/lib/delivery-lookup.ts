import "server-only";
import { site, deliveryFeeFor } from "@/lib/site";
import { byMileOn, feeForMiles, roundMiles, type DeliveryPrice } from "@/lib/delivery-miles";
import { milesNear } from "@/lib/delivery-table";

/*
  FINDING THE MILES FOR AN ADDRESS, and pricing the delivery.

  Two steps. First the address is placed on the map by the US Census
  Bureau's public address finder (free, no account, no key; it is sent the
  street, town, state and zip and nothing about who the flowers are for).
  Then the miles are read from our own table of driving miles from the
  shop (delivery-table.ts).

  EVERY WAY THIS CAN FAIL ENDS AT THE ZIP SHEET: the finder is down or
  slow, the address is not one it knows (a new street, a typo, a building
  name with no number), the spot is nowhere near a road in the table. The
  delivery is then priced the way every delivery was before 2026-12, so a
  customer is never told "we cannot price this" because a map service had
  a bad minute.
*/

export type DeliveryAddress = { street: string; town: string; zip: string };

/** `at` is where the finder placed the address, when it placed it at one
    spot: the driver's list orders its stops by it (findPlace below). */
export type MilesFound =
  | { ok: true; miles: number; matched: string; at?: { lat: number; lng: number } }
  /** address: the finder knows no such address. service: the finder did not
      answer. map: found, but not near a road we have miles for. */
  | { ok: false; why: "address" | "service" | "map"; at?: { lat: number; lng: number } };

const FINDER = "https://geocoding.geo.census.gov/geocoder/locations/address";
/** The finder usually answers in a quarter of a second; a checkout waits
    this long for it and no longer. */
const FINDER_WAIT_MS = 4500;
const REMEMBER_MS = 6 * 60 * 60 * 1000;
/** Two matches for one typed address count as the same place when their
    driving miles are within this of each other. */
const SAME_PLACE_MILES = 0.5;
const REMEMBER_MAX = 400;

type Remembered = { at: number; found: MilesFound };
const memo = (): Map<string, Remembered> => {
  const g = globalThis as typeof globalThis & { __devineMiles?: Map<string, Remembered> };
  if (!g.__devineMiles) g.__devineMiles = new Map();
  return g.__devineMiles;
};

/** The street as the finder wants it: one line, no apartment or suite on
    the end (it matches buildings, and a unit number makes it miss). */
export function streetForFinder(street: string): string {
  return street
    .replace(/\s+/g, " ")
    // A unit has a number in it or is one letter ("Apt 4", "Lot 12A",
    // "Suite B", "#3"), so "Unit St" and "Lot Rd" are left alone.
    .replace(/(?:[,;]\s*|\s+)(?:(?:apt|apartment|unit|suite|ste|lot|room|bldg|building|trlr|trailer)\.?\s*#?\s*|#\s*)(?:[a-z]?\d[\w-]*|[a-z])\s*$/i, "")
    .replace(/[,;]\s*$/, "")
    .trim();
}

const keyOf = (a: DeliveryAddress) => `${streetForFinder(a.street).toLowerCase()}|${a.town.trim().toLowerCase()}|${a.zip.trim()}`;

type FinderMatch = { coordinates?: { x?: unknown; y?: unknown }; matchedAddress?: unknown; addressComponents?: { zip?: unknown } };

/** The driving miles from the shop to this address. Never throws. */
export async function findMiles(a: DeliveryAddress): Promise<MilesFound> {
  const street = streetForFinder(a.street);
  const zip = a.zip.trim();
  // The finder needs a house number and a street name; without both there
  // is nothing to ask it.
  if (!/\d/.test(street) || !/[a-z]/i.test(street) || !/^\d{5}$/.test(zip)) return { ok: false, why: "address" };

  const key = keyOf(a);
  const held = memo().get(key);
  if (held && Date.now() - held.at < REMEMBER_MS) return held.found;

  let found: MilesFound;
  try {
    const base = process.env.DELIVERY_FINDER_URL?.trim() || FINDER;
    const q = new URLSearchParams({ street, city: a.town.trim(), state: site.address.state, zip, benchmark: "Public_AR_Current", format: "json" });
    const res = await fetch(`${base}?${q}`, { signal: AbortSignal.timeout(FINDER_WAIT_MS), cache: "no-store" });
    if (!res.ok) throw new Error(`finder answered ${res.status}`);
    const body = (await res.json()) as { result?: { addressMatches?: FinderMatch[] } };
    const matches = Array.isArray(body?.result?.addressMatches) ? body.result.addressMatches : [];
    // The match in the zip the customer typed, else one in another zip we
    // deliver to (a road on a zip line). A match anywhere else is not this
    // delivery.
    const usable = (m: FinderMatch) => typeof m?.coordinates?.x === "number" && typeof m?.coordinates?.y === "number";
    const zipOf = (m: FinderMatch) => (typeof m?.addressComponents?.zip === "string" ? m.addressComponents.zip : "");
    const inZip = matches.filter((x) => usable(x) && zipOf(x) === zip);
    const pool = inZip.length ? inZip : matches.filter((x) => usable(x) && deliveryFeeFor(zipOf(x)) !== undefined);
    const m = pool[0];
    if (!m) {
      found = { ok: false, why: "address" };
    } else {
      const nears = pool.map((x) => milesNear(x.coordinates!.y as number, x.coordinates!.x as number));
      const near = nears[0];
      // ONE TYPED ADDRESS, TWO PLACES: "500 Michigan Ave" with no East or
      // West comes back from the finder as both, and the two can sit
      // miles apart. Which one the customer means is not ours to guess,
      // so when the candidates would not price alike the answer is "not
      // found" and the zip sheet prices the delivery.
      const known = nears.flatMap((n) => (n ? [n.miles] : []));
      const apart = known.length > 1 ? Math.max(...known) - Math.min(...known) : 0;
      const at = { lat: m.coordinates!.y as number, lng: m.coordinates!.x as number };
      found = apart > SAME_PLACE_MILES
        ? { ok: false, why: "address" }
        : near
          ? { ok: true, miles: roundMiles(near.miles), matched: typeof m.matchedAddress === "string" ? m.matchedAddress : "", at }
          : { ok: false, why: "map", at };
    }
  } catch (err) {
    console.error("[devine] delivery miles: the address finder did not answer; priced by the zip sheet:", err instanceof Error ? err.message : err);
    // Not remembered: the next ask tries the finder again.
    return { ok: false, why: "service" };
  }

  const m = memo();
  if (m.size >= REMEMBER_MAX) {
    const oldest = m.keys().next().value;
    if (oldest !== undefined) m.delete(oldest);
  }
  m.set(key, { at: Date.now(), found });
  return found;
}

/**
 * WHERE AN ADDRESS SITS ON THE MAP, for the driver's list (2026-12-22),
 * which puts the day's stops in driving order. The same lookup that
 * prices a delivery, so an address priced this morning is already
 * remembered. "down" means the finder did not answer and is worth asking
 * again later; null means it does not know the address, or knows two
 * places for it.
 */
export async function findPlace(a: DeliveryAddress): Promise<{ lat: number; lng: number } | null | "down"> {
  const found = await findMiles(a);
  if (found.at) return found.at;
  return !found.ok && found.why === "service" ? "down" : null;
}

/**
 * The same answer when it can be had WITHOUT asking the finder: an address
 * this server already looked up, or one with nothing to ask about (no
 * house number, no zip). Undefined means the finder would have to be
 * asked. For the stretch after the finder failed, when the driver's list
 * leaves it alone but should still use what is already known.
 */
export function recallPlace(a: DeliveryAddress): { lat: number; lng: number } | null | undefined {
  const street = streetForFinder(a.street);
  if (!/\d/.test(street) || !/[a-z]/i.test(street) || !/^\d{5}$/.test(a.zip.trim())) return null;
  const held = memo().get(keyOf(a));
  if (!held || Date.now() - held.at >= REMEMBER_MS) return undefined;
  return held.found.at ?? null;
}

/**
 * WHAT THIS DELIVERY COSTS. Undefined means the zip is not one we deliver
 * to through the website (not on her sheet), exactly as before; the sheet
 * is still the list of places. With the by-the-mile switch on and the
 * address found, the miles price it; otherwise the sheet does.
 */
export async function priceDelivery(a: DeliveryAddress): Promise<DeliveryPrice | undefined> {
  const sheet = deliveryFeeFor(a.zip.trim());
  if (sheet === undefined) return undefined;
  if (!byMileOn()) return { fee: sheet, by: "sheet" };
  const found = await findMiles(a);
  return found.ok ? { fee: feeForMiles(found.miles), by: "mile", miles: found.miles } : { fee: sheet, by: "sheet" };
}
