/**
 * Outlook / Microsoft Graph calendar integration.
 * Requires MICROSOFT_CLIENT_ID, MICROSOFT_CLIENT_SECRET, and user OAuth tokens in DB.
 */

import { createClient } from "@/lib/supabase/server";

const MICROSOFT_TOKEN_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
const GRAPH_EVENTS_URL = "https://graph.microsoft.com/v1.0/me/calendar/events";

export const MICROSOFT_SCOPES = [
  "Calendars.ReadWrite",
  "User.Read",
  "offline_access",
].join(" ");

export type OutlookCreateResult = {
  ok: boolean;
  eventId?: string;
  error?: string;
};

/** The one Microsoft account every appointment should land on. */
export function getOutlookCalendarEmail(): string {
  return (process.env.OUTLOOK_CALENDAR_EMAIL ?? "schedule@decoftexas.com").trim().toLowerCase();
}

/** Which Microsoft account does this access token belong to? (Graph /me) */
export async function getMicrosoftAccountEmail(accessToken: string): Promise<string | null> {
  try {
    const res = await fetch("https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { mail?: string | null; userPrincipalName?: string | null };
    return (data.mail ?? data.userPrincipalName ?? null)?.trim().toLowerCase() || null;
  } catch {
    return null;
  }
}

/**
 * Find the portal user whose stored Outlook tokens belong to the central
 * calendar account (OUTLOOK_CALENDAR_EMAIL, default schedule@decoftexas.com).
 * This is the ONLY calendar appointments sync to, regardless of who creates them.
 */
export async function getCentralOutlookUserId(): Promise<{ userId: string | null; error?: string }> {
  const expected = getOutlookCalendarEmail();
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("users")
    .select("id, microsoft_refresh_token")
    .ilike("microsoft_account_email", expected)
    .limit(1);
  if (error) {
    return {
      userId: null,
      error: `Could not look up the central Outlook calendar (${error.message}). Has the 20261202000000_add_outlook_central_calendar migration been run?`,
    };
  }
  const row = data?.[0];
  if (!row?.microsoft_refresh_token) {
    return {
      userId: null,
      error: `Central Outlook calendar (${expected}) is not connected. Sign in to the portal, go to Settings, and Connect Outlook as ${expected}.`,
    };
  }
  return { userId: row.id };
}

/** Graph expects dateTime without Z/offset when paired with timeZone. */
function toGraphDateTime(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "").replace(/Z$/, "");
}

/** Get a valid access token for the user (refresh if expired). Returns null if not connected. */
export async function getMicrosoftAccessToken(
  userId: string
): Promise<{ token: string | null; error?: string }> {
  const supabase = await createClient();
  const { data: user, error } = await supabase
    .from("users")
    .select("microsoft_access_token, microsoft_token_expires_at, microsoft_refresh_token")
    .eq("id", userId)
    .single();
  if (error || !user?.microsoft_refresh_token) {
    return { token: null, error: "Outlook is not connected for this account." };
  }

  const expiresAt = user.microsoft_token_expires_at
    ? new Date(user.microsoft_token_expires_at).getTime()
    : 0;
  const now = Date.now();
  // Refresh if expires in under 5 minutes
  if (expiresAt > now + 5 * 60 * 1000 && user.microsoft_access_token) {
    return { token: user.microsoft_access_token };
  }

  const clientId = process.env.MICROSOFT_CLIENT_ID;
  const clientSecret = process.env.MICROSOFT_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return { token: null, error: "Outlook integration is not configured on the server." };
  }

  const params = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: user.microsoft_refresh_token,
    grant_type: "refresh_token",
    scope: MICROSOFT_SCOPES,
  });
  const tokenRes = await fetch(MICROSOFT_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });
  if (!tokenRes.ok) {
    const errText = await tokenRes.text().catch(() => "");
    console.error("[Outlook] Token refresh failed.", {
      userId,
      status: tokenRes.status,
      body: errText.slice(0, 500),
    });
    return {
      token: null,
      error:
        "Outlook token refresh failed. Disconnect and reconnect Outlook in Settings (client secret may have expired).",
    };
  }
  const tokenData = (await tokenRes.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!tokenData.access_token) {
    return { token: null, error: "Outlook token refresh returned no access token." };
  }

  const newExpiresAt = new Date(
    Date.now() + (tokenData.expires_in ?? 3600) * 1000
  ).toISOString();
  const updates: Record<string, unknown> = {
    microsoft_access_token: tokenData.access_token,
    microsoft_token_expires_at: newExpiresAt,
    updated_at: new Date().toISOString(),
  };
  // Persist rotated refresh tokens when Microsoft returns a new one.
  if (tokenData.refresh_token) {
    updates.microsoft_refresh_token = tokenData.refresh_token;
  }
  await supabase.from("users").update(updates).eq("id", userId);

  return { token: tokenData.access_token };
}

