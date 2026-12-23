import { site } from "@/lib/site";

/*
  THE DRIVER'S LIST: the order the stops are driven in, and the links that
  open them in a map.

  The order is a suggestion, worked out from where each address sits on
  the map: the shortest loop out from the shop and back that this file
  can find. It measures in a straight line between stops, not along the
  roads, so it is right about which side of town comes first and can be
  wrong about a river or a one-way street. That is why the screen lets
  anyone move a stop, and keeps the order they set.

  It never moves a stop for its time. A stop with a "needed by" time is
  marked on the list, and a person decides how early it has to go.

  No "server-only" here: the screen builds the map links from the same
  functions the server orders the stops with.
*/

/** The shop door, as the US Census address finder places 800 Industrial
    Rd (the same point tools/delivery-miles.mjs measures every mile from). */
export const SHOP_POINT = { lat: 42.26663675, lng: -84.9710069 };

export type RouteStop = {
  id: string;
  /** Absent when the address could not be placed on the map. */
  lat?: number;
  lng?: number;
  /** HH:MM, 24-hour, or empty. */
  neededBy?: string;
  town: string;
  street: string;
};

const RAD = Math.PI / 180;
/** Straight-line miles between two points. */
export function milesBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const dLat = (b.lat - a.lat) * RAD, dLng = (b.lng - a.lng) * RAD;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLng / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const placed = (s: RouteStop): s is RouteStop & { lat: number; lng: number } =>
  typeof s.lat === "number" && typeof s.lng === "number" && Number.isFinite(s.lat) && Number.isFinite(s.lng);

/** Earliest time first, no time last; then town and street, so the stops
    with no place on the map still read in a sensible order. */
const byTimeThenTown = (a: RouteStop, b: RouteStop) =>
  (a.neededBy || "99:99").localeCompare(b.neededBy || "99:99") || a.town.localeCompare(b.town) || a.street.localeCompare(b.street) || a.id.localeCompare(b.id);

/**
 * The suggested order, as ids. Stops on the map first, in the shortest
 * loop from the shop found by "nearest stop next" and then by undoing any
 * crossing that shortens it; stops that are not on the map follow, by
 * time and town. The same stops always give the same order.
 */
export function suggestOrder(stops: RouteStop[], shop = SHOP_POINT): string[] {
  const on = stops.filter(placed).sort((a, b) => a.id.localeCompare(b.id));
  const off = stops.filter((s) => !placed(s)).sort(byTimeThenTown);

  // Nearest stop next, starting at the shop.
  const tour: (RouteStop & { lat: number; lng: number })[] = [];
  const left = [...on];
  let here: { lat: number; lng: number } = shop;
  while (left.length) {
    let best = 0, bestD = Infinity;
    for (let i = 0; i < left.length; i++) {
      const d = milesBetween(here, left[i]);
      if (d < bestD - 1e-9) { bestD = d; best = i; }
    }
    const [next] = left.splice(best, 1);
    tour.push(next);
    here = next;
  }

  // Undo crossings: turn a stretch of the loop around whenever that makes
  // the whole loop (shop, every stop, shop) shorter. A day's deliveries
  // are a few dozen stops at most, so this settles at once.
  const at = (i: number) => (i < 0 || i >= tour.length ? shop : tour[i]);
  let better = true, rounds = 0;
  while (better && rounds++ < 50) {
    better = false;
    for (let i = 0; i < tour.length - 1; i++) {
      for (let j = i + 1; j < tour.length; j++) {
        const before = milesBetween(at(i - 1), at(i)) + milesBetween(at(j), at(j + 1));
        const after = milesBetween(at(i - 1), at(j)) + milesBetween(at(i), at(j + 1));
        if (after < before - 1e-6) {
          tour.splice(i, j - i + 1, ...tour.slice(i, j + 1).reverse());
          better = true;
        }
      }
    }
  }

  // A loop drives the same miles either way round. When stops have a
  // time, go round the way that reaches the earliest one sooner.
  const timed = tour.filter((s) => s.neededBy);
  if (timed.length) {
    const first = [...timed].sort(byTimeThenTown)[0];
    const i = tour.indexOf(first);
    if (tour.length - 1 - i < i) tour.reverse();
  }

  return [...tour.map((s) => s.id), ...off.map((s) => s.id)];
}

/** The address as a map wants it: street, town, state and zip, and never
    a name (a search by name opens whatever listing is nearest). */
export function mapAddress(s: { street: string; town: string; zip: string }): string {
  // A bar is what separates one stop from the next in a route link, so a
  // bar typed into an address would split it into two stops.
  const clean = (t: string) => t.replace(/[|\s]+/g, " ").trim();
  return [clean(s.street), clean(s.town), `${site.address.state} ${clean(s.zip)}`.trim()].filter(Boolean).join(", ");
}

const MAPS_DIR = "https://www.google.com/maps/dir/?api=1&travelmode=driving";

/** Directions to one stop, from wherever the phone is. */
export function directionsHref(s: { street: string; town: string; zip: string }): string {
  return `${MAPS_DIR}&destination=${encodeURIComponent(mapAddress(s))}`;
}

/** Google's own limit for one link: a destination and nine stops before
    it. A longer route is handed over in legs of this many. */
export const STOPS_PER_MAP = 10;
/** Google reads a link of up to 2,048 characters; a leg stops short of
    that, so a run of very long addresses makes a shorter leg, not a link
    with its end cut off. */
const LINK_ROOM = 1900;

/**
 * The route as map links, in legs of up to ten stops. `fromShop` starts
 * the first leg at the shop door; without it the map starts from wherever
 * the phone is, which is right once the van has left.
 */
export function routeHrefs(stops: { street: string; town: string; zip: string }[], fromShop: boolean): { href: string; from: number; to: number }[] {
  const legs: { href: string; from: number; to: number }[] = [];
  const hrefOf = (i: number, n: number) => {
    const leg = stops.slice(i, i + n);
    const via = leg.slice(0, -1).map(mapAddress);
    // After the first leg the map starts from the stop before it.
    const origin = i === 0 ? (fromShop ? mapAddress({ street: site.address.street, town: site.address.city, zip: site.address.zip }) : "") : mapAddress(stops[i - 1]);
    return (
      MAPS_DIR +
      (origin ? `&origin=${encodeURIComponent(origin)}` : "") +
      `&destination=${encodeURIComponent(mapAddress(leg[leg.length - 1]))}` +
      (via.length ? `&waypoints=${encodeURIComponent(via.join("|"))}` : "")
    );
  };
  for (let i = 0; i < stops.length; ) {
    let n = Math.min(STOPS_PER_MAP, stops.length - i);
    while (n > 1 && hrefOf(i, n).length > LINK_ROOM) n--;
    legs.push({ href: hrefOf(i, n), from: i + 1, to: i + n });
    i += n;
  }
  return legs;
}

/** The address a place on the map was found for; when the order's address
    changes, this no longer matches and the place is looked up again. */
export const geoKey = (s: { street: string; town: string; zip: string }) =>
  `${s.street.trim().toLowerCase().replace(/\s+/g, " ")}|${s.town.trim().toLowerCase()}|${s.zip.trim()}`;

/** How a delivery was left, in the list's words. */
export const DROP_OFF = { hand: "Handed to someone", door: "Left at the door", desk: "Left at the front desk" } as const;
export type DropOffHow = keyof typeof DROP_OFF;
