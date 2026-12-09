import { NextResponse } from "next/server";
import { isWorkroomAuthed } from "@/lib/workroom/auth";
import { resolveSquare } from "@/lib/square/oauth";
import { appFeeCents } from "@/lib/square/payments";

/**
 * What the Web Payments SDK needs to draw a card form in the workroom: the
 * application id (a public identifier by design; it appears in the page
 * source of every site using the SDK), the location the payment targets,
 * and which environment's script to load. Gated anyway, because the only
 * page that needs it is gated.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  if (!(await isWorkroomAuthed())) return NextResponse.json({ error: "Locked." }, { status: 401 });
  const appId = process.env.SQUARE_APP_ID?.trim();
  const cfg = await resolveSquare();
  if (!appId || !cfg) {
    return NextResponse.json(
      { error: "Square is not connected; card entry is unavailable." },
      { status: 503 },
    );
  }
  // The pane works out the shop's optional card service fee itself
  // (lib/card-fee.ts, 2026-12-09) and the pay route checks it, so nothing
  // about it rides this answer.
  // No fee rides a board charge by default since 2026-10-06 (the shop's 3% card fee
  // is retired, site.ts; the 99 cent platform fee is website-only).
  // feeCents stays in the answer for compatibility; the board ignores it.
  return NextResponse.json({ applicationId: appId, locationId: cfg.locationId, env: cfg.env, feeCents: appFeeCents() });
}
