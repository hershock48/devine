"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ReceiptLike } from "@/lib/workroom/receipt-words";
import { textButton } from "@/components/workroom/ui";
import { site } from "@/lib/site";
import { TIE_DAYS, TIE_OTHER_DAYS } from "@/lib/workroom/register-tie";

/**
 * RUNG ON THE REGISTER (Katy, 2026-12-29): the pane that ties an order to
 * the Square register sale that paid it, so the money is counted once.
 * See lib/workroom/register-tie.ts for the rule and api/workroom/rings
 * for the route. Two uses:
 *
 *   as="pay"   on an order that still owes: the sale becomes its payment.
 *   as="mark"  on an order marked "Paid another way": the sale takes the
 *              mark's place (only a sale of the mark's exact amount).
 *
 * The list is the register sales that belong to no order. Those for the
 * amount the order is looking for come first, since that is nearly always
 * the one; a sale for a different amount is behind a link, and says what
 * it would leave before it is tied. A sale takes about a minute to arrive
 * from Square, so the pane looks again by itself while it is open.
 */

export type RegisterSale = { id: string; at: number; kind: "cash" | "card"; cents: number; what: string; afterCents: number; started?: boolean; /** Paid another way would tie this one by itself (the rings route says). */ self?: boolean };
export type Tied = { kind: "first" | "topUp" | "convert" | "known"; cents: number; afterCents: number; receipts?: ReceiptLike[] };

const dollars = (c: number) => `$${(c / 100).toFixed(2)}`;
const day = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: site.timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
/** "today, 2:14 PM" or "Mon, Dec 28, 2:14 PM", on the shop's clock. */
export const saleWhen = (ms: number): string => {
  const time = new Date(ms).toLocaleTimeString("en-US", { timeZone: site.timeZone, hour: "numeric", minute: "2-digit" });
  return day(ms) === day(Date.now()) ? `today, ${time}` : `${new Date(ms).toLocaleDateString("en-US", { timeZone: site.timeZone, weekday: "short", month: "short", day: "numeric" })}, ${time}`;
};
/** Said when the workroom tied a register sale by itself in place of a
    "Paid another way" mark (register-tie.ts AUTO_TIE_MS): what happened,
    why, and where the way back is. */
export const sameMoneyNote = (r: { at: number; kind: string; cents: number }, number: string): string =>
  `The register rang a ${r.kind} sale for ${dollars(r.cents)} ${saleWhen(r.at)}, so ${number} was tied to that sale and the money is counted once. If that sale was a different customer, use "Different money? Undo" on the order.`;
/** What tying a sale of another amount would leave, in a sentence. */
const leaves = (s: RegisterSale, dueCents: number): string =>
  s.afterCents > 0
    ? `${dollars(s.afterCents)} would still be due on the order.`
    : s.afterCents < 0
      ? `${dollars(-s.afterCents)} would show as owed back to the customer.`
      : s.cents > dueCents
        ? `${dollars(s.cents - dueCents)} more than the order: the extra stays with the register sale, as a tip or a round-up. One register sale ties to one order only, so if it also paid for another order, do not use it here.`
        : "";

/** How long the pane keeps looking by itself, and how often. */
const LOOK_EVERY_MS = 6000;
const LOOKS = 50;
/** A sale for a different amount is only offered this far back. */
const OTHER_DAYS = TIE_OTHER_DAYS;
/** A tie that was started on this order and never finished. */
const STARTED = "Started on this order and not finished. Use it to finish, so it is counted.";
/** The sale whose answer never came back. */
const LOST = "The connection dropped while this one was saving. Use it again to make sure.";