export type OutlookEventInput = {
  subject: string;
  start: Date;
  end: Date;
  body?: string;
  categories?: string[];
};

function buildGraphPayload(event: OutlookEventInput): Record<string, unknown> {
  const categories = event.categories?.map((c) => c.trim()).filter((c) => c.length > 0);
  const payload: Record<string, unknown> = {
    subject: event.subject,
    start: { dateTime: toGraphDateTime(event.start), timeZone: "UTC" },
    end: { dateTime: toGraphDateTime(event.end), timeZone: "UTC" },
  };
  if (event.body) {
    payload.body = { contentType: "text", content: event.body };
  }
  if (categories && categories.length > 0) {
    payload.categories = categories;
  }
  return payload;
}

/** Create a calendar event in the user's Outlook calendar. */
export async function createOutlookEvent(
  userId: string,
  event: OutlookEventInput
): Promise<OutlookCreateResult> {
  const { token, error: tokenError } = await getMicrosoftAccessToken(userId);
  if (!token) {
    return { ok: false, error: tokenError ?? "Outlook is not connected for this account." };
  }

  const res = await fetch(GRAPH_EVENTS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(buildGraphPayload(event)),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    console.error("[Outlook] Create event failed.", {
      userId,
      status: res.status,
      subject: event.subject,
      body: errText.slice(0, 800),
    });
    return {
      ok: false,
      error: `Outlook rejected the calendar event (HTTP ${res.status}).`,
    };
  }
  const data = (await res.json()) as { id?: string };
  if (!data.id) {
    return { ok: false, error: "Outlook created the event but returned no event id." };
  }
  console.info("[Outlook] Event created.", { userId, eventId: data.id, subject: event.subject });
  return { ok: true, eventId: data.id };
}

/** Update an existing calendar event. Returns ok:false with status 404 if it's gone. */
export async function updateOutlookEvent(
  userId: string,
  eventId: string,
  event: OutlookEventInput
): Promise<OutlookCreateResult & { status?: number }> {
  const { token, error: tokenError } = await getMicrosoftAccessToken(userId);
  if (!token) {
    return { ok: false, error: tokenError ?? "Outlook is not connected for this account." };
  }
  const res = await fetch(`${GRAPH_EVENTS_URL}/${encodeURIComponent(eventId)}`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(buildGraphPayload(event)),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    console.error("[Outlook] Update event failed.", {
      userId,
      eventId,
      status: res.status,
      body: errText.slice(0, 800),
    });
    return { ok: false, status: res.status, error: `Outlook rejected the calendar update (HTTP ${res.status}).` };
  }
  console.info("[Outlook] Event updated.", { userId, eventId, subject: event.subject });
  return { ok: true, eventId };
}

