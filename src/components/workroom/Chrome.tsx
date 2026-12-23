"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { site } from "@/lib/site";
import { SignInAgain } from "@/components/workroom/ui";

/**
 * THE WORKROOM'S HEADER. One place, every page.
 *
 * Each screen used to carry its own two-link nav written by hand, which meant
 * three different navs, none of them saying where you were, and no way back
 * out to the customer site. This is the whole back-of-house in one strip:
 * where you are, where else you can go, and the door out.
 *
 * Deliberately NOT the shop's header. The customer chrome is a shopfront —
 * logo, cart, delivery line. This is a tool bar on a counter screen: small,
 * dense, unglamorous, and it never scrolls away, because the board is long
 * and the tabs should not be a scroll-to-top errand.
 */

const TABS = [
  { href: "/workroom", label: "Orders" },
  // The driver's list (Katy, 2026-12-21): the day's deliveries as stops,
  // in driving order. Second, because it is the board's other half.
  { href: "/workroom/deliveries", label: "Deliveries" },
  { href: "/workroom/dashboard", label: "Dashboard" },
  // The end-of-day and end-of-month sheets (Katy, 2026-10-22).
  { href: "/workroom/reports", label: "Reports" },
  // Stems and Inventory merged 2026-09-01 (one job, one tab); the header
  // was filling up and the two screens shared every ledger. Renamed
  // Inventory the same day: the page holds the stem library, the cooler,
  // buys, tosses and recipes, and "Stems" named only one of them.
  { href: "/workroom/inventory", label: "Inventory" },
  // The shop's own catalog, edited by the owner (Kevin, 2026-11-05): prices,
  // copy, shelves, photographs. Owner's PIN, like the dashboard.
  { href: "/workroom/products", label: "Products" },
  // Plants folded into Weekly order 2026-09-01: same weekly buying motion
  // (walk, count, read the list to the supplier), one tab.
  { href: "/workroom/weekly-order", label: "Weekly order" },
  { href: "/workroom/quotes", label: "Quotes" },
  // House accounts (Katy, 2026-10-14): who owes what, settled from here.
  { href: "/workroom/accounts", label: "Accounts" },
];