/** The register sales an order could be tied to, re-read while `active`. */
export function useRegisterSales(orderId: string, as: "pay" | "mark", active: boolean, hold?: { current: boolean }) {
  const [sales, setSales] = useState<RegisterSale[] | null>(null);
  const [more, setMore] = useState(false);
  const [dueCents, setDueCents] = useState(0);
  const [error, setError] = useState("");
  const [looking, setLooking] = useState(false);
  const alive = useRef(true);
  const look = useCallback(async () => {
    setLooking(true);
    try {
      const r = await fetch(`/api/workroom/rings?id=${encodeURIComponent(orderId)}&as=${as}`, { cache: "no-store" });
      const d = (await r.json().catch(() => null)) as { ok?: boolean; error?: string; dueCents?: number; sales?: RegisterSale[]; more?: boolean } | null;
      if (!alive.current) return;
      if (!r.ok || !d?.ok) {
        setError(d?.error || "The register sales did not load.");
        return;
      }
      setError("");
      setDueCents(Number(d.dueCents) || 0);
      setSales(d.sales ?? []);
      setMore(!!d.more);
    } catch {
      if (alive.current) setError("The connection dropped, so the register sales did not load.");
    } finally {
      if (alive.current) setLooking(false);
    }
  }, [orderId, as]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (!active) return;
    look();
    let n = 0;
    const t = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      // Not while a tap is saving: the list would move under the finger,
      // and the sale being tied would flash as started, then vanish.
      if (hold?.current) return;
      if (++n > LOOKS) return clearInterval(t);
      look();
    }, LOOK_EVERY_MS);
    return () => clearInterval(t);
  }, [active, look, hold]);
  return { sales, more, dueCents, error, looking, look };
}

