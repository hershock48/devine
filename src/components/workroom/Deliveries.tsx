"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { site } from "@/lib/site";
import { clock12 } from "@/lib/workroom/derive";
import { DROP_OFF, STOPS_PER_MAP, directionsHref, routeHrefs, type DropOffHow } from "@/lib/workroom/route-order";
import { field, MemoryWarning, PinGate, SIGNED_IN_EVENT } from "@/components/workroom/ui";

/**
 * THE DRIVER'S LIST (Katy, 2026-12-21: the first of the "next builds").
 *
 * One day's deliveries as stops, in driving order, built for a phone in
 * a van: where it goes, who to call, what the notes say, one button for
 * directions and one for delivered. The shop reads the same page on the
 * counter screen to see how the run is going, and prints it for a driver
 * who would rather hold paper.
 *
 * WHAT IT DOES NOT DO. It never moves a stop for its time: a stop with a
 * "needed by" is marked, and a person decides how early it has to go
 * (the Move up and Move down buttons, and the order they make is kept).
 * It does not take money and shows none. And an order nobody has marked
 * Made cannot be delivered from here: the Made tap on the Orders tab asks
 * who made it, and that record is hers to keep.
 *
 * Marking a stop is the board's own route (PATCH /api/workroom/orders),
 * so Delivered here sends the same delivered email, once, that Delivered
 * on the board does.
 */

type Stop = {
  id: string;
  number: string;
  status: "new" | "confirmed" | "made" | "out" | "done";
  date: string;
  late: boolean;
  recipient: string;
  recipientPhone: string;
  company: string;
  street: string;
  town: string;
  zip: string;
  neededBy: string;
  orderedBy: string;
  orderedByPhone: string;
  notes: string;
  sympathy: boolean;
  items: { name: string; qty: number }[];
  placed: boolean;
  unknown: boolean;
  emailTo: "order" | "account" | "none";
  deliveredAt: number | null;
  dropOff: { at: number; how: DropOffHow; note?: string } | null;
  attempts: { at: number; note: string }[];
  noteWent: boolean | null;
};
type Data = { day: string; today: string; manual: boolean; finderDown: boolean; waiting: number; stops: Stop[]; delivered: Stop[]; backend: string };
type DeliveredNote = { to: string; why?: string };

const telHref = (phone: string) => `tel:${phone.replace(/[^\d+]/g, "")}`;
const dayWords = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
const shortDay = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
const timeWords = (ms: number) => new Date(ms).toLocaleTimeString("en-US", { timeZone: site.timeZone, hour: "numeric", minute: "2-digit" }).toLowerCase();
/** The time, with the day in front when it was not the day on the list:
    yesterday's try on a stop carried over must not read as today's. */
const whenWords = (ms: number, listDay: string) => {
  const on = new Date(ms).toLocaleDateString("en-CA", { timeZone: site.timeZone });
  return on === listDay ? timeWords(ms) : `${shortDay(on)}, ${timeWords(ms)}`;
};
const shiftDay = (iso: string, by: number) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + by);
  return d.toISOString().slice(0, 10);
};
const ready = (s: Stop) => s.status === "made" || s.status === "out";
const TRIED = ["Nobody home", "Could not get in", "Wrong address"];