export default function WorkroomChrome({ initialAuthed, initialOwner }: { initialAuthed: boolean; initialOwner: boolean }) {
  const path = usePathname() || "/workroom";

  /* The Quotes tab's count of web-seeded quotes nobody has opened, so a
     wedding inquiry is noticed from any workroom screen instead of only by
     whoever happens to click Quotes (Kevin's question). The endpoint
     answers zeros when locked, so this can poll from the gate page without
     spraying 401s into the console. */
  const [quoteBadge, setQuoteBadge] = useState(0);
  useEffect(() => {
    let live = true;
    const check = () =>
      fetch("/api/workroom/badges", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : { quotes: 0 }))
        .then((d) => {
          if (live) setQuoteBadge(d?.quotes ?? 0);
        })
        .catch(() => {});
    check();
    const t = setInterval(check, 60_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [path]);

  /* /workroom matches only itself; the others own their whole subtree, so a
     single quote at /workroom/quotes/<id> still lights the Quotes tab. The
     boundary slash matters: a bare startsWith once lit the /workroom/week
     tab on the Weekly order page (/workroom/weekly-order). */
  const isActive = (href: string) =>
    href === "/workroom" ? path === href : path === href || path.startsWith(href + "/");

  async function lock() {
    await fetch("/api/workroom/logout", { method: "POST" });
    window.location.href = "/workroom";
  }

  return (
    <header className="wr-chrome">
      <SignInAgain initialAuthed={initialAuthed} initialOwner={initialOwner} />
      <div className="wr-chrome-in">
        {/* The brand is the way home: everyone expects the top-left mark to
            go somewhere, and here somewhere is the board (Kevin's ask,
            reaffirmed 2026-09-01 after a few hours of the dashboard holding
            the front door). */}
        <a className="wr-brand" href="/workroom" style={{ textDecoration: "none", color: "inherit" }}>
          <span className="wr-shop">{site.shortName}</span>
          <span className="wr-word">Workroom</span>
        </a>

        <nav className="wr-tabs" aria-label="Workroom">
          {TABS.map((t) => (
            <a key={t.href} href={t.href} aria-current={isActive(t.href) ? "page" : undefined}>
              {t.label}
              {t.href === "/workroom/quotes" && quoteBadge > 0 && (
                <span className="wr-badge">
                  {quoteBadge}
                  <span className="sr-only"> new from the website</span>
                </span>
              )}
            </a>
          ))}
        </nav>

        <div className="wr-right">
          {/* The way back to what the customer sees. Opens in a new tab so the
              board is never lost behind a shop page. */}
          <a href="/" target="_blank" rel="noreferrer">
            The shop <span aria-hidden="true">↗</span>
          </a>
          {/* A shared screen on a counter needs a way to close itself. */}
          <button type="button" onClick={lock}>Lock</button>
        </div>
      </div>

      <style>{`
        .wr-chrome {
          position: sticky; top: 0; z-index: 30;
          background: var(--paper-2);
          border-bottom: 1px solid var(--line);
        }
        .wr-chrome-in {
          max-width: 1080px; margin: 0 auto;
          padding: 8px 24px;
          display: flex; align-items: center; gap: 16px; flex-wrap: wrap;
        }
        .wr-brand { display: flex; align-items: baseline; gap: 8px; flex: 0 0 auto; }
        .wr-shop { font-family: var(--serif); font-size: 19px; line-height: 1; }
        .wr-word {
          font-size: 10px; font-weight: 700; letter-spacing: .16em;
          text-transform: uppercase; color: var(--muted);
        }
        /* NINE TABS ON ONE LINE (2026-12-22, the Deliveries tab). At 12px
           with .1em tracking and an 18px gap the ninth tab pushed "The shop"
           and "Lock" onto a second line on every desktop screen, doubling
           the bar. These sizes put brand, nine tabs, a Quotes badge and the
           door out on one line inside the 1080 column. Measured, not
           assumed: devine-harness/driver-header.mjs. */
        .wr-tabs { display: flex; gap: 14px; flex: 1 1 auto; flex-wrap: wrap; }
        .wr-tabs a {
          font-size: 11.5px; font-weight: 700; letter-spacing: .06em;
          text-transform: uppercase; text-decoration: none; color: var(--ink);
          padding: 9px 1px; border-bottom: 2px solid transparent; white-space: nowrap;
        }
        .wr-tabs a:hover { color: var(--green); }
        .wr-tabs a[aria-current="page"] { color: var(--green); border-bottom-color: var(--green); }
        .wr-badge {
          display: inline-block; min-width: 17px; margin-left: 6px; padding: 1px 5px;
          border-radius: 9px; text-align: center;
          background: var(--rose-ink); color: var(--paper);
          font-size: 10.5px; letter-spacing: 0; line-height: 1.5;
        }
        .wr-right { display: flex; align-items: center; gap: 14px; flex: 0 0 auto; }
        .wr-right a, .wr-right button {
          font-size: 12px; font-weight: 600; letter-spacing: .04em;
          color: var(--muted); text-decoration: none;
          background: none; border: 0; font-family: inherit;
          cursor: pointer; padding: 9px 1px;
        }
        .wr-right a:hover, .wr-right button:hover { color: var(--rose-ink); }
        /* On a phone the brand and the door out share the first line and the
           tabs take the second, rather than three things fighting for one.
           The tab row is sized so all five fit ONE line at 390 (11.5px with
           .08em tracking wrapped QUOTES onto a lonely second row, which read
           as a mistake, not a layout); at 320 they wrap after INVENTORY into
           two balanced rows instead. Measured, not assumed. */
        @media (max-width: 700px) {
          .wr-chrome-in { padding: 6px 20px; gap: 0 14px; }
          .wr-brand { order: 1; }
          .wr-right { order: 2; margin-left: auto; }
          .wr-tabs { order: 3; width: 100%; gap: 8px; }
          .wr-tabs a { font-size: 10px; letter-spacing: .03em; padding: 8px 1px; }
        }
        /* A tablet, or a narrow window: the tabs do not fit beside the brand
           and the door out, so those two share the first line and the tabs
           take the second, as on a phone. Before this the bar ran to three
           lines here (brand, tabs, door out) and four with a ninth tab. */
        @media (min-width: 700.01px) and (max-width: 1079.98px) {
          .wr-chrome-in { gap: 0 16px; }
          .wr-brand { order: 1; }
          .wr-right { order: 2; margin-left: auto; }
          .wr-tabs { order: 3; width: 100%; gap: 10px; }
        }
      `}</style>
    </header>
  );
}
