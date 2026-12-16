import { site } from "@/lib/site";

/*
  DELIVERY BY THE MILE: the sum, and the words for it.

  One copy of the arithmetic, read by the cart, the checkout route, the
  board's phone form and the delivery page, so the price a customer is
  shown, the price the card is charged and the price on the ticket cannot
  drift apart. The rates live in site.ts (deliveryByMile); nothing here
  holds a number of its own.

  This file runs in the browser too, so it stays plain arithmetic. Finding
  the miles for an address is the server's job (delivery-lookup.ts).
*/

/** How one delivery was priced: by the miles to the address, or by the zip
    sheet (the switch is off, or the address could not be found on the map). */
export type DeliveryPrice =
  | { fee: number; by: "mile"; miles: number }
  | { fee: number; by: "sheet" };

const money = (n: number) => `$${n.toFixed(2)}`;

/** Miles as the site says them and charges them: to the tenth, the way a
    map app prints a distance, so a customer checking it sees our number. */
export const roundMiles = (miles: number): number => Math.round(miles * 10) / 10;

/** Is the by-the-mile price switched on? */
export const byMileOn = (): boolean => site.deliveryByMile.on;

/** The fee for a delivery this many miles from the shop door (one way). */
export function feeForMiles(miles: number): number {
  const r = site.deliveryByMile;
  const driven = roundMiles(miles) * (r.roundTrip ? 2 : 1);
  const fee = Math.round((r.baseFee + r.perMile * driven) * 100) / 100;
  return Math.max(r.leastFee, fee);
}

/** "12.4 miles", "1 mile". When the drive back is charged too it says so,
    "12.4 miles each way", or $24.80 beside 12.4 miles at $1.00 a mile
    reads as a mistake. */
export const milesWords = (miles: number): string => {
  const m = roundMiles(miles);
  return `${m % 1 === 0 ? m.toFixed(0) : m.toFixed(1)} ${m === 1 ? "mile" : "miles"}${site.deliveryByMile.roundTrip ? " each way" : ""}`;
};

/** The rule in a customer's words, built from the rates so a change to a
    rate changes every sentence that states it: "$1.00 a mile from our shop
    in Marshall". */
export function mileRuleWords(): string {
  const r = site.deliveryByMile;
  const per = `${money(r.perMile)} a mile`;
  const way = r.roundTrip ? ", there and back," : "";
  return r.baseFee > 0
    ? `${money(r.baseFee)}, plus ${per}${way} from our shop in ${site.address.city}`
    : `${per}${way} from our shop in ${site.address.city}`;
}

/** The least a delivery costs, as a sentence end, or nothing when there is
    no floor: "$8.95 at the least". */
export const leastFeeWords = (): string =>
  site.deliveryByMile.leastFee > 0 ? `${money(site.deliveryByMile.leastFee)} at the least` : "";

/** Does this ticket line say it was priced by the mile? (Its label ends
    "..., 12.4 miles)" or "..., 12.4 miles each way)".) The board reads this
    to say where a fee came from. */
export const isMileLine = (name: string): boolean => /, \d+(?:\.\d)? miles?(?: each way)?\)$/.test(name);

/** The label on a ticket line, a receipt row or an email row. */
export const deliveryLabel = (zip: string, price?: DeliveryPrice | null): string =>
  price && price.by === "mile" ? `Delivery (${zip || "no zip"}, ${milesWords(price.miles)})` : `Delivery (${zip || "no zip"})`;
