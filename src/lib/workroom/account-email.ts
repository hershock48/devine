import "server-only";
import { getStore, type WorkroomOrder } from "@/lib/workroom/store";

/**
 * THE EMAIL ON FILE FOR AN ORDER'S ACCOUNT (Katy, 2026-11-19): the newest
 * address typed on any of that account's orders, which is the one the
 * Accounts tab shows and sends statements to (Accounts.tsx groupAccounts:
 * a business is one account whoever calls; a person is their phone). An
 * account order written up without an email of its own sends its
 * delivered note and its payment receipts here.
 */
export async function accountEmailFor(o: WorkroomOrder): Promise<string> {
  const digits = (v: string) => v.replace(/[^0-9]/g, "").slice(-10);
  const biz = (o.business ?? "").trim().toLowerCase();
  const ph = digits(o.phone);
  const sameAccount = (c: { business?: string; phone: string }) => {
    const cb = (c.business ?? "").trim().toLowerCase();
    if (biz) return cb === biz;
    // A person's account is their phone. A name alone is NOT enough to
    // send one customer's news to an address: two people can share a
    // name, and then the email would reach a stranger.
    return !cb && ph.length >= 7 && digits(c.phone) === ph;
  };
  // The newest by date, sorted here: the two stores do not list contacts
  // in the same order.
  const hit = (await getStore().listOrderContacts())
    .filter((c) => c.account && (c.email ?? "").includes("@") && sameAccount(c))
    .sort((x, y) => y.createdAt - x.createdAt)[0];
  return hit?.email.trim() ?? "";
}

/** The order's own address when it is one; "none" or a phone number typed
    in the email box is not. */
export const ownEmail = (o: { email?: string | null }): string => {
  const own = (o.email ?? "").trim();
  return own.includes("@") ? own : "";
};