export default function Deliveries({ initialAuthed }: { initialAuthed: boolean }) {
  const [authed, setAuthed] = useState(initialAuthed);
  /** "" is today, by the shop's clock on the server. */
  const [day, setDay] = useState("");
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<{ text: string; warn: boolean } | null>(null);
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  /** The one pane open under a stop: how it was left, or what went wrong. */
  const [pane, setPane] = useState<{ id: string; kind: "done" | "tried" } | null>(null);
  const [note, setNote] = useState("");
  const [allBusy, setAllBusy] = useState(false);
  /** Which load is the newest; an older answer arriving late is dropped. */
  const seq = useRef(0);
  /** A tap in flight per stop: a second tap on the same button waits. */
  const inFlight = useRef(new Set<string>());
  /** The day on screen NOW, for the reload after a tap: the tap may have
      started on one day and finished after the driver stepped to another. */
  const dayRef = useRef("");
  /** The pane open NOW, so a tap that finishes late closes only its own. */
  const paneRef = useRef<{ id: string; kind: "done" | "tried" } | null>(null);
  useEffect(() => {
    paneRef.current = pane;
  }, [pane]);
  /** A hand-set order being saved: one save at a time, the newest order
      waiting behind it, and no reload painted over it meanwhile. */
  const orderSave = useRef<{ busy: boolean; next: string[] | null }>({ busy: false, next: null });
  /** When the paper was printed, written in the browser (never on the
      server, whose clock and wording can differ from the phone's). */
  const printedRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const stamp = () => {
      if (printedRef.current) printedRef.current.textContent = new Date().toLocaleString("en-US", { timeZone: site.timeZone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    };
    stamp();
    window.addEventListener("beforeprint", stamp);
    return () => window.removeEventListener("beforeprint", stamp);
  }, [authed]);

  // A link to one day ("?day=2026-12-24") opens on that day.
  useEffect(() => {
    const asked = new URLSearchParams(window.location.search).get("day") ?? "";
    if (/^\d{4}-\d{2}-\d{2}$/.test(asked)) {
      dayRef.current = asked;
      setDay(asked);
    }
  }, []);

  const pull = useCallback(async (forDay: string) => {
    const mine = ++seq.current;
    let r: Response;
    try {
      r = await fetch(`/api/workroom/deliveries${forDay ? `?day=${forDay}` : ""}`, { cache: "no-store" });
    } catch (err) {
      // Only the newest load may say it failed.
      if (mine === seq.current) throw err;
      return;
    }
    // A lapsed sign-in leaves the list where it is; the "sign in again"
    // box comes up over it.
    if (r.status === 401) return;
    const d = (await r.json().catch(() => null)) as (Data & { error?: string }) | null;
    // Dropped: an older answer, or one read while a hand-set order was
    // still being saved (it would paint the old order back).
    if (mine !== seq.current || orderSave.current.busy) return;
    if (!r.ok || !d) {
      setError(d?.error || "The list did not load.");
      return;
    }
    setData(d);
    setError("");
    // Addresses still being placed on the map: look again in a moment.
    if (d.waiting > 0) setTimeout(() => { if (mine === seq.current) pull(forDay).catch(() => {}); }, 2500);
  }, []);

  useEffect(() => {
    if (!authed) return;
    pull(day).catch(() => setError("The list did not load. Check the connection and try again."));
    const again = () => {
      if (document.visibilityState === "visible") pull(day).catch(() => {});
    };
    const t = setInterval(again, 60_000);
    document.addEventListener("visibilitychange", again);
    window.addEventListener("focus", again);
    window.addEventListener(SIGNED_IN_EVENT, again);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", again);
      window.removeEventListener("focus", again);
      window.removeEventListener(SIGNED_IN_EVENT, again);
    };
  }, [authed, day, pull]);

  function goTo(next: string) {
    setPane(null);
    setNotice(null);
    setData(null);
    dayRef.current = next;
    setDay(next);
    const url = new URL(window.location.href);
    if (next) url.searchParams.set("day", next);
    else url.searchParams.delete("day");
    window.history.replaceState(null, "", url);
  }

  /** One change to one stop, through the board's own route. */
  async function patch(s: Stop, body: Record<string, unknown>): Promise<{ ok: boolean; delivered?: DeliveredNote }> {
    if (inFlight.current.has(s.id)) return { ok: false };
    inFlight.current.add(s.id);
    setBusy((b) => ({ ...b, [s.id]: true }));
    try {
      // `from` is the status this screen last saw. The server refuses the
      // tap when the order has moved on (canceled at the shop, delivered
      // from another phone), so a list that is a minute behind cannot
      // bring a canceled order back or reopen a delivered one.
      const r = await fetch("/api/workroom/orders", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: s.id, ...("status" in body ? { from: s.status } : {}), ...body }) });
      const d = (await r.json().catch(() => null)) as { error?: string; delivered?: DeliveredNote } | null;
      if (!r.ok) {
        setNotice({ text: r.status === 401 ? "Signed out. Enter the PIN when the screen asks, then tap it again." : d?.error || `${s.number} did not change. Try it again.`, warn: true });
        return { ok: false };
      }
      return { ok: true, delivered: d?.delivered };
    } catch {
      setNotice({ text: `No connection, so ${s.number} did not change. Try it again when the phone has signal.`, warn: true });
      return { ok: false };
    } finally {
      inFlight.current.delete(s.id);
      setBusy((b) => ({ ...b, [s.id]: false }));
      pull(dayRef.current).catch(() => {});
    }
  }

  async function outTheDoor(s: Stop) {
    setNotice(null);
    await patch(s, { status: "out" });
  }

  async function delivered(s: Stop, how: DropOffHow) {
    const said = note.trim();
    const got = await patch(s, { status: "done", dropOff: { how, note: said } });
    if (!got.ok) return;
    if (paneRef.current?.id === s.id) {
      setPane(null);
      setNote("");
    }
    const mail = got.delivered
      ? got.delivered.to
        ? "The delivered email went to the customer."
        : got.delivered.why === "none"
          ? "There is no email on this order, so no delivered email went."
          : "The delivered email did not go. Let the shop know, so someone can tell the customer."
      : "";
    setNotice({ text: `${s.number} for ${s.recipient} is delivered. ${mail}`.trim(), warn: !!got.delivered && !got.delivered.to && got.delivered.why !== "none" });
  }

  async function tried(s: Stop, what: string) {
    const said = what.trim();
    if (!said) return;
    const got = await patch(s, { attempt: said });
    if (!got.ok) return;
    if (paneRef.current?.id === s.id) {
      setPane(null);
      setNote("");
    }
    setNotice({ text: `Noted on ${s.number}: ${said}. It stays on the list.`, warn: false });
  }

  async function putBack(s: Stop) {
    if (!window.confirm(`Put ${s.number} for ${s.recipient} back on the list as out for delivery?${s.noteWent ? " The delivered email already went and cannot be taken back. Marking it delivered again sends a second one." : ""}`)) return;
    const got = await patch(s, { status: "out" });
    if (got.ok) setNotice({ text: `${s.number} is back on the list.`, warn: false });
  }

  async function allOut(made: Stop[]) {
    if (allBusy) return;
    setAllBusy(true);
    setNotice(null);
    let moved = 0;
    for (const s of made) if ((await patch(s, { status: "out" })).ok) moved++;
    setAllBusy(false);
    if (moved === made.length) setNotice({ text: `${moved} ${moved === 1 ? "stop is" : "stops are"} marked out the door.`, warn: false });
    else setNotice({ text: `${moved} of ${made.length} stops are marked out the door. The rest did not change: check them on the list.`, warn: true });
  }

  /** Keep an order set by hand: every stop on the list gets its place.
      Taps come faster than saves (moving a stop five places is five
      taps), so one save runs at a time and only the newest order waits
      behind it; the list is not reloaded until the last one is in. */
  async function saveOrder(ids: string[]) {
    if (!data) return;
    const forDay = data.day;
    const by = new Map(data.stops.map((s) => [s.id, s]));
    setData({ ...data, manual: true, stops: ids.map((id) => by.get(id)).filter((s): s is Stop => !!s) });
    setNotice(null);
    const q = orderSave.current;
    if (q.busy) {
      q.next = ids;
      return;
    }
    q.busy = true;
    // Any load already on its way read the old order: drop it.
    seq.current++;
    try {
      for (let order: string[] | null = ids; order; order = q.next, q.next = null) {
        try {
          const r = await fetch("/api/workroom/deliveries", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ day: forDay, order }) });
          if (!r.ok) {
            const d = (await r.json().catch(() => null)) as { error?: string } | null;
            setNotice({ text: r.status === 401 ? "Signed out. Enter the PIN when the screen asks, then move it again." : d?.error || "The new order did not save. Try it again.", warn: true });
          }
        } catch {
          setNotice({ text: "No connection, so the new order did not save. Try it again when the phone has signal.", warn: true });
        }
      }
    } finally {
      q.busy = false;
      q.next = null;
      pull(dayRef.current).catch(() => {});
    }
  }
  function move(i: number, by: number) {
    if (!data) return;
    const ids = data.stops.map((s) => s.id);
    const j = i + by;
    if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    saveOrder(ids);
  }
  async function suggestedAgain() {
    if (!data || orderSave.current.busy) return;
    setNotice(null);
    orderSave.current.busy = true;
    seq.current++;
    try {
      const r = await fetch("/api/workroom/deliveries", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ day: data.day, clear: true }) });
      if (!r.ok) setNotice({ text: r.status === 401 ? "Signed out. Enter the PIN when the screen asks, then try it again." : "The order did not change. Try it again.", warn: true });
    } catch {
      setNotice({ text: "No connection, so the order did not change.", warn: true });
    } finally {
      orderSave.current.busy = false;
      pull(dayRef.current).catch(() => {});
    }
  }

  if (!authed) {
    return (
      <>
        <h1>Deliveries</h1>
        <PinGate onAuthed={() => setAuthed(true)} />
      </>
    );
  }

  const shown = data?.day ?? day;
  const isToday = !!data && data.day === data.today;
  const stops = data?.stops ?? [];
  const done = data?.delivered ?? [];
  const made = stops.filter((s) => s.status === "made");
  const timed = stops.filter((s) => s.neededBy);
  // The route starts at the shop until the van has left; after that the
  // map starts from wherever the phone is.
  const started = stops.some((s) => s.status === "out") || done.length > 0;
  const legs = routeHrefs(stops, !started);

  return (
    <div className="dl">
      <h1>Deliveries</h1>
      <MemoryWarning backend={data?.backend ?? null} />

      <p className="dl-printhead">
        {site.shortName} deliveries for {shown ? dayWords(shown) : "today"} · printed <span ref={printedRef} />
      </p>

      <div className="dl-day dl-noprint">
        <button type="button" className="dl-pill" onClick={() => shown && goTo(shiftDay(shown, -1))} disabled={!shown} aria-label="The day before">
          <span aria-hidden="true">‹</span>
        </button>
        <div className="dl-daywords">
          <strong>{shown ? dayWords(shown) : "Today"}</strong>
          <span className="muted">{!data ? "" : isToday ? "Today" : shown < data.today ? "A day gone by" : "Coming up"}</span>
        </div>
        <button type="button" className="dl-pill" onClick={() => shown && goTo(shiftDay(shown, 1))} disabled={!shown} aria-label="The day after">
          <span aria-hidden="true">›</span>
        </button>
        {data && !isToday && (
          <button type="button" className="dl-quiet" onClick={() => goTo("")}>
            Back to today
          </button>
        )}
        <label className="dl-pick">
          <span className="sr-only">Pick a day</span>
          <input type="date" value={shown} onChange={(e) => e.target.value && goTo(e.target.value)} style={{ ...field, width: "auto", minHeight: 44 }} />
        </label>
      </div>

      {error && (
        <p role="alert" className="dl-note dl-note--warn">
          {error}
        </p>
      )}
      <div aria-live="polite">
        {notice && (
          <p className={`dl-note dl-noprint${notice.warn ? " dl-note--warn" : ""}`}>
            {notice.text}{" "}
            <button type="button" className="dl-quiet" onClick={() => setNotice(null)}>
              OK
            </button>
          </p>
        )}
      </div>

      {!data && !error && <p className="muted">Loading the list.</p>}

      {data && (
        <>
          <p className="dl-count">
            <strong>
              {stops.length} {stops.length === 1 ? "stop" : "stops"} to go
            </strong>
            <span className="muted"> · {done.length} delivered</span>
          </p>

          {stops.length > 0 && (
            <div className="dl-top dl-noprint">
              {legs.map((leg) => (
                <a key={leg.from} className="dl-pill dl-pill--solid" href={leg.href} target="_blank" rel="noreferrer">
                  {legs.length === 1 ? "Open the route in Google Maps" : leg.from === leg.to ? `Stop ${leg.from} in Google Maps` : `Stops ${leg.from} to ${leg.to} in Google Maps`}
                </a>
              ))}
              {isToday && made.length > 1 && (
                <button type="button" className="dl-pill" disabled={allBusy} onClick={() => allOut(made)}>
                  {allBusy ? "Marking them" : `Mark all ${made.length} made stops out the door`}
                </button>
              )}
              <button type="button" className="dl-pill" onClick={() => window.print()}>
                Print the list
              </button>
            </div>
          )}

          {stops.length > 0 && (
            <div className="dl-notes dl-noprint">
              <p className="muted">
                {data.manual
                  ? "This is the order someone set by hand. "
                  : data.waiting > 0
                    ? `Still placing ${data.waiting} ${data.waiting === 1 ? "address" : "addresses"} on the map. The order settles in a moment. `
                  : data.finderDown
                    ? "The map lookup is not answering right now, so some stops are not in driving order yet. "
                    : "Suggested order: the shortest loop from the shop, measured in a straight line. Move a stop if the roads say otherwise. "}
                {data.manual && (
                  <button type="button" className="dl-quiet" onClick={suggestedAgain}>
                    Go back to the suggested order
                  </button>
                )}
              </p>
              {timed.length > 0 && (
                <p className="dl-flag">
                  {timed.length === 1 ? "1 stop has a time." : `${timed.length} stops have a time.`} The list does not move a stop for its time, so check {timed.length === 1 ? "it sits" : "they sit"} early enough.
                </p>
              )}
              {stops.length > 4 && <p className="muted">Without the Google Maps app, a phone may keep only the first three stops of the route.</p>}
            </div>
          )}

          {stops.length === 0 && (
            <p className="panel" style={{ padding: 18 }}>
              {done.length > 0 ? "Every delivery on this list is done." : isToday ? "No deliveries to make today." : "No deliveries on this day."}
            </p>
          )}

          <ol className="dl-list">
            {stops.map((s, i) => {
              const open = pane?.id === s.id ? pane.kind : null;
              const working = !!busy[s.id];
              return (
                <li key={s.id} className={`dl-stop panel${s.late || (s.neededBy && isToday) ? " dl-stop--flag" : ""}`}>
                  <div className="dl-head">
                    <span className="dl-num" aria-hidden="true">
                      {i + 1}
                    </span>
                    <div style={{ minWidth: 0, flex: "1 1 auto" }}>
                      <h2 className="dl-name">
                        <span className="sr-only">Stop {i + 1}: </span>
                        {s.recipient}
                        {s.company ? <span className="dl-company"> · {s.company}</span> : null}
                      </h2>
                      <p className="dl-tags">
                        <span className={`dl-tag${s.status === "out" ? " dl-tag--go" : ""}`}>{s.status === "out" ? "Out for delivery" : s.status === "made" ? "Made, ready to go" : "Not made yet"}</span>
                        {s.neededBy && <span className="dl-tag dl-tag--warn">By {clock12(s.neededBy)}</span>}
                        {s.late && <span className="dl-tag dl-tag--warn">Late, was for {shortDay(s.date)}</span>}
                        {s.sympathy && <span className="dl-tag">Sympathy</span>}
                      </p>
                    </div>
                  </div>

                  <p className="dl-where">
                    {s.street}
                    <br />
                    {s.town} {s.zip}
                  </p>
                  {s.recipientPhone && (
                    <p className="dl-line">
                      {s.recipient}: {s.recipientPhone}
                    </p>
                  )}
                  {s.items.length > 0 && (
                    <p className="dl-line">
                      {s.items.map((l) => `${l.qty} × ${l.name}`).join(", ")}
                    </p>
                  )}
                  {s.notes && <p className="dl-line dl-notesline">Notes: {s.notes}</p>}
                  <p className="dl-line muted">
                    Ordered by {s.orderedBy || "no name"}
                    {s.orderedByPhone ? `, ${s.orderedByPhone}` : ""} · {s.number}
                  </p>
                  {s.attempts.map((a, n) => (
                    <p key={`${a.at}-${n}`} className="dl-line dl-tried">
                      Tried {whenWords(a.at, data.day)}: {a.note}
                    </p>
                  ))}
                  {s.unknown && !data.manual && <p className="dl-line muted dl-noprint">Not found on the map, so it sits at the end until someone moves it. Directions still open.</p>}

                  <div className="dl-acts dl-noprint">
                    <a className="dl-pill dl-pill--solid" href={directionsHref(s)} target="_blank" rel="noreferrer">
                      Directions
                    </a>
                    {s.recipientPhone && (
                      <a className="dl-pill" href={telHref(s.recipientPhone)}>
                        Call {s.recipient.split(" ")[0]}
                      </a>
                    )}
                    {s.orderedByPhone && (
                      <a className="dl-pill" href={telHref(s.orderedByPhone)}>
                        Call who ordered
                      </a>
                    )}
                    {s.status === "made" && (
                      <button type="button" className="dl-pill" disabled={working} onClick={() => outTheDoor(s)}>
                        Out the door
                      </button>
                    )}
                    {ready(s) && (
                      <button
                        type="button"
                        className="dl-pill"
                        disabled={working}
                        aria-expanded={open === "done"}
                        onClick={() => {
                          setNote("");
                          setPane(open === "done" ? null : { id: s.id, kind: "done" });
                        }}
                      >
                        Delivered
                      </button>
                    )}
                    {ready(s) && (
                      <button
                        type="button"
                        className="dl-pill"
                        disabled={working}
                        aria-expanded={open === "tried"}
                        onClick={() => {
                          setNote("");
                          setPane(open === "tried" ? null : { id: s.id, kind: "tried" });
                        }}
                      >
                        Could not deliver
                      </button>
                    )}
                    <span className="dl-moves">
                      <button type="button" className="dl-pill" disabled={i === 0} onClick={() => move(i, -1)} aria-label={`Move stop ${i + 1}, ${s.recipient}, up`}>
                        <span aria-hidden="true">↑</span> Up
                      </button>
                      <button type="button" className="dl-pill" disabled={i === stops.length - 1} onClick={() => move(i, 1)} aria-label={`Move stop ${i + 1}, ${s.recipient}, down`}>
                        <span aria-hidden="true">↓</span> Down
                      </button>
                    </span>
                  </div>
                  {!ready(s) && (
                    <p className="dl-line muted dl-noprint">
                      Not made yet. Mark it Made on the <a href="/workroom">Orders tab</a> before it goes out.
                    </p>
                  )}

                  {open === "done" && (
                    <div className="dl-pane dl-noprint">
                      <p style={{ margin: 0, fontWeight: 600 }}>How was it left?</p>
                      <p className="muted" style={{ margin: "4px 0 10px" }}>
                        {s.emailTo === "order"
                          ? "Tapping one marks it delivered and emails the customer that it arrived."
                          : s.emailTo === "account"
                            ? "Tapping one marks it delivered. The delivered email goes to the address on file for the account, if there is one."
                            : "Tapping one marks it delivered. There is no email on this order, so no delivered email goes."}
                      </p>
                      <label style={{ display: "block", marginBottom: 10 }}>
                        <span className="muted" style={{ display: "block", fontSize: 13.5, marginBottom: 4 }}>
                          Anything to add (optional)
                        </span>
                        <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="With the neighbor at 412" style={{ ...field, minHeight: 44 }} />
                      </label>
                      <div className="dl-acts">
                        {(Object.keys(DROP_OFF) as DropOffHow[]).map((how) => (
                          <button key={how} type="button" className="dl-pill dl-pill--solid" disabled={working} onClick={() => delivered(s, how)}>
                            {DROP_OFF[how]}
                          </button>
                        ))}
                        <button type="button" className="dl-pill" onClick={() => setPane(null)}>
                          Not yet
                        </button>
                      </div>
                    </div>
                  )}

                  {open === "tried" && (
                    <form
                      className="dl-pane dl-noprint"
                      onSubmit={(e) => {
                        e.preventDefault();
                        tried(s, note);
                      }}
                    >
                      <p style={{ margin: 0, fontWeight: 600 }}>What happened?</p>
                      <p className="muted" style={{ margin: "4px 0 10px" }}>
                        It is noted on the order with the time, and the stop stays on the list. Nobody is emailed.
                      </p>
                      <div className="dl-acts" style={{ marginBottom: 10 }}>
                        {TRIED.map((t) => (
                          <button key={t} type="button" className="dl-pill" disabled={working} onClick={() => tried(s, t)}>
                            {t}
                          </button>
                        ))}
                      </div>
                      <label style={{ display: "block", marginBottom: 10 }}>
                        <span className="muted" style={{ display: "block", fontSize: 13.5, marginBottom: 4 }}>
                          Or say it in a few words
                        </span>
                        <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} style={{ ...field, minHeight: 44 }} />
                      </label>
                      <div className="dl-acts">
                        <button type="submit" className="dl-pill dl-pill--solid" disabled={working || !note.trim()}>
                          Save the note
                        </button>
                        <button type="button" className="dl-pill" onClick={() => setPane(null)}>
                          Never mind
                        </button>
                      </div>
                    </form>
                  )}
                </li>
              );
            })}
          </ol>

          {done.length > 0 && (
            <section className="dl-done">
              <h2 className="dl-h2">Delivered</h2>
              <ul className="dl-list">
                {done.map((s) => (
                  <li key={s.id} className="dl-stop dl-stop--done panel">
                    <p className="dl-line" style={{ margin: 0 }}>
                      <strong>{s.recipient}</strong>
                      {s.company ? ` · ${s.company}` : ""}
                      <span className="muted">
                        {" "}
                        · {s.street}, {s.town}
                      </span>
                    </p>
                    <p className="dl-line muted">
                      {s.deliveredAt ? `Delivered ${whenWords(s.deliveredAt, data.day)}` : "Delivered"}
                      {s.dropOff ? `. ${DROP_OFF[s.dropOff.how]}${s.dropOff.note ? `: ${s.dropOff.note}` : ""}` : ""}
                      {s.noteWent === true ? ". Delivered email sent" : s.noteWent === false ? ". No delivered email went" : ""} · {s.number}
                    </p>
                    <button type="button" className="dl-quiet dl-noprint" disabled={!!busy[s.id]} onClick={() => putBack(s)}>
                      Marked by mistake? Put it back on the list
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}

      <style>{`
        .dl { -webkit-tap-highlight-color: transparent; }
        .dl a, .dl button { -webkit-tap-highlight-color: transparent; }
        .dl-printhead { display: none; }
        .dl-day { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 12px; margin: 8px 0 16px; }
        .dl-daywords { display: flex; flex-direction: column; min-width: 0; flex: 0 1 auto; line-height: 1.25; }
        .dl-daywords strong { font-size: 19px; }
        .dl-daywords .muted { font-size: 13.5px; min-height: 17px; }
        .dl-pick { margin-left: auto; }
        .dl-count { font-size: 17px; margin: 0 0 12px; }
        .dl-top, .dl-acts { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
        .dl-top { margin-bottom: 14px; }
        .dl-notes p { margin: 0 0 8px; font-size: 14.5px; max-width: 70ch; }
        .dl-flag { color: var(--rose-ink); font-weight: 600; }
        .dl-note { margin: 0 0 14px; padding: 12px 14px; border-left: 3px solid var(--green); background: var(--paper-2); font-size: 15.5px; overflow-wrap: anywhere; }
        .dl-note--warn { border-left-color: var(--rose-ink); color: var(--rose-ink); font-weight: 600; }
        .dl-pill {
          display: inline-flex; align-items: center; justify-content: center; gap: 6px;
          min-height: 44px; padding: 9px 18px; border-radius: 999px;
          border: 1px solid var(--ink); background: var(--paper); color: var(--ink);
          font: inherit; font-size: 15px; font-weight: 600; line-height: 1.2; text-align: center; text-decoration: none; cursor: pointer;
        }
        .dl-pill:hover { color: var(--rose-ink); border-color: var(--rose-ink); }
        .dl-pill:active { background: var(--paper-3); transform: translateY(1px); }
        .dl-pill--solid { background: var(--ink); color: var(--paper); }
        .dl-pill--solid:hover { background: var(--rose-ink); border-color: var(--rose-ink); color: var(--paper); }
        .dl-pill--solid:active { background: var(--rose-ink); border-color: var(--rose-ink); }
        .dl-pill:disabled { opacity: .45; cursor: not-allowed; transform: none; }
        .dl-quiet {
          display: inline-flex; align-items: center; justify-content: center; min-height: 44px; min-width: 44px; padding: 0 2px;
          background: none; border: 0; color: var(--ink); font: inherit; font-size: 14.5px; font-weight: 600;
          text-decoration: underline; text-underline-offset: 3px; cursor: pointer;
        }
        .dl-quiet:hover { color: var(--rose-ink); }
        .dl-quiet:active { color: var(--rose-ink); }
        .dl-quiet:disabled { opacity: .45; cursor: not-allowed; }
        .dl-list { list-style: none; margin: 16px 0 0; padding: 0; display: grid; gap: 12px; }
        .dl-stop { padding: 16px; border-left: 3px solid transparent; }
        .dl-stop--flag { border-left-color: var(--rose-ink); }
        .dl-stop--done { padding: 12px 16px; }
        .dl-head { display: flex; gap: 12px; align-items: flex-start; }
        .dl-num {
          flex: 0 0 auto; width: 34px; height: 34px; border-radius: 50%;
          display: inline-flex; align-items: center; justify-content: center;
          background: var(--ink); color: var(--paper); font-weight: 700; font-size: 15px;
        }
        .wr-main .dl-name, .dl-name { font-family: inherit; font-size: 19px; font-weight: 700; line-height: 1.25; margin: 0; letter-spacing: 0; overflow-wrap: anywhere; }
        .dl-company { font-weight: 400; }
        .dl-tags { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0 0; }
        .dl-tag {
          display: inline-block; padding: 1px 7px; border: 1px solid var(--muted); border-radius: 2px; color: var(--muted);
          font-size: 11.5px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase;
        }
        .dl-tag--go { color: var(--green); border-color: var(--green); }
        .dl-tag--warn { color: var(--rose-ink); border-color: var(--rose-ink); }
        .dl-where { font-size: 19px; line-height: 1.3; margin: 12px 0 8px; overflow-wrap: anywhere; }
        .dl-line { margin: 4px 0 0; font-size: 15.5px; overflow-wrap: anywhere; }
        .dl-notesline { font-weight: 600; }
        .dl-tried { color: var(--rose-ink); font-weight: 600; }
        .dl-acts { margin-top: 14px; }
        .dl-moves { display: inline-flex; gap: 10px; margin-left: auto; }
        .dl-pane { margin-top: 14px; padding: 14px; background: var(--paper); border: 1px solid var(--line); border-radius: 2px; }
        .dl-pane .dl-acts { margin-top: 0; }
        .wr-main .dl-h2, .dl-h2 { font-family: inherit; font-size: 13px; font-weight: 700; letter-spacing: .12em; text-transform: uppercase; color: var(--muted); margin: 28px 0 0; }
        @media (max-width: 520px) {
          .dl-pick { margin-left: 0; }
          .dl-moves { margin-left: 0; }
          .dl-top .dl-pill { flex: 1 1 100%; }
        }
        @media print {
          .dl-noprint { display: none !important; }
          .dl-printhead { display: block; font-size: 13px; margin: 0 0 8px; }
          .dl h1 { font-size: 22px !important; margin: 0 0 4px; }
          .dl-count { font-size: 13px; margin: 0 0 6px; }
          .dl-list { gap: 0; margin-top: 6px; }
          .dl-stop { background: none !important; border: 0; border-bottom: 1px solid #999; border-radius: 0; padding: 8px 0 !important; break-inside: avoid; }
          .dl-num { background: none; color: #000; border: 1px solid #000; width: 26px; height: 26px; font-size: 13px; }
          .dl-name, .dl-where { font-size: 15px !important; }
          .dl-where { margin: 4px 0; }
          .dl-line { font-size: 12.5px; margin-top: 2px; }
          .dl-tag { border-color: #000; color: #000; }
          .dl-done { break-before: auto; }
        }
      `}</style>
    </div>
  );
}
