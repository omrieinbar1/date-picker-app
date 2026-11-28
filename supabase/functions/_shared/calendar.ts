// Google Calendar through a service account ("robot") that is shared on our calendar.
// Secrets: GOOGLE_SA_JSON (the whole key file), DATE_CALENDAR_ID (the shared calendar's ID).

let cached: { token: string; exp: number } | null = null;

function b64url(data: ArrayBuffer | Uint8Array | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data as ArrayBuffer);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function token(): Promise<string> {
  if (cached && cached.exp > Date.now() + 60000) return cached.token;
  const raw = (Deno.env.get("GOOGLE_SA_JSON") ?? "").trim();
  if (!raw) throw new Error("GOOGLE_SA_JSON missing");
  const sa = JSON.parse(raw);
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/calendar.events",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const pem = String(sa.private_key).replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${head}.${claims}`));
  const jwt = `${head}.${claims}.${b64url(sig)}`;
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`Google sign-in failed: ${j.error_description ?? j.error ?? r.status}`);
  cached = { token: j.access_token, exp: Date.now() + (j.expires_in ?? 3600) * 1000 };
  return cached.token;
}

function calId(): string {
  const id = (Deno.env.get("DATE_CALENDAR_ID") ?? "").trim();
  if (!id) throw new Error("DATE_CALENDAR_ID missing");
  return encodeURIComponent(id);
}

export async function addEvent(e: { summary: string; description?: string; location?: string; start: Date; end: Date }): Promise<string> {
  const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${calId()}/events`, {
    method: "POST",
    headers: { authorization: `Bearer ${await token()}`, "content-type": "application/json" },
    body: JSON.stringify({
      summary: e.summary,
      description: e.description,
      location: e.location,
      start: { dateTime: e.start.toISOString(), timeZone: "Asia/Jerusalem" },
      end: { dateTime: e.end.toISOString(), timeZone: "Asia/Jerusalem" },
      reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 24 * 60 }, { method: "popup", minutes: 120 }] },
    }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`Calendar add failed: ${j.error?.message ?? r.status}`);
  return j.id;
}

export async function removeEvent(id: string): Promise<void> {
  const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${calId()}/events/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${await token()}` },
  });
  if (!r.ok && r.status !== 404 && r.status !== 410) throw new Error(`Calendar delete failed: ${r.status}`);
}