export function RegisterTie({ orderId, as, onTied, onClose }: { orderId: string; as: "pay" | "mark"; onTied: (t: Tied) => void; onClose: () => void }) {
  const saving = useRef(false);
  const { sales, more, dueCents, error: loadError, look } = useRegisterSales(orderId, as, true, saving);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [others, setOthers] = useState(false);
  /* THE ANSWER WAS LOST (the connection dropped after the tap): the tie
     may have saved, and then the next look no longer lists the sale, so
     "tap it again" would have nothing to tap. The sale is kept here, at
     the top, until a tap gets an answer. The route says "done" for a tie
     that did save, so the second tap is safe either way. */
  const [lost, setLost] = useState<RegisterSale | null>(null);
  // Focus comes to the pane when it opens: the button that opened it is
  // gone from the page, and focus would fall back to the top.
  const pane = useRef<HTMLDivElement>(null);
  useEffect(() => {
    pane.current?.focus({ preventScroll: true });
  }, []);
  // A tie started on this order and never finished is always in the first
  // list, whatever its amount or age: it is on no sheet until it is.
  const listed = (sales ?? []).filter((s) => s.id !== lost?.id);
  const exact = [...(lost ? [lost] : []), ...listed.filter((s) => s.cents === dueCents || s.started)];
  const since = Date.now() - OTHER_DAYS * 86_400_000;
  const other = listed.filter((s) => s.cents !== dueCents && !s.started && s.at >= since);

  async function tie(s: RegisterSale) {
    if (busy) return;
    if (s.id !== lost?.id && s.cents !== dueCents && !window.confirm(`That sale is ${dollars(s.cents)} and the order owes ${dollars(dueCents)}. ${leaves(s, dueCents)} Use it anyway?`)) return;
    saving.current = true;
    setBusy(s.id);
    setError("");
    try {
      const r = await fetch("/api/workroom/rings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: orderId, saleId: s.id, as }) });
      const d = (await r.json().catch(() => null)) as ({ ok?: boolean; error?: string } & Partial<Tied>) | null;
      if (!r.ok || !d?.ok) {
        setError(d?.error || "That did not save.");
        setLost(null);
        // The list may be what changed (the sale tied on another screen).
        look();
        return;
      }
      setLost(null);
      onTied({ kind: d.kind ?? "first", cents: d.cents ?? s.cents, afterCents: d.afterCents ?? 0, receipts: d.receipts });
    } catch {
      setLost(s);
      setError("The connection dropped, so this may or may not have saved. Tap the sale again: it is never counted twice.");
    } finally {
      saving.current = false;
      setBusy("");
    }
  }

  const row = (s: RegisterSale, note: string) => (
    <li key={s.id} style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", padding: "8px 0", borderTop: "1px solid var(--line)" }}>
      <span style={{ flex: "1 1 220px", minWidth: 0, overflowWrap: "anywhere", fontSize: 14.5 }}>
        <strong>{dollars(s.cents)}</strong> {s.kind}, {saleWhen(s.at)}
        {s.what ? <span className="muted"> · {s.what}</span> : null}
        {note ? <span style={{ display: "block", fontSize: 13.5, color: "var(--rose-ink)" }}>{note}</span> : null}
      </span>
      {/* The name starts with the words on the button, and is left to the
          button's own text while it says Saving. */}
      <button type="button" className="btn" disabled={busy !== ""} onClick={() => tie(s)} aria-label={busy === s.id ? undefined : `Use this sale: ${dollars(s.cents)} ${s.kind}, ${saleWhen(s.at)}`}>
        {busy === s.id ? "Saving…" : "Use this sale"}
      </button>
    </li>
  );

  return (
    <div ref={pane} tabIndex={-1} role="group" aria-label="Rung on the register" className="panel" style={{ margin: "8px 0 0", padding: 12, display: "grid", gap: 8 }}>
      <strong style={{ fontSize: 14.5 }}>Rung on the register</strong>
      <span style={{ fontSize: 14 }}>
        {as === "pay"
          ? "For a card or cash already taken on the Square register. Pick that sale and the order is paid with it, so the money is counted once."
          : "If this order's money was taken on the Square register, pick that sale. It takes the place of the paid mark, so the money is counted once."}
      </span>
      {sales === null && !loadError ? (
        <span role="status" className="muted" style={{ fontSize: 14 }}>
          Looking for register sales…
        </span>
      ) : null}
      {exact.length > 0 && <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>{exact.map((s) => row(s, s.id === lost?.id ? LOST : s.started ? STARTED : ""))}</ul>}
      {sales !== null && exact.length === 0 && (
        <p role="status" style={{ margin: 0, fontSize: 14 }}>
          {as === "pay" && dueCents <= 0
            ? "Nothing is due on this order now, so there is no sale to pick. Close this and look at the card."
            : as === "pay"
            ? `No register sale for ${dollars(dueCents)} is waiting yet. A sale shows here about a minute after it is rung.`
            : `No register sale for ${dollars(dueCents)} from the last ${TIE_DAYS} days is waiting. If it was rung for a different amount, use "Marked paid by mistake? Undo" on this order, then Rung on the register, which lists other amounts from the last ${OTHER_DAYS} days.`}
        </p>
      )}
      {as === "pay" && sales !== null && other.length > 0 && (
        others ? (
          <>
            <span style={{ fontSize: 14, fontWeight: 600 }}>Register sales for a different amount, last {OTHER_DAYS} days</span>
            <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>{other.map((s) => row(s, leaves(s, dueCents)))}</ul>
          </>
        ) : (
          <p style={{ margin: 0 }}>
            <button type="button" onClick={() => setOthers(true)} style={{ ...textButton, fontSize: 13.5, textAlign: "left" }}>
              Rung for a different amount? Show the other register sales
            </button>
          </p>
        )
      )}
      {more && (
        <span className="muted" style={{ fontSize: 13.5 }}>
          There are more register sales than fit in this list, so an older one may be missing. Call Glazed Web if the sale is not here.
        </span>
      )}
      {(error || loadError) && (
        <span role="alert" style={{ fontWeight: 600, color: "var(--rose-ink)", fontSize: 14 }}>
          {error || loadError}
        </span>
      )}
      {/* Look again is always here: the pane stops looking by itself after
          a few minutes, and a sale rung later must still be reachable. */}
      <p style={{ margin: 0, display: "flex", gap: 18, alignItems: "baseline", flexWrap: "wrap" }}>
        <button type="button" disabled={busy !== ""} onClick={() => look()} style={{ ...textButton, fontSize: 13.5 }}>
          Look again
        </button>
        <button type="button" disabled={busy !== ""} onClick={onClose} style={{ ...textButton, fontSize: 13.5, color: "var(--muted)" }}>
          Never mind
        </button>
      </p>
    </div>
  );
}

/** What a tie or an untie just did, said on the card. The caller holds
    the words: the link that made them goes away with the change (a mark
    that was swapped offers no swap), and would take its message along. */
export function TieNote({ note }: { note: string }) {
  // Always on the page, empty until there is something to say: a status
  // line that arrives already filled is not read out.
  return (
    <p role="status" style={{ margin: note ? "4px 0 0" : 0, fontSize: 14, fontWeight: 600 }}>
      {note}
    </p>
  );
}

/** "Rung on the register? Tie it", under a paid-another-way mark: opens
    the pane above in its mark-swapping use. */
export function RegisterSwap({ orderId, onDone }: { orderId: string; onDone: (note: string) => void }) {
  const [open, setOpen] = useState(false);
  if (!open) {
    return (
      <p style={{ margin: "4px 0 0" }}>
        <button type="button" onClick={() => setOpen(true)} style={{ ...textButton, fontSize: 13, color: "var(--muted)", textAlign: "left" }}>
          Rung on the register? Tie it to that sale
        </button>
      </p>
    );
  }
  return (
    <RegisterTie
      orderId={orderId}
      as="mark"
      onClose={() => setOpen(false)}
      onTied={(t) => {
        setOpen(false);
        onDone(`Tied to the ${dollars(t.cents)} register sale. It is counted once now.`);
      }}
    />
  );
}

/** Tied to the wrong sale: one link per hand-tied payment on the order. */
export function RegisterUntie({ orderId, number, payments, onDone }: { orderId: string; number: string; payments: { squarePaymentId: string; totalCents: number; at?: number; auto?: boolean }[]; onDone: (note: string) => void }) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  async function untie(saleId: string, cents: number, auto?: boolean) {
    if (busy) return;
    if (!window.confirm(`Untie the ${dollars(cents)} register sale from ${number}? The order owes it again, and the sale goes back to the day's walk-in sales. Nothing in Square changes.${auto ? " After this, mark the order paid the way the money really came. It will not be tied to that sale again." : ""}`)) return;
    setBusy(saleId);
    setError("");
    try {
      const r = await fetch("/api/workroom/rings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: orderId, saleId, untie: true }) });
      const d = (await r.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!r.ok || !d?.ok) setError(d?.error || "That did not change.");
      else onDone(`Untied. The ${dollars(cents)} register sale is a walk-in sale again, and ${number} no longer counts it as paid.`);
    } catch {
      setError("The connection dropped. Reload and look at the card before trying again.");
    } finally {
      setBusy("");
    }
  }
  if (!payments.length && !error) return null;
  return (
    <>
      {payments.map((p) => (
        <p key={p.squarePaymentId} style={{ margin: "4px 0 0" }}>
          {/* Tied by the workroom itself (the same amount as a Paid
              another way mark, within the hour): said, so nobody wonders
              who tied it, with the same way back. */}
          {p.auto && <span style={{ fontSize: 13, color: "var(--muted)" }}>Tied by itself to the {dollars(p.totalCents)} register sale{p.at ? ` from ${saleWhen(p.at)}` : ""}, so it is counted once. </span>}
          <button type="button" disabled={busy !== ""} onClick={() => untie(p.squarePaymentId, p.totalCents, p.auto)} style={{ ...textButton, fontSize: 13, color: "var(--muted)" }}>
            {busy === p.squarePaymentId
              ? "Untying…"
              : p.auto
                ? "Different money? Undo"
                : `Tied to the wrong register sale${payments.length > 1 ? ` (${dollars(p.totalCents)}${p.at ? `, ${saleWhen(p.at)}` : ""})` : ""}? Undo`}
          </button>
        </p>
      ))}
      {error && (
        <p role="alert" style={{ margin: "4px 0 0", fontSize: 14, fontWeight: 600, color: "var(--rose-ink)" }}>
          {error}
        </p>
      )}
    </>
  );
}
