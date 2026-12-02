import { auth } from "@/auth";
import { createClient } from "@/lib/supabase/server";
import {
  getMicrosoftAccountEmail,
  getOutlookCalendarEmail,
  syncAppointmentToCentralCalendar,
  type OutlookAppointmentRow,
} from "@/lib/outlook";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";

const MICROSOFT_TOKEN_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/token";

export async function GET(req: Request) {
  const session = await auth();
  if (!session?.user?.id) {
    const baseUrl = process.env.APP_URL ?? process.env.NEXTAUTH_URL ?? "http://localhost:3000";
    return NextResponse.redirect(new URL("/auth/signin", baseUrl));
  }
  const { searchParams } = new URL(req.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const errorParam = searchParams.get("error");
  const baseUrl = process.env.APP_URL ?? process.env.NEXTAUTH_URL ?? "http://localhost:3000";
  const settingsUrl = new URL("/dashboard/settings", baseUrl);

  const cookieStore = await cookies();
  const savedState = cookieStore.get("outlook_oauth_state")?.value;
  cookieStore.delete("outlook_oauth_state");

  if (errorParam) {
    settingsUrl.searchParams.set("outlook", "error");
    settingsUrl.searchParams.set("message", errorParam);
    return NextResponse.redirect(settingsUrl);
  }
  if (!code || !state || state !== savedState) {
    settingsUrl.searchParams.set("outlook", "error");
    settingsUrl.searchParams.set("message", "invalid_callback");
    return NextResponse.redirect(settingsUrl);
  }

  const clientId = process.env.MICROSOFT_CLIENT_ID;
  const clientSecret = process.env.MICROSOFT_CLIENT_SECRET;
  const redirectUri = `${baseUrl.replace(/\/$/, "")}/api/auth/microsoft/callback`;
  if (!clientId || !clientSecret) {
    settingsUrl.searchParams.set("outlook", "error");
    settingsUrl.searchParams.set("message", "not_configured");
    return NextResponse.redirect(settingsUrl);
  }

  const params = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    code,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  });
  const tokenRes = await fetch(MICROSOFT_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });
  if (!tokenRes.ok) {
    const errText = await tokenRes.text().catch(() => "");
    // Microsoft returns e.g. {"error":"invalid_client","error_description":"AADSTS7000215: ..."}
    let msError = "";
    try {
      const parsed = JSON.parse(errText) as { error?: string; error_description?: string };
      msError = [parsed.error, parsed.error_description?.match(/AADSTS\d+/)?.[0] ?? parsed.error_description]
        .filter(Boolean)
        .join(" ");
    } catch {
      msError = errText.slice(0, 200);
    }
    console.error("[Outlook] Token exchange failed.", {
      userId: session.user.id,
      status: tokenRes.status,
      redirectUri,
      error: msError,
      body: errText.slice(0, 800),
    });
    settingsUrl.searchParams.set("outlook", "error");
    settingsUrl.searchParams.set("message", "token_exchange_failed");
    if (msError) settingsUrl.searchParams.set("detail", msError.slice(0, 120));
    return NextResponse.redirect(settingsUrl);
  }
  const tokenData = (await tokenRes.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!tokenData.access_token || !tokenData.refresh_token) {
    settingsUrl.searchParams.set("outlook", "error");
    settingsUrl.searchParams.set("message", "no_tokens");
    return NextResponse.redirect(settingsUrl);
  }

  // Verify WHICH Microsoft account just authorized. Appointments must only
  // ever land on the central calendar account (default schedule@decoftexas.com);
  // a wrong-account connect is rejected instead of silently storing its tokens.
  const expectedAccount = getOutlookCalendarEmail();
  const connectedAccount = await getMicrosoftAccountEmail(tokenData.access_token);
  if (!connectedAccount) {
    settingsUrl.searchParams.set("outlook", "error");
    settingsUrl.searchParams.set("message", "account_lookup_failed");
    return NextResponse.redirect(settingsUrl);
  }
  if (connectedAccount !== expectedAccount) {
    console.error("[Outlook] Connect rejected: wrong Microsoft account.", {
      userId: session.user.id,
      connectedAccount,
      expectedAccount,
    });
    settingsUrl.searchParams.set("outlook", "error");
    settingsUrl.searchParams.set("message", "wrong_account");
    return NextResponse.redirect(settingsUrl);
  }

  const expiresAt = new Date(
    Date.now() + (tokenData.expires_in ?? 3600) * 1000
  ).toISOString();
  const supabase = await createClient();
  const { error: saveError } = await supabase
    .from("users")
    .update({
      microsoft_access_token: tokenData.access_token,
      microsoft_refresh_token: tokenData.refresh_token,
      microsoft_token_expires_at: expiresAt,
      microsoft_account_email: connectedAccount,
      updated_at: new Date().toISOString(),
    })
    .eq("id", session.user.id);
  if (saveError) {
    console.error("[Outlook] Could not save tokens.", { userId: session.user.id, error: saveError.message });
    settingsUrl.searchParams.set("outlook", "error");
    settingsUrl.searchParams.set("message", "save_failed");
    return NextResponse.redirect(settingsUrl);
  }
  console.info("[Outlook] Central calendar connected.", { userId: session.user.id, connectedAccount });

  // Backfill existing upcoming appointments to the central calendar.
  // Idempotent: syncAppointmentToCentralCalendar skips/updates rows that
  // already have an outlook_event_id instead of duplicating them.
  try {
    const nowIso = new Date().toISOString();
    const { data: rows } = await supabase
      .from("appointments")
      .select("id, patient_name, exam_type, appointment_date, duration_minutes, internal_notes, added_by, onedrive_link, street_address, city, state, assigned_doctor_id, status, outlook_event_id")
      .gte("appointment_date", nowIso)
      .neq("status", "cancelled")
      .order("appointment_date", { ascending: true });
    const doctorIds = [...new Set((rows ?? []).map((r) => r.assigned_doctor_id).filter(Boolean))] as string[];
    const doctorNames: Record<string, string | null> = {};
    if (doctorIds.length > 0) {
      const { data: doctors } = await supabase.from("users").select("id, name").in("id", doctorIds);
      doctors?.forEach((d) => (doctorNames[d.id] = d.name));
    }
    let created = 0;
    let updated = 0;
    let failed = 0;
    for (const row of rows ?? []) {
      const result = await syncAppointmentToCentralCalendar(
        row as OutlookAppointmentRow,
        row.assigned_doctor_id ? doctorNames[row.assigned_doctor_id] ?? null : null
      );
      if (result.action === "created") created++;
      else if (result.action === "updated") updated++;
      else if (!result.ok) failed++;
    }
    console.info("[Outlook] Backfilled existing appointments after connect.", {
      userId: session.user.id,
      total: (rows ?? []).length,
      created,
      updated,
      failed,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error("[Outlook] Backfill after connect failed.", { userId: session.user.id, error: message });
  }

  settingsUrl.searchParams.set("outlook", "connected");
  return NextResponse.redirect(settingsUrl);
}
