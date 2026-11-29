// Shared helpers for the date app Edge Functions.
// Secrets used (set in Supabase > Edge Functions > Secrets):
//   GOOGLE_MAPS_SECRET (or GOOGLE_MAPS_KEY): Routes API, drive + public transport times
//   SUPABASE_URL, SUPABASE_SECRET_KEYS are provided by Supabase.
import { createClient } from "npm:@supabase/supabase-js@2";

export const TZ = "Asia/Jerusalem";

// Server key: the new Supabase secret key, or the legacy service role key.
function serverKey(): string {
  const raw = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (raw) {
    try {
      const o = JSON.parse(raw);
      if (typeof o === "string") return o;
      if (o && typeof o.default === "string") return o.default;
      const v = Object.values(o ?? {}).find((x) => typeof x === "string");
      if (v) return v as string;
    } catch {
      if (raw.startsWith("sb_secret_")) return raw;
    }
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
}

export const sb = createClient(Deno.env.get("SUPABASE_URL")!, serverKey(), {
  auth: { persistSession: false },
});

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "content-type": "application/json" },
  });
}

// ---------- time helpers (Israel time, DST safe) ----------

// Minutes Israel is ahead of UTC on a given instant (120 or 180).
export function ilOffsetMin(at: Date): number {
  const s = new Intl.DateTimeFormat("en-US", { timeZone: TZ, timeZoneName: "shortOffset" })
    .formatToParts(at).find((p) => p.type === "timeZoneName")?.value ?? "GMT+2";
  const m = s.match(/GMT([+-]\d+)(?::(\d+))?/);
  return m ? Number(m[1]) * 60 + Math.sign(Number(m[1])) * Number(m[2] ?? 0) : 120;
}

// Today's date in Israel, YYYY-MM-DD.
export function ilToday(now = new Date()): string {
  return now.toLocaleDateString("en-CA", { timeZone: TZ });
}

// Current hour (0-23) and weekday (0 = Sunday) in Israel.
export function ilClock(now = new Date()): { hour: number; dow: number } {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", hourCycle: "h23", weekday: "short" })
    .formatToParts(now);
  const hour = Number(p.find((x) => x.type === "hour")?.value ?? 0);
  const wd = p.find((x) => x.type === "weekday")?.value ?? "Sun";
  return { hour, dow: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(wd) };
}

export function addDays(d: string, n: number): string {
  const x = new Date(d + "T12:00:00Z");
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
}

export function weekday(d: string): number {
  return new Date(d + "T12:00:00Z").getUTCDay();
}

// The coming Tuesday (today if today is Tuesday and it is before 22:00).
export function nextTuesday(now = new Date()): string {
  const t = ilToday(now);
  const { hour, dow } = ilClock(now);
  let diff = (2 - dow + 7) % 7;
  if (diff === 0 && hour >= 22) diff = 7;
  return addDays(t, diff);
}

// An Israel local date + "HH:MM" as a UTC Date.
export function ilLocal(date: string, hm: string): Date {
  const guess = new Date(`${date}T${hm.slice(0, 5)}:00Z`);
  return new Date(guess.getTime() - ilOffsetMin(guess) * 60000);
}

export const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export function niceDate(d: string): string {
  return `${DAY_NAMES[weekday(d)]} ${Number(d.slice(8, 10))}/${Number(d.slice(5, 7))}`;
}

// ---------- household + settings ----------

export async function household(): Promise<string> {
  const { data, error } = await sb.from("households").select("id").limit(1).single();
  if (error || !data) throw new Error("no household");
  return data.id;
}

export async function settings(hid: string) {
  const { data } = await sb.from("date_settings").select("*").eq("household_id", hid).maybeSingle();
  if (data) return data;
  const { data: made } = await sb.from("date_settings").insert({ household_id: hid }).select("*").single();
  return made;
}

// Internal key shared with cron and the Telegram webhook (kept in the private table).
let tickKey: string | null = null;
export async function internalKey(): Promise<string> {
  if (tickKey) return tickKey;
  const { data } = await sb.from("date_private").select("v").eq("k", "tick").single();
  tickKey = data?.v ?? "";
  return tickKey!;
}

// Who is calling: a logged-in household member (web app) or cron (internal key).
export async function caller(req: Request): Promise<{ hid: string; user: string | null } | null> {
  const key = req.headers.get("x-date-key");
  if (key && key === (await internalKey())) return { hid: await household(), user: null };
  const auth = req.headers.get("authorization") ?? "";
  const token = auth.replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data } = await sb.auth.getUser(token);
  const uid = data?.user?.id;
  if (!uid) return null;
  const { data: m } = await sb.from("household_members").select("household_id").eq("user_id", uid).limit(1).maybeSingle();
  return m ? { hid: m.household_id, user: uid } : null;
}

// ---------- travel (Google Routes API) ----------

