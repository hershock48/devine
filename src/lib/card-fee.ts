import { site } from "./site";

/**
 * THE SHOP'S CARD SERVICE FEE (Katy, 2026-12-09: "a place for us to be able
 * to charge a cc service fee"). Optional, one payment at a time: a tick in
 * the board's Take-card pane adds it to that one card charge. Nothing rides
 * a card unless someone ticks it; cash, checks and by-hand marks never carry
 * it; the website checkout does not offer it. It is the SHOP'S money and
 * stays in her Square account, unlike the 99 cent Convenience fee on website
 * orders, which is Glazed Web's.
 *
 * One copy of the arithmetic and of the names, read by the pane (what it
 * shows), the pay route (what it charges) and the webhook (what it knows on
 * a Square order), so the three cannot drift apart.
 *
 * THE CARD BRANDS' RULES, as read 2026-12-09 (Visa's merchant rules and
 * Square's own help pages; the README has the links): a fee for paying by
 * card goes on CREDIT cards only, never debit or prepaid; it may not be more
 * than 3%, nor more than the card costs the shop to take; the customer is
 * told before paying and sees it as its own line on the receipt. The rate
 * lives in site.ts; keep it at or under 3.
 */
const pct = (): number => {
  const p = site.cardServiceFee.pct;
  return site.cardServiceFee.on && Number.isFinite(p) && p > 0 ? p : 0;
};

/** Whether the tick is offered at all. */
export const cardFeeOffered = (): boolean => pct() > 0;

/** The rate as a label: 3 reads "3%", 2.5 reads "2.5%". */
export const cardFeePctLabel = (): string => `${pct()}%`;

/** The line as Square, the ticket and the receipt name it. */
export const cardFeeLineName = (): string => `Card service fee (${cardFeePctLabel()})`;

/** The fee, in cents, on a card charge of this many cents. Whole cents in
    and out; a half cent rounds up, the same on the screen and the server
    because both call this. */
export const cardFeeCentsOn = (chargeCents: number): number => (chargeCents > 0 ? Math.round((chargeCents * pct()) / 100) : 0);

/** A Square order line that is the shop's card fee, by either name it has
    carried: "Card fee (3%)" in September 2026, and the name above. */
export const isCardFeeLine = (name: string): boolean => /^Card (service )?fee \(/.test(name);

/**
 * ONE FEE OVER SEVERAL ORDERS PAID TOGETHER: each order's share, in the
 * order given. By running total, so the shares add up to the fee to the
 * cent, none is negative, and an order the charge did not reach (0) gets
 * none of the fee.
 */
export const cardFeeShares = (amounts: number[], feeCents: number): number[] => {
  const total = amounts.reduce((s, a) => s + Math.max(0, a), 0);
  if (feeCents <= 0 || total <= 0) return amounts.map(() => 0);
  let run = 0;
  let given = 0;
  return amounts.map((a) => {
    run += Math.max(0, a);
    const upTo = Math.round((feeCents * run) / total);
    const share = upTo - given;
    given = upTo;
    return share;
  });
};
