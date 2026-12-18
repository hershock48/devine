import type { Metadata } from "next";
import WorkroomChrome from "@/components/workroom/Chrome";
import { isWorkroomAuthed, isWorkroomOwner } from "@/lib/workroom/auth";

/**
 * The workroom's shell: none of the shop's marketing chrome, all of its
 * tokens. It sits outside the shop's route group on purpose — it is not part
 * of the customer site, it is the shop's tool, and it did not move when the
 * site graduated from /demo to the root on launch day. The robots metadata
 * below keeps it out of search (an order board has no business in a search
 * index).
 */
export const metadata: Metadata = {
  title: { default: "Workroom · DeVine's", template: "%s · Workroom · DeVine's" },
  description: "DeVine's order board and stem tracker.",
  robots: { index: false, follow: false },
};

export default async function WorkroomLayout({ children }: { children: React.ReactNode }) {
  // Whether this page opened signed in: the "sign in again" box only
  // comes up after a sign-in, never over a page's own PIN screen.
  const [authed, owner] = await Promise.all([isWorkroomAuthed(), isWorkroomOwner()]);
  return (
    <>
      <WorkroomChrome initialAuthed={authed} initialOwner={owner} />
      <main id="main" className="section wr-main" style={{ paddingTop: "calc(var(--u) * 4)" }}>
        <div className="wrap" style={{ maxWidth: 1080 }}>{children}</div>
      </main>
      {/* The workroom's page titles at TOOL scale, once, for every screen.
          The shop's display h1 (up to 92px) is a marketing voice; on a
          counter screen it spent the top third of a phone on a word the tab
          bar already says, and the Dashboard had shrunk its own h1 in
          protest, so the seven pages disagreed. Still the serif, still the
          first thing on the page, just sized for work. */}
      {/* Print isolation for the whole workroom: the quote builders print a
          family-facing document (#quote-doc) and hide their own app, but the
          chrome lives OUTSIDE their wrappers, so the tab bar printed at the
          top of a funeral quote handed across the counter (Kevin caught it,
          2026-09-02). Nothing back-of-house reaches paper. */}
      <style>{`
        .wr-main h1 { font-size: clamp(30px, 4.6vw, 46px); }
        @media print {
          .wr-chrome { display: none !important; }
          .wr-main { padding: 0 !important; }
        }
      `}</style>
    </>
  );
}
