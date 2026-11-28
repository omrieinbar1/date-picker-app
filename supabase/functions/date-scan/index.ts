// Supabase Edge Function: date-scan
// Weekly web scan for new date ideas and events. Called by cron (Sunday ~18:00 Israel time,
// internal key) or by the "Scan now" button (logged-in user). New ideas land in the inbox.
// Secrets: ANTHROPIC_API_KEY (shared with the budget bot), GOOGLE_MAPS_SECRET (travel times).
import Anthropic from "npm:@anthropic-ai/sdk@1.8.0";
import { addDays, caller, computeTravel, CORS, ilClock, ilLocal, ilToday, json, sb, weekday } from "../_shared/common.ts";

const MODEL = "claude-haiku-5-5";
const TYPES = ["food", "nature", "culture", "sport", "home", "class", "show", "other"];
const WEATHER = ["any", "dry", "dry_mild", "rain_ok"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const anthropic = new Anthropic({ apiKey: Deno.env.get("ANTHROPIC_API_KEY") });

const clamp = (v: unknown) => Math.min(5, Math.max(1, Math.round(Number(v) || 3)));

function prompt(st: any, sources: any[], known: string[], want: number, extra: string) {
  const today = ilToday();
  const month = Number(today.slice(5, 7));
  const end21 = addDays(today, 21), end61 = addDays(today, 61);
  return `You find date ideas for a couple who live at ${st.home_address} (Ramat Gan, Israel).
They go on a date every week on a weekday evening, usually Tuesday from ${String(st.date_start).slice(0, 5)}.
They will travel up to about 1 hour by car. Today is ${today} (${MONTHS[month - 1]}).

Search the web (Hebrew and English sources) and return ${want} NEW ideas. Aim for about two thirds dated events
(concerts, shows, stand-up, festivals, exhibitions with evening hours, workshops, tastings, sports games) and one third
new places or activities that work on any weekday evening.

Rules for events:
- The event must be on a Monday, Tuesday or Wednesday evening (start 17:00 or later).
- Date between ${today} and ${end21}. Only if the ticket costs more than 150 ILS per person it may be up to ${end61}.
- Give the real start time and a link to the event or ticket page.

Good places to look first: ${sources.map((s) => `${s.name} (${s.url})`).join(", ")}.

Do NOT return any of these (we already have them): ${known.slice(0, 250).join("; ") || "none"}.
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

When done, answer with ONLY this, no other text:
<ideas>[{"title":"","description":"","kind":"","type_tag":"","address":"","link":"","place":3,"budget":3,"length":3,"plan_time":3,"physical":2,"months":[${month}],"weather":"any","event_start":null,"event_end":null,"ticket_price_ils":null}]</ideas>`;
}

// One Claude run with web search; continues on pause_turn. Falls back to the basic search tool if needed.
async function ask(text: string): Promise<{ text: string; searches: number }> {
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: text }];
  let toolType = "web_search_20260209";
  let searches = 0;
  for (let round = 0; round < 4; round++) {
    let res: Anthropic.Message;
    try {
      res = await anthropic.messages.create({
        model: MODEL,
        max_tokens: 16000,
        tools: [{
          type: toolType, name: "web_search", max_uses: 8,
          // Country "IL" is not supported by web search, so only the time zone is given.
          user_location: { type: "approximate", timezone: "Asia/Jerusalem" },
        } as any],
        messages,
      });
    } catch (e) {
      if (e instanceof Anthropic.BadRequestError && toolType !== "web_search_20250305") {
        toolType = "web_search_20250305";
        round--;
        continue;
      }
      throw e;
    }
    searches += (res.usage as any)?.server_tool_use?.web_search_requests ?? 0;
    if (res.stop_reason === "pause_turn") {
      messages.push({ role: "assistant", content: res.content });
      continue;
    }
    const out = res.content.filter((b) => b.type === "text").map((b: any) => b.text).join("\n");
    return { text: out, searches };
  }
  throw new Error("scan did not finish");
}

function parseIdeas(text: string): any[] {
  const m = text.match(/<ideas>([\s\S]*?)<\/ideas>/) ?? text.match(/(\[[\s\S]*\])/);
  if (!m) return [];
  try {
    const arr = JSON.parse(m[1]);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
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
  while (added.length < min && tries < 2) {
    tries++;
    const extra = tries > 1 ? "\nThe first search found too few. Look wider: more cities in Gush Dan, more kinds of events, and new places.\n" : "";
    const r = await ask(prompt(st, sources ?? [], [...knownT, ...added.map((a) => a.title)], max - added.length, extra));
    searches += r.searches;
    for (const x of parseIdeas(r.text)) {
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