/** Delete a calendar event. Already-deleted (404) counts as success. */
export async function deleteOutlookEvent(
  userId: string,
  eventId: string
): Promise<OutlookCreateResult> {
  const { token, error: tokenError } = await getMicrosoftAccessToken(userId);
  if (!token) {
    return { ok: false, error: tokenError ?? "Outlook is not connected for this account." };
  }
  const res = await fetch(`${GRAPH_EVENTS_URL}/${encodeURIComponent(eventId)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok && res.status !== 404) {
    const errText = await res.text().catch(() => "");
    console.error("[Outlook] Delete event failed.", {
      userId,
      eventId,
      status: res.status,
      body: errText.slice(0, 800),
    });
    return { ok: false, error: `Outlook rejected the calendar delete (HTTP ${res.status}).` };
  }
  console.info("[Outlook] Event deleted.", { userId, eventId });
  return { ok: true, eventId };
}

export type OutlookAppointmentRow = {
  id: string;
  patient_name: string;
  exam_type: string;
  appointment_date: string;
  duration_minutes: number;
  internal_notes: string | null;
  added_by: string | null;
  onedrive_link: string | null;
  street_address: string | null;
  city: string | null;
  state: string | null;
  status: string;
  outlook_event_id: string | null;
};

/** Build the Graph event for an appointment row (doctor name becomes the category). */
export function buildOutlookEventForAppointment(
  row: OutlookAppointmentRow,
  doctorName: string | null
): OutlookEventInput {
  const start = new Date(row.appointment_date);
  const end = new Date(start.getTime() + row.duration_minutes * 60 * 1000);
  const body = [
    row.internal_notes && `Notes: ${row.internal_notes}`,
    row.added_by && `Added by: ${row.added_by}`,
    row.onedrive_link && `OneDrive: ${row.onedrive_link}`,
    row.street_address &&
      `Address: ${row.street_address}${row.city ? `, ${row.city}` : ""}${row.state ? `, ${row.state}` : ""}`,
  ]
    .filter(Boolean)
    .join("\n");
  return {
    subject: `${row.patient_name} – ${row.exam_type}`,
    start,
    end,
    body: body || undefined,
    categories: doctorName?.trim() ? [doctorName.trim()] : undefined,
  };
}

export type OutlookSyncResult = OutlookCreateResult & {
  action: "created" | "updated" | "deleted" | "skipped" | "failed";
};

/**
 * Sync one appointment to the CENTRAL calendar only, persisting
 * appointments.outlook_event_id so this stays idempotent:
 * create if missing, update if present, delete if cancelled.
 */
export async function syncAppointmentToCentralCalendar(
  row: OutlookAppointmentRow,
  doctorName: string | null
): Promise<OutlookSyncResult> {
  const { userId, error } = await getCentralOutlookUserId();
  if (!userId) {
    return { ok: false, action: "failed", error: error ?? "Central Outlook calendar is not connected." };
  }
  const supabase = await createClient();

  if (row.status === "cancelled") {
    if (!row.outlook_event_id) return { ok: true, action: "skipped" };
    const deleted = await deleteOutlookEvent(userId, row.outlook_event_id);
    if (!deleted.ok) return { ...deleted, action: "failed" };
    await supabase.from("appointments").update({ outlook_event_id: null }).eq("id", row.id);
    return { ok: true, action: "deleted", eventId: row.outlook_event_id };
  }

  const event = buildOutlookEventForAppointment(row, doctorName);

  if (row.outlook_event_id) {
    const updated = await updateOutlookEvent(userId, row.outlook_event_id, event);
    if (updated.ok) return { ...updated, action: "updated" };
    if (updated.status !== 404) return { ...updated, action: "failed" };
    // Event was deleted manually in Outlook — fall through and recreate it.
  }

  // Never create a brand-new calendar event for an appointment that already ended.
  const endMs = new Date(row.appointment_date).getTime() + row.duration_minutes * 60 * 1000;
  if (!row.outlook_event_id && endMs < Date.now()) {
    return { ok: true, action: "skipped" };
  }

  const created = await createOutlookEvent(userId, event);
  if (!created.ok || !created.eventId) return { ...created, action: "failed" };
  const { error: saveError } = await supabase
    .from("appointments")
    .update({ outlook_event_id: created.eventId })
    .eq("id", row.id);
  if (saveError) {
    console.error("[Outlook] Event created but outlook_event_id could not be saved.", {
      appointmentId: row.id,
      eventId: created.eventId,
      error: saveError.message,
    });
  }
  return { ...created, action: "created" };
}

/** Check if Outlook integration is configured (client id/secret set). */
export function isOutlookConfigured(): boolean {
  return !!(
    process.env.MICROSOFT_CLIENT_ID && process.env.MICROSOFT_CLIENT_SECRET
  );
}