type RouteOut = { min: number | null; meters: number | null; lines: string[] };

async function route(origin: string, dest: string, mode: "DRIVE" | "TRANSIT" | "WALK", depart?: Date): Promise<RouteOut> {
  const key = (Deno.env.get("GOOGLE_MAPS_SECRET") ?? Deno.env.get("GOOGLE_MAPS_KEY") ?? "").trim();
  if (!key) throw new Error("GOOGLE_MAPS_SECRET missing");
  const body: Record<string, unknown> = {
    origin: { address: origin },
    destination: { address: dest },
    travelMode: mode,
    languageCode: "en",
    regionCode: "IL",
  };
  if (depart && mode === "TRANSIT") body.departureTime = depart.toISOString();
  const r = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "X-Goog-Api-Key": key,
      "X-Goog-FieldMask": "routes.duration,routes.distanceMeters,routes.legs.steps.transitDetails.transitLine.nameShort,routes.legs.steps.transitDetails.transitLine.vehicle.type",
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`Routes ${mode} ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  const rt = j.routes?.[0];
  if (!rt) return { min: null, meters: null, lines: [] };
  const lines: string[] = [];
  for (const leg of rt.legs ?? []) {
    for (const st of leg.steps ?? []) {
      const tl = st.transitDetails?.transitLine;
      if (tl) lines.push(`${(tl.vehicle?.type ?? "").toLowerCase().includes("rail") ? "train" : "bus"} ${tl.nameShort ?? ""}`.trim());
    }
  }
  return { min: Math.round(parseInt(String(rt.duration ?? "0")) / 60), meters: rt.distanceMeters ?? null, lines };
}

// Travel slider score 1..5 from drive minutes (or a short walk).
export function travelScore(driveMin: number | null, meters: number | null): number | null {
  if (meters != null && meters <= 1500) return 1;
  if (driveMin == null) return null;
  if (driveMin <= 7) return 1;
  if (driveMin <= 15) return 2;
  if (driveMin <= 30) return 3;
  if (driveMin <= 60) return 4;
  return 5;
}

// Works out drive time, transit there (Tuesday at start time) and transit back (about 22:45).
export async function computeTravel(idea: { id: number; address: string | null; event_start?: string | null }, home: string, startHm: string) {
  if (!idea.address) return null;
  const day = idea.event_start ? ilToday(new Date(idea.event_start)) : nextTuesday();
  // Transit routes need a future departure time.
  const now = Date.now();
  let goDay = day;
  while (ilLocal(goDay, startHm).getTime() < now + 3600000) goDay = addDays(goDay, 7);
  const leave = idea.event_start ? new Date(new Date(idea.event_start).getTime() - 60 * 60000) : ilLocal(goDay, startHm);
  const back = ilLocal(idea.event_start ? goDay : goDay, "22:45");
  const drive = await route(home, idea.address, "DRIVE");
  let walkMin: number | null = null;
  if (drive.meters != null && drive.meters <= 1500) walkMin = (await route(home, idea.address, "WALK")).min;
  const there = await route(home, idea.address, "TRANSIT", leave);
  const home2 = await route(idea.address, home, "TRANSIT", back);
  const lines = [...new Set(there.lines)].slice(0, 3);
  const note = walkMin != null
    ? `walk ${walkMin} min`
    : there.min != null ? `${lines.join(" + ") || "public transport"}${home2.min == null ? " (no transit back late)" : ""}` : "no public transport";
  const upd = {
    drive_min: drive.min,
    distance_m: drive.meters,
    walk_min: walkMin,
    transit_min: there.min,
    transit_back_ok: home2.min != null,
    transit_note: note,
    travel: travelScore(drive.min, drive.meters),
    travel_checked_at: new Date().toISOString(),
  };
  await sb.from("date_ideas").update(upd).eq("id", idea.id);
  return upd;
}

// Coordinates of an address (for the weather), from the start point of a short drive route.
export async function locate(address: string): Promise<{ lat: number; lon: number } | null> {
  const key = (Deno.env.get("GOOGLE_MAPS_SECRET") ?? Deno.env.get("GOOGLE_MAPS_KEY") ?? "").trim();
  if (!key) throw new Error("GOOGLE_MAPS_SECRET missing");
  const r = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
    method: "POST",
    headers: { "content-type": "application/json", "X-Goog-Api-Key": key, "X-Goog-FieldMask": "routes.legs.startLocation" },
    body: JSON.stringify({ origin: { address }, destination: { address: "Dizengoff Center, Tel Aviv" }, travelMode: "DRIVE", regionCode: "IL" }),
  });
  if (!r.ok) throw new Error(`Routes ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const ll = (await r.json()).routes?.[0]?.legs?.[0]?.startLocation?.latLng;
  return ll ? { lat: ll.latitude, lon: ll.longitude } : null;
}
