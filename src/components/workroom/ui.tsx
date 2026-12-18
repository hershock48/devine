"use client";

/**
 * The workroom's shared small parts. The workroom reuses the site's tokens
 * (same globals.css) but none of the marketing chrome: it is a working screen
 * on the counter's shared computer, so everything is large, plain and one tap
 * (the pjs kitchen screen's rule).
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { isoDate, normalizeVariety } from "@/lib/workroom/derive";
// The taker's-initials rule lives in lib/workroom/initials.ts (the route
// reads it too); the input that applies it lives below.
import { cleanInitials, INITIALS_ERROR, isInitials } from "@/lib/workroom/initials";
export { INITIALS_ERROR, isInitials } from "@/lib/workroom/initials";

/** Said once by any PIN screen that signs in, with { owner }: every PIN
    screen on the page hears it (PinGate), and so does the catalog. */
export const SIGNED_IN_EVENT = "devine:signed-in";

export const field: React.CSSProperties = {
  width: "100%",
  padding: "10px 12px",
  font: "inherit",
  fontSize: 15.5,
  border: "1px solid var(--line)",
  borderRadius: 3,
  background: "var(--paper)",
  color: "var(--ink)",
};

export const labelText: React.CSSProperties = {
  display: "block",
  fontSize: 14,
  fontWeight: 600,
  marginBottom: 4,
};

export const money = (n: number) => `$${n.toFixed(2)}`;


export function InitialsInput({
  value,
  onChange,
  label = "Your initials",
  placeholder = "KH",
  describedBy,
}: {
  value: string;
  onChange: (v: string) => void;
  label?: string;
  placeholder?: string;
  describedBy?: string;
}) {
  return (
    <input
      aria-label={label}
      aria-describedby={describedBy}
      value={value}
      onChange={(e) => onChange(cleanInitials(e.target.value))}
      maxLength={3}
      placeholder={placeholder}
      autoCapitalize="characters"
      autoComplete="off"
      style={{ ...field, width: 96, textTransform: "uppercase", letterSpacing: "0.08em" }}
    />
  );
}

/**
 * The customer-identity key: last ten digits of whatever was typed. The
 * board's "returning customer" badge and the dashboard's Returning tile both
 * match on this, and they must keep agreeing or the two screens count
 * different customers. One copy, here, for that reason.
 */
export const phoneKey = (s: string) => {
  const d = s.replace(/\D/g, "");
  return d.length >= 7 ? d.slice(-10) : "";
};

/**
 * A radio a thumb can hit. The browser default is 13x13px, which is fine for
 * a mouse and hopeless at a counter; 20px plus the wrapping label's text
 * clears the 24px target-size guidance with the shop's accent on it.
 */
export const radio: React.CSSProperties = {
  width: 20,
  height: 20,
  accentColor: "var(--green)",
};

/** Text-styled buttons and links still need 24px of vertical target. */
export const textButton: React.CSSProperties = {
  background: "none",
  border: 0,
  font: "inherit",
  fontSize: 14,
  color: "var(--ink)",
  cursor: "pointer",
  textDecoration: "underline",
  padding: "6px 0",
};

/** "September 8, 2026" from "2026-09-08", for the printed documents a
    client holds; an ISO date next to a written one reads as a glitch.
    Noon, not midnight, so no timezone can pull it to the day before. */
