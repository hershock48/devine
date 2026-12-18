import { NextResponse } from "next/server";
import { isWorkroomAuthed, LOCKED_ERROR } from "@/lib/workroom/auth";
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
  if (!(await isWorkroomAuthed())) return NextResponse.json({ error: LOCKED_ERROR }, { status: 401 });
  const appId = process.env.SQUARE_APP_ID?.trim();
  const cfg = await resolveSquare();
  if (!appId || !cfg) {
    return NextResponse.json(
      { error: "Square is not connected; card entry is unavailable." },
      { status: 503 },
    );
  }
  // No fee rides a board charge since 2026-10-06 (the shop's 3% card fee
  // is retired, site.ts; the 99 cent platform fee is website-only).
  // feeCents stays in the answer for compatibility; the board ignores it.
  return NextResponse.json({ applicationId: appId, locationId: cfg.locationId, env: cfg.env, feeCents: appFeeCents() });
}
