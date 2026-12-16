import { site } from "@/lib/site";

/**
 * What became of a receipt, in words, for the board and the
 * Accounts tab (2026-12-01). One wording for the line at the top of a
 * screen and the line on an order, the delivered note's pattern.
 */
export type ReceiptLike = { at?: number; to: string; via?: "order" | "account"; tried?: string; why?: "none" | "lookup" | "mail-off" | "refused"; cents?: number; pending?: true };

/** Close enough to an address to send to. The quick sale asks before the
    money is taken, while the customer is there to spell it again. */
export const looksLikeEmail = (s: string): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim());
export const QUICK_EMAIL_ERROR = "That email does not look right. Fix it, or clear it to ring the sale without a receipt.";

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const stamp = (ms: number) => new Date(ms).toLocaleString("en-US", { timeZone: site.timeZone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function receiptWord(r: ReceiptLike, onOrder: boolean): string {
  const what = onOrder && r.cents ? `The receipt for ${dollars(r.cents)}` : "The receipt";
  // A send takes seconds. One still marked as sending after two minutes
  // stopped partway (the server went down mid-send): said so, to send again.
  if (r.pending) return r.at && Date.now() - r.at > 120_000 ? `${what} may not have gone: it stopped partway. Send it again to be sure.` : `${what} is being sent.`;
  if (r.to) {
    return onOrder
      ? `Receipt${r.cents ? ` for ${dollars(r.cents)}` : ""} emailed to ${r.to}${r.via === "account" ? " (the account's email on file)" : ""}${r.at ? `, ${stamp(r.at)}` : ""}.`
      : `A receipt went to ${r.to}${r.via === "account" ? ", the account's email on file" : ""}.`;
  }
  if (r.why === "lookup") return `No receipt went${onOrder && r.cents ? ` for ${dollars(r.cents)}` : ""}: the account's email could not be read just then.`;
  if (r.tried) return `${what} to ${r.tried} did not send: ${r.why === "mail-off" ? "the shop's email is not set up on the server" : "the shop's mailbox refused it"}.`;
  return `No receipt went${onOrder && r.cents ? ` for ${dollars(r.cents)}` : ""}: there is no email on the order or on its account.`;
}

/** Several outcomes (one payment, orders going to different addresses). */
export const receiptsWord = (rs: ReceiptLike[] | undefined): string => (rs ?? []).map((r) => receiptWord(r, false)).join(" ");
export const anyReceiptMissed = (rs: ReceiptLike[] | undefined): boolean => (rs ?? []).some((r) => !r.to && !r.pending);
