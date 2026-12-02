import { auth } from "@/auth";
import { createClient } from "@/lib/supabase/server";
import {
  getCentralOutlookUserId,
  getOutlookCalendarEmail,
  isOutlookConfigured,
  syncAppointmentToCentralCalendar,
  type OutlookAppointmentRow,
} from "@/lib/outlook";
import { NextResponse } from "next/server";

/** GET: Is Outlook configured, which account is the central calendar, and is it connected? */
export async function GET() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const expectedAccount = getOutlookCalendarEmail();
  const supabase = await createClient();

  const { data: me } = await supabase
    .from("users")
    .select("microsoft_refresh_token, microsoft_account_email")
    .eq("id", session.user.id)
    .maybeSingle();

  const { userId: centralUserId } = await getCentralOutlookUserId();

  return NextResponse.json({
    configured: isOutlookConfigured(),
    // Back-compat: "connected" = current user holds a connection.
    connected: !!me?.microsoft_refresh_token,
    connectedAccountEmail: me?.microsoft_account_email ?? null,
    expectedAccountEmail: expectedAccount,
    centralConnected: !!centralUserId,
    centralUserId,
    isCentralCalendarHolder: !!centralUserId && centralUserId === session.user.id,
  });
}

/** POST: Resync all upcoming, non-cancelled appointments to the central calendar. */
export async function POST() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const role = (session.user as { role: string }).role;
  if (role !== "reception") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const { userId: centralUserId, error: centralError } = await getCentralOutlookUserId();
  if (!centralUserId) {
    return NextResponse.json({ error: centralError ?? "Central Outlook calendar is not connected." }, { status: 400 });
  }

  const supabase = await createClient();
  const { data: rows, error } = await supabase
    .from("appointments")
    .select("id, patient_name, exam_type, appointment_date, duration_minutes, internal_notes, added_by, onedrive_link, street_address, city, state, assigned_doctor_id, status, outlook_event_id")
    .gte("appointment_date", new Date().toISOString())
    .neq("status", "cancelled")
    .order("appointment_date", { ascending: true });
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const doctorIds = [...new Set((rows ?? []).map((r) => r.assigned_doctor_id).filter(Boolean))] as string[];
  const doctorNames: Record<string, string | null> = {};
  if (doctorIds.length > 0) {
    const { data: doctors } = await supabase.from("users").select("id, name").in("id", doctorIds);
    doctors?.forEach((d) => (doctorNames[d.id] = d.name));
  }

  let created = 0;
  let updated = 0;
  let failed = 0;
  const failures: { appointmentId: string; patientName: string; error: string }[] = [];
  for (const row of rows ?? []) {
    const result = await syncAppointmentToCentralCalendar(
      row as OutlookAppointmentRow,
      row.assigned_doctor_id ? doctorNames[row.assigned_doctor_id] ?? null : null
    );
    if (result.action === "created") created++;
    else if (result.action === "updated") updated++;
    else if (!result.ok) {
      failed++;
      failures.push({ appointmentId: row.id, patientName: row.patient_name, error: result.error ?? "Unknown error" });
    }
  }

  console.info("[Outlook] Manual resync completed.", {
    requestedBy: session.user.id,
    total: (rows ?? []).length,
    created,
    updated,
    failed,
  });

  return NextResponse.json({
    total: (rows ?? []).length,
    created,
    updated,
    failed,
    failures: failures.slice(0, 10),
  });
}

/** DELETE: Disconnect Outlook calendar (clear stored tokens for current user). */
export async function DELETE() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const supabase = await createClient();
  const { error } = await supabase
    .from("users")
    .update({
      microsoft_refresh_token: null,
      microsoft_access_token: null,
      microsoft_token_expires_at: null,
      microsoft_account_email: null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", session.user.id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return new NextResponse(null, { status: 204 });
}
