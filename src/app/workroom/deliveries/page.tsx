import type { Metadata } from "next";
import Deliveries from "@/components/workroom/Deliveries";
import { isWorkroomAuthed } from "@/lib/workroom/auth";

export const metadata: Metadata = { title: "Deliveries" };
export const dynamic = "force-dynamic";

/** The driver's list (Katy, 2026-12-21): one day's deliveries as stops,
    in driving order. The staff PIN opens it, on a phone in the van as
    much as on the counter screen. */
export default async function DeliveriesPage() {
  return <Deliveries initialAuthed={await isWorkroomAuthed()} />;
}
