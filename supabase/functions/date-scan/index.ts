// Supabase Edge Function: date-scan
// Weekly web scan for new date ideas and events. Called by cron (Sunday ~18:00 Israel time,
// internal key) or by the "Scan now" button (logged-in user). New ideas land in the inbox.
// Secrets: ANTHROPIC_API_KEY (shared with the budget bot, see _shared/claude.ts), GOOGLE_MAPS_SECRET (travel times).
import { addDays, caller, computeTravel, CORS, ilClock, ilLocal, ilToday, json, sb, weekday } from "../_shared/common.ts";
import { askWeb, cleanPlaces, parseTagged } from "../_shared/claude.ts";

const TYPES = ["food", "nature", "culture", "sport", "home", "class", "show", "other"];
const WEATHER = ["any", "dry", "dry_mild", "rain_ok"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const clamp = (v: unknown) => Math.min(5, Math.max(1, Math.round(Number(v) || 3)));

function prompt(st: any, sources: any[], known: string[], want: number, extra: string) {
  const today = ilToday();
  const month = Number(today.slice(5, 7));
  const end21 = addDays(today, 21), end61 = addDays(today, 61);
  return `You find date ideas for a couple who live at ${st.home_address} (Israel).
They go on a date every week on a weekday evening, usually Tuesday from ${String(st.date_start).slice(0, 5)}.
They will travel up to about 1 hour by car. Today is ${today} (${MONTHS[month - 1]}).

Search the web (Hebrew and English sources) and return ${want} NEW ideas. Aim for about two thirds dated events
(concerts, shows, stand-up, festivals, exhibitions with evening hours, workshops, tastings, sports games) and one third
new places or activities that work on any weekday evening.

Rules for events:
- The event must be on a Monday, Tuesday or Wednesday evening (start 17:00 or later).
- Date between ${today} and ${end21}. Only if the ticket costs more than 150 ILS per person it may be up to ${end61}.
- Give the real start time and a link to the event or ticket page.

Good places to look first for events: ${sources.map((s) => `${s.name} (${s.url})`).join(", ")}.

For the places and activities (the non-event third): also read date idea pages, blogs and forums, in Hebrew
(for example searches like "רעיונות לדייט", "דייט בתל אביב", "דייט זוגי בערב") and English (date idea lists,
Reddit threads like r/TelAviv and r/Israel, couples blogs). Take the good ideas you find there and fit them to
REAL places open on weekday evenings near the couple's home (close by first, up to about 1 hour away). Every idea must name its real places (see places below).

${st.prefs ? `What the couple wants (their own guidance, follow it):\n${st.prefs}\n\n` : ""}Do NOT return any of these (we already have them): ${known.slice(0, 250).join("; ") || "none"}.
${extra}
Scores, each a whole number 1..5:
- place: 1 indoors .. 5 outdoors
- budget for both together: 1 free, 2 under 100 ILS, 3 100-250, 4 250-400, 5 over 400
- length: 1 one to two hours .. 5 four to five hours (include travel)
- plan_time: 1 just go, 3 book a few days ahead, 5 book weeks ahead
- physical: 1 relaxed .. 5 active
Other fields:
- title: short. Keep Hebrew names of places or shows as they are written (do not translate them).
- description: one or two short sentences in simple English.
- kind: "event" or "evergreen"; type_tag: one of ${TYPES.join(", ")}
- address: street and city, or the venue name and city
- months: good months as numbers (events: just their month)
- weather: "any", "dry" (needs no rain), "dry_mild" (no rain, not hot), or "rain_ok"
- event_start / event_end: local Israel time "YYYY-MM-DDTHH:MM" (events only, else null)
- ticket_price_ils: price per person in ILS for events (null if free or unknown)
- link: a page about it
- plan: one or two short sentences: how the evening goes, in order
- places: 1 to 4 REAL places (the venue for an event; 3-4 for a crawl or tour). Each: name (Hebrew names as written),
  area (street or neighborhood and city), what (what to order or do), price_ils (rough price for BOTH at this place),
  maps_query (what to type in Google Maps), link (or null)
- budget must match the real prices you found

When done, answer with ONLY this, no other text:
<ideas>[{"title":"","description":"","kind":"","type_tag":"","address":"","link":"","place":3,"budget":3,"length":3,"plan_time":3,"physical":2,"months":[${month}],"weather":"any","event_start":null,"event_end":null,"ticket_price_ils":null,"plan":"","places":[{"name":"","area":"","what":"","price_ils":0,"maps_query":"","link":null}]}]</ideas>`;
}

// Clean one idea from Claude; null if it breaks the rules.
function clean(x: any, hid: string): any | null {
  const title = String(x?.title ?? "").trim().slice(0, 140);
  if (!title) return null;
  const kind = x.kind === "event" ? "event" : "evergreen";
  const today = ilToday();
  let event_start: string | null = null, event_end: string | null = null;
  const price = x.ticket_price_ils != null && !isNaN(Number(x.ticket_price_ils)) ? Math.round(Number(x.ticket_price_ils)) : null;
  if (kind === "event") {
    const s = String(x.event_start ?? "").match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
    if (!s) return null;
    const day = s[1];
    const wd = weekday(day);
    if (wd < 1 || wd > 3) return null;                                  // Mon-Wed only
    const ahead = (Date.parse(day) - Date.parse(today)) / 86400000;
    if (ahead < 0 || ahead > ((price ?? 0) > 150 ? 61 : 21)) return null;
    event_start = ilLocal(day, s[2]).toISOString();
    const e = String(x.event_end ?? "").match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
    event_end = e ? ilLocal(e[1], e[2]).toISOString() : null;
  }
  const months = Array.isArray(x.months) ? x.months.map(Number).filter((n: number) => n >= 1 && n <= 12) : [];
  return {
    household_id: hid,
    title,
    description: x.description ? String(x.description).slice(0, 400) : null,
    link: /^https?:\/\//.test(String(x.link ?? "")) ? String(x.link) : null,
    address: x.address ? String(x.address).slice(0, 200) : null,
    kind,
    type_tag: TYPES.includes(x.type_tag) ? x.type_tag : "other",
    place: clamp(x.place), budget: clamp(x.budget), length: clamp(x.length),
    plan_time: clamp(x.plan_time), physical: clamp(x.physical),
    months: months.length ? months : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    weather: WEATHER.includes(x.weather) ? x.weather : "any",
    event_start, event_end,
    ticket_price_ils: price,
    plan: x.plan ? String(x.plan).trim().slice(0, 400) : null,
    places: cleanPlaces(x.places),
    details_checked_at: new Date().toISOString(),
    source: "scan",
    status: "inbox",
  };
}

export async function runScan(hid: string) {
  const { data: st } = await sb.from("date_settings").select("*").eq("household_id", hid).single();
  const { data: sources } = await sb.from("date_sources").select("*").eq("household_id", hid).eq("active", true);
  const { data: all } = await sb.from("date_ideas").select("title,link").eq("household_id", hid);
  const knownT = new Set((all ?? []).map((i: any) => i.title.toLowerCase().trim()));
  const knownL = new Set((all ?? []).map((i: any) => i.link).filter(Boolean));
  const min = st.scan_min ?? 3, max = st.scan_max ?? 15;

  const added: any[] = [];
  let searches = 0, tries = 0;
  // Edge Functions are stopped after 150 s: web search gets up to 110 s in total,
  // so there is time left to save the ideas and work out travel times.
  const t0 = Date.now();
  while (added.length < min && tries < 2 && Date.now() - t0 < 70_000) {
    tries++;
    const extra = tries > 1 ? "\nThe first search found too few. Look wider: more cities in Gush Dan, more kinds of events, and new places.\n" : "";
    const r = await askWeb(prompt(st, sources ?? [], [...knownT, ...added.map((a) => a.title)], max - added.length, extra), 8, undefined, { budgetMs: 110_000 - (Date.now() - t0) });
    searches += r.searches;
    for (const x of parseTagged(r.text, "ideas")) {
      const c = clean(x, hid);
      if (!c) continue;
      const t = c.title.toLowerCase();
      if (knownT.has(t) || (c.link && knownL.has(c.link))) continue;
      knownT.add(t); if (c.link) knownL.add(c.link);
      added.push(c);
      if (added.length >= max) break;
    }
  }

  let inserted: any[] = [];
  if (added.length) {
    const { data, error } = await sb.from("date_ideas").insert(added).select("id,title,address,event_start");
    if (error) throw error;
    inserted = data ?? [];
  }
  // Travel times for the new ideas
  for (const i of inserted) {
    try { await computeTravel(i, st.home_address, String(st.date_start).slice(0, 5)); } catch (e) { console.error("travel", e); }
  }
  // Archive events that are over
  await sb.from("date_ideas").update({ status: "archived" }).eq("household_id", hid).eq("kind", "event")
    .lt("event_start", new Date(Date.now() - 6 * 3600000).toISOString()).neq("status", "archived");
  await sb.from("date_settings").update({ last_scan: ilToday() }).eq("household_id", hid);
  await sb.from("date_sources").update({ last_scanned: new Date().toISOString() }).eq("household_id", hid).eq("active", true);
  return { added: inserted.map((i) => i.title), searches, tries };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const who = await caller(req);
  if (!who) return json({ error: "not allowed" }, 401);
  let body: any = {};
  try { body = await req.json(); } catch { /* cron sends {} */ }
  try {
    if (!body.force) {
      // Cron runs at two UTC hours so it hits 18:00 Israel time in summer and winter.
      const { hour, dow } = ilClock();
      const { data: st } = await sb.from("date_settings").select("last_scan").eq("household_id", who.hid).single();
      if (dow !== 0 || hour !== 18 || st?.last_scan === ilToday()) return json({ skipped: true });
    }
    return json({ ok: true, ...(await runScan(who.hid)) });
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error).message ?? e) }, 500);
  }
});