/** "2:00 pm" from "14:00". Their site writes times this way. */
export function prettyTime(hhmm: string): string {
  if (!/^\d{2}:\d{2}$/.test(hhmm)) return "";
  const [h, m] = hhmm.split(":").map(Number);
  const suffix = h < 12 ? "am" : "pm";
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}:${String(m).padStart(2, "0")} ${suffix}`;
}

export function longDate(iso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  return new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
}

export function todayISO(): string {
  // The shop device's own calendar, deliberately: "today" on the board means
  // today in Marshall, where the device is.
  return isoDate(new Date());
}

/**
 * Shown only once the server has SAID which backend it is on. Every screen
 * starts its backend state at null; an early draft started it at "memory",
 * so a connected production dashboard flashed "No database is connected"
 * for the half second before its first fetch answered (Kevin saw it,
 * 2026-09-01). Unknown renders nothing, not a warning.
 */
export function MemoryWarning({ backend }: { backend: string | null }) {
  if (backend !== "memory") return null;
  return (
    <p
      role="alert"
      style={{
        background: "var(--paper-2)",
        borderLeft: "2px solid var(--rose-ink)",
        padding: "10px 14px",
        fontSize: 14.5,
        margin: "0 0 18px",
      }}
    >
      <strong style={{ color: "var(--rose-ink)" }}>No database is connected,</strong> so entries only
      live in this server&rsquo;s memory and can vanish or go missing between visits. Fine for a
      demonstration; not fine for a real day. Vercel &gt; Storage &gt; Create Database fixes it.
    </p>
  );
}


/* Small edit distance for did-you-mean, with an early out on hopeless
   length gaps. The library is ~115 short names; this is cheap. */
function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 3) return 9;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** The closest library names to a typed one: distance-ranked, prefix and
    contains matches included, at most two offered. */
function suggestNames(name: string, library: string[]): string[] {
  const cap = name.length < 5 ? 1 : 2;
  return library
    .map((n) => {
      const d = editDistance(name, n);
      const related = n.startsWith(name) || name.startsWith(n) || (name.length >= 4 && n.includes(name));
      return { n, score: d <= cap ? d : related ? 3 : 9 };
    })
    .filter((x) => x.score < 9)
    .sort((a, b) => a.score - b.score || a.n.length - b.n.length)
    .slice(0, 2)
    .map((x) => x.n);
}

/**
 * The gate under every variety field. When the typed name is not in the
 * stem library it offers the CLOSEST existing names first (most strangers
 * are misspellings of a resident, and Kevin's worry was exactly that one
 * reflexive click would enshrine the typo), and behind them a small
 * deliberate add: the name shown again for a second look, its kind, and
 * the optional facts worth capturing while someone is standing there. A
 * finished add says so in words instead of just disappearing.
 *
 * Render it unconditionally under the field; it decides for itself whether
 * there is anything to say.
 */
export function VarietyGate({
  value,
  library,
  onReplace,
  onAdded,
}: {
  /** The field's raw typed value. */
  value: string;
  /** The library's names (plus any added this session by the caller). */
  library: string[];
  /** Put this name into the field (a suggestion tap, or the added name). */
  onReplace: (name: string) => void;
  /** The add succeeded; the caller refreshes or extends its library list. */
  onAdded: (name: string) => void;
}) {
  const name = normalizeVariety(value);
  const listed = useMemo(() => new Set(library), [library]);
  const [openForm, setOpenForm] = useState(false);
  const [draft, setDraft] = useState({ name: "", kind: "flower", sellStem: "", stemsPerBunch: "" });
  const [error, setError] = useState("");
  const [added, setAdded] = useState("");

  // A different name in the field closes the form; the confirmation stays
  // only while the field still holds the name it confirmed.
  useEffect(() => {
    setOpenForm(false);
    setError("");
  }, [name]);

  if (!name) return null;

  if (listed.has(name)) {
    if (added === name) {
      return (
        <p style={{ margin: "4px 0 0", fontSize: 13.5 }}>
          <strong style={{ color: "var(--green)" }}>Added.</strong>{" "}
          <span className="muted">
            &ldquo;{name}&rdquo; is in the stem library now; anything left blank can be filled there later.
          </span>
        </p>
      );
    }
    return null;
  }

  async function save() {
    setError("");
    const finalName = normalizeVariety(draft.name);
    if (!finalName) {
      setError("A name is required.");
      return;
    }
    const r = await fetch("/api/workroom/varieties", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: finalName, kind: draft.kind, sellStem: draft.sellStem, sellBunch: "", stemsPerBunch: draft.stemsPerBunch }),
    });
    const d = (await r.json().catch(() => null)) as { variety?: { name?: string }; error?: string } | null;
    if (!r.ok) {
      setError(d?.error || "That did not save.");
      return;
    }
    const savedName = d?.variety?.name ?? finalName;
    setAdded(savedName);
    setOpenForm(false);
    onAdded(savedName);
    onReplace(savedName);
  }

  if (!openForm) {
    const suggestions = suggestNames(name, library);
    return (
      <p style={{ margin: "4px 0 0", fontSize: 13.5 }}>
        <span style={{ color: "var(--rose-ink)", fontWeight: 600 }}>Not in the stem library.</span>{" "}
        {suggestions.map((s) => (
          <span key={s}>
            <button type="button" onClick={() => onReplace(s)} style={{ ...textButton, fontSize: 13.5, fontWeight: 700 }}>
              Did you mean &ldquo;{s}&rdquo;?
            </button>{" "}
          </span>
        ))}
        <button
          type="button"
          onClick={() => {
            setDraft({ name, kind: "flower", sellStem: "", stemsPerBunch: "" });
            setOpenForm(true);
          }}
          style={{ ...textButton, fontSize: 13.5 }}
        >
          Add &ldquo;{name}&rdquo; as a new variety&hellip;
        </button>
      </p>
    );
  }

  const tiny: React.CSSProperties = { ...field, padding: "7px 9px", fontSize: 14 };
  return (
    <div style={{ margin: "6px 0 0", border: "1px solid var(--line)", borderRadius: 3, padding: "10px 12px", display: "grid", gap: 8 }}>
      <p style={{ margin: 0, fontSize: 13.5, fontWeight: 600 }}>
        A new library entry. Check the spelling once; every ledger matches on it forever.
      </p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "end" }}>
        <label style={{ flex: "1 1 140px" }}>
          <span style={{ ...labelText, fontSize: 12.5 }}>Name</span>
          <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} style={tiny} />
        </label>
        <label>
          <span style={{ ...labelText, fontSize: 12.5 }}>Kind</span>
          <select value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value })} style={tiny}>
            <option value="flower">flower</option>
            <option value="green">green</option>
          </select>
        </label>
        <label>
          <span style={{ ...labelText, fontSize: 12.5 }}>Sell/stem</span>
          <input inputMode="decimal" value={draft.sellStem} onChange={(e) => setDraft({ ...draft, sellStem: e.target.value })} placeholder="$, if known" style={{ ...tiny, width: 92 }} />
        </label>
        <label>
          <span style={{ ...labelText, fontSize: 12.5 }}>Stems/bunch</span>
          <input inputMode="numeric" value={draft.stemsPerBunch} onChange={(e) => setDraft({ ...draft, stemsPerBunch: e.target.value })} placeholder="if known" style={{ ...tiny, width: 86 }} />
        </label>
      </div>
      <p style={{ margin: 0, display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
        <button className="btn btn--solid" type="button" onClick={save}>
          Add to the library
        </button>
        <button type="button" onClick={() => setOpenForm(false)} style={textButton}>
          Cancel
        </button>
        <span aria-live="polite" style={{ fontSize: 13.5, color: "var(--rose-ink)", fontWeight: 600 }}>{error}</span>
      </p>
    </div>
  );
}

/** The PIN gate. One field, big enough to tap with a thumb. The callback
    receives what the login said, so a screen that cares about the owner
    tier can read `info.owner`; every other caller ignores the argument. */
export function PinGate({
  onAuthed,
  autoFocus = false,
  ownerGate = false,
}: {
  onAuthed: (info?: { owner?: boolean }) => void;
  autoFocus?: boolean;
  /** A gate in front of an owner-only screen: a staff sign-in made
      somewhere else on the page (the "sign in again" box) is not for it,
      so it neither opens nor scolds "that is the staff PIN". */
  ownerGate?: boolean;
}) {
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  /* ONE SIGN-IN OPENS EVERY GATE ON THE PAGE (2026-12-18). The "sign in
     again" box (SignInAgain) and a page's own PIN screen can both be up
     after a lapse; a PIN typed in either signs in, and each gate on the
     page runs its own onAuthed, so nobody types it twice. */
  const onAuthedRef = useRef(onAuthed);
  useEffect(() => {
    onAuthedRef.current = onAuthed;
  }, [onAuthed]);
  /** True while this gate's own sign-in is being announced. */
  const mine = useRef(false);
  useEffect(() => {
    const heard = (e: Event) => {
      const detail = (e as CustomEvent<{ owner?: boolean }>).detail ?? {};
      const fromHere = mine.current;
      mine.current = false;
      if (ownerGate && !fromHere && !detail.owner) return;
      setPin("");
      setError("");
      onAuthedRef.current(detail);
    };
    window.addEventListener(SIGNED_IN_EVENT, heard);
    return () => window.removeEventListener(SIGNED_IN_EVENT, heard);
  }, [ownerGate]);

  async function login(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    const r = await fetch("/api/workroom/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin }),
    });
    if (!r.ok) {
      // The three failures are different problems for different people: a
      // typo, a lockout, and an operator who has not set WORKROOM_PIN. One
      // "Wrong PIN." for all three sends the shop hunting for a PIN that does
      // not exist.
      const body = (await r.json().catch(() => null)) as { error?: string } | null;
      setError(body?.error || "Wrong PIN.");
      return;
    }
    const d = (await r.json().catch(() => null)) as { owner?: boolean } | null;
    // Every gate on the page hears this, this one included (the listener
    // above runs onAuthed); a locked page was served no catalog, so the
    // catalog provider fetches it now too (CatalogContext).
    mine.current = true;
    window.dispatchEvent(new CustomEvent(SIGNED_IN_EVENT, { detail: { owner: !!d?.owner } }));
  }

  return (
    <form onSubmit={login} style={{ maxWidth: 320, marginTop: 32 }}>
      <label>
        <span style={labelText}>Workroom PIN</span>
        <input
          type="password"
          inputMode="numeric"
          autoComplete="off"
          autoFocus={autoFocus}
          value={pin}
          onChange={(e) => setPin(e.target.value)}
          style={{ ...field, fontSize: 22, letterSpacing: "0.3em", textAlign: "center" }}
        />
      </label>
      <p style={{ marginTop: 14 }}>
        <button className="btn btn--solid" type="submit">
          Open the workroom
        </button>
      </p>
      <p aria-live="polite" style={{ color: "var(--rose-ink)", fontWeight: 600, minHeight: "1.4em" }}>
        {error}
      </p>
    </form>
  );
}

/**
 * WRITTEN UP TWICE (Katy, 2026-11-02: a duplicate of a Kempf's order was
 * put on the account, and the question was how to delete it). One link,
 * one confirm with initials, and the order is off every screen; the
 * owner's dashboard keeps the record and can put it back. Shared by the
 * Accounts tab and the board card, so the two say the same thing.
 */
export function RemoveDuplicate({ number, onRemove }: { number: string; onRemove: (by: string) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [by, setBy] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} style={{ ...textButton, fontSize: 13.5, color: "var(--muted)" }}>
        Written up twice? Remove it
      </button>
    );
  }
  return (
    <span style={{ display: "inline-flex", gap: 12, alignItems: "center", flexWrap: "wrap", fontSize: 14 }}>
      <strong style={{ color: "var(--rose-ink)" }}>Remove {number} as a duplicate?</strong>
      <InitialsInput value={by} onChange={(v) => { setBy(v); setErr(""); }} />
      <button
        type="button"
        className="btn"
        disabled={busy}
        style={{ color: "var(--rose-ink)" }}
        onClick={async () => {
          if (!isInitials(by)) {
            setErr(INITIALS_ERROR);
            return;
          }
          setBusy(true);
          setErr("");
          try {
            await onRemove(cleanInitials(by));
          } catch (e) {
            setErr(e instanceof Error ? e.message : "That did not remove.");
            setBusy(false);
          }
        }}
      >
        {busy ? "Removing…" : "Yes, remove it"}
      </button>
      <button type="button" onClick={() => { setOpen(false); setBy(""); setErr(""); }} style={{ ...textButton, fontSize: 13.5 }}>
        Keep it
      </button>
      {err && <span role="alert" style={{ color: "var(--rose-ink)", fontWeight: 600 }}>{err}</span>}
    </span>
  );
}

/**
 * SIGN IN AGAIN, WITHOUT LOSING THE SCREEN (Katy, 2026-12-18: a payment on
 * an Accounts tab left open past the 18-hour sign-in answered "Locked.").
 * Mounted once, in the workroom's header. It watches every workroom request
 * the page makes; the first one answered 401 after the page was signed in
 * puts this box over the page. The page underneath is not touched: a
 * quick sale already on the board, a half-written order, an open pay pane
 * all stay as they were, and after the PIN the person tries the step
 * again. Before any sign-in the page's own PIN screen is the way in, so
 * the box stays down (`armed`).
 */
export function SignInAgain({ initialAuthed, initialOwner }: { initialAuthed: boolean; initialOwner: boolean }) {
  const [armed, setArmed] = useState(initialAuthed);
  const [open, setOpen] = useState(false);
  const armedRef = useRef(initialAuthed);
  const openRef = useRef(false);
  /** Whether the page was signed in with the owner's PIN. */
  const ownerRef = useRef(initialOwner);
  useEffect(() => {
    openRef.current = open;
  }, [open]);
  useEffect(() => {
    const signedIn = (e: Event) => {
      const owner = !!(e as CustomEvent<{ owner?: boolean }>).detail?.owner;
      // The owner's sign-in lapsed and the staff PIN was typed in the box,
      // on a screen that is the owner's: the page underneath still shows
      // the owner's figures. Load it again, so it puts up its own owner
      // PIN screen instead of showing them to a staff sign-in.
      const ownerScreen = /^\/workroom\/(dashboard|products|reports)(\/|$)/.test(window.location.pathname);
      if (openRef.current && ownerRef.current && !owner && ownerScreen) {
        window.location.reload();
        return;
      }
      ownerRef.current = owner;
      armedRef.current = true;
      setArmed(true);
      setOpen(false);
    };
    window.addEventListener(SIGNED_IN_EVENT, signedIn);
    // Every workroom request, whichever screen sent it: the check form,
    // a statement, a quote's autosave, the pay pane. Not the login itself.
    const original = window.fetch;
    const watched = (input: RequestInfo | URL): boolean => {
      try {
        const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const u = new URL(href, window.location.href);
        return u.origin === window.location.origin && (u.pathname.startsWith("/api/workroom/") || u.pathname.startsWith("/api/square/")) && u.pathname !== "/api/workroom/login";
      } catch {
        return false;
      }
    };
    const wrapped = async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = await original(input, init);
      if (r.status === 401 && armedRef.current && watched(input)) setOpen(true);
      return r;
    };
    window.fetch = wrapped;
    return () => {
      // Only if nothing has wrapped fetch since: never undo someone else's.
      if (window.fetch === wrapped) window.fetch = original;
      window.removeEventListener(SIGNED_IN_EVENT, signedIn);
    };
  }, []);
  /** Tab stays inside the box: behind it, every button would fail again. */
  const keepFocus = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Tab") return;
    const all = [...e.currentTarget.querySelectorAll<HTMLElement>("input, button")].filter((el) => !el.hasAttribute("disabled"));
    if (all.length === 0) return;
    const first = all[0];
    const last = all[all.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
  if (!armed || !open) return null;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="sign-in-again"
      onKeyDown={keepFocus}
      style={{ position: "fixed", inset: 0, zIndex: 100, background: "rgba(20, 16, 12, 0.55)", display: "grid", placeItems: "center", padding: 16 }}
    >
      <div className="panel" style={{ background: "var(--paper)", maxWidth: 440, width: "100%", padding: 22, boxShadow: "0 12px 40px rgba(0,0,0,0.25)" }}>
        <h2 id="sign-in-again" style={{ margin: 0, fontSize: 22 }}>Sign in again</h2>
        <p style={{ margin: "10px 0 0", fontSize: 15.5 }}>
          The workroom sign-in lasts 18 hours, so the last thing you tried did not go through. Enter the PIN; the screen behind this stays as it was, so you can try it once more.
        </p>
        <PinGate autoFocus onAuthed={() => setOpen(false)} />
      </div>
    </div>
  );
}
