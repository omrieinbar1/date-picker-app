// Picking ideas: filters (cooldown, season, weather, events) and slider matching.
import { addDays, ilLocal, ilToday, nextTuesday, sb, weekday } from "./common.ts";
import { addEvent, removeEvent } from "./calendar.ts";
import { holidayOn } from "./holiday.ts";

export const SLIDERS = ["place", "budget", "length", "plan_time", "physical", "travel"] as const;
export type Sliders = Partial<Record<(typeof SLIDERS)[number], number | null>>;

// ---------- weather (Open-Meteo, free, no key) ----------

export type Weather = {
  date: string;
  ready: boolean;          // false when the date is more than 7 days away
  rainPct: number | null;  // max rain chance 18:00-23:00
  tempEve: number | null;  // temperature around the start time
  tempMax: number | null;  // day max
  gustMax: number | null;  // km/h
  sunset: string | null;   // HH:MM
  text: string;
};

export async function weatherFor(date: string, lat: number, lon: number, startHm = "18:30"): Promise<Weather> {
  const days = Math.round((Date.parse(date) - Date.parse(ilToday())) / 86400000);
  const empty: Weather = { date, ready: false, rainPct: null, tempEve: null, tempMax: null, gustMax: null, sunset: null, text: "forecast not ready yet" };
  if (days > 15 || days < 0) return empty;
  try {
    const u = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
      `&hourly=temperature_2m,precipitation_probability,wind_gusts_10m&daily=sunset,temperature_2m_max` +
      `&timezone=Asia%2FJerusalem&start_date=${date}&end_date=${date}`;
    const j = await (await fetch(u)).json();
    const h = j.hourly ?? {};
    const startH = Number(startHm.slice(0, 2));
    let rain = 0, gust = 0, tEve: number | null = null;
    (h.time ?? []).forEach((t: string, i: number) => {
      const hr = Number(t.slice(11, 13));
      if (hr >= startH - 1 && hr <= 23) {
        rain = Math.max(rain, h.precipitation_probability?.[i] ?? 0);
        gust = Math.max(gust, h.wind_gusts_10m?.[i] ?? 0);
      }
      if (hr === startH) tEve = h.temperature_2m?.[i] ?? null;
    });
    const tMax = j.daily?.temperature_2m_max?.[0] ?? null;
    const sunset = (j.daily?.sunset?.[0] ?? "").slice(11, 16) || null;
    const ready = days <= 7;
    const bits = [
      tEve != null ? `${Math.round(tEve)}°C at ${startHm}` : null,
      `rain ${rain}%`,
      gust >= 40 ? `gusts ${Math.round(gust)} km/h` : null,
      sunset ? `sunset ${sunset}` : null,
    ].filter(Boolean);
    return { date, ready, rainPct: rain, tempEve: tEve, tempMax: tMax, gustMax: gust, sunset, text: (ready ? "" : "early forecast: ") + bits.join(", ") };
  } catch {
    return empty;
  }
}

// Why an idea does not fit the weather (null = fits).
export function weatherBlock(idea: any, w: Weather): string | null {
  if (!w.ready) return null;
  const outdoor = idea.place >= 4;
  if (!outdoor) return null;
  if ((w.rainPct ?? 0) > 50 && idea.weather !== "rain_ok") return "rain";
  if ((w.gustMax ?? 0) >= 55) return "strong wind";
  if (idea.weather === "dry_mild" && (w.tempMax ?? 0) >= 32 && idea.physical >= 4) return "too hot";
  if ((w.tempEve ?? 20) <= 9 && idea.place === 5) return "cold";
  return null;
}

// ---------- events ----------

// How far ahead an event may show: 3 weeks, or 2 months when the ticket is over 150 ILS.
export function eventWindowDays(idea: any): number {
  return (idea.ticket_price_ils ?? 0) > 150 ? 61 : 21;
}

function eventDay(idea: any): string | null {
  return idea.event_start ? ilToday(new Date(idea.event_start)) : null;
}

// ---------- the main suggest ----------

export type Suggest = {
  date: string;
  weather: Weather;
  holiday: string | null;  // the date is a holiday or its eve
  thisWeek: any | null;    // a date already picked for this week (Sun-Sat around the Tuesday)
  top: any[];              // best 3 for the Tuesday (or Mon/Wed events of that week)
  more: any[];             // next 7 in order
  events: any[];           // all upcoming events in their window, by date
  hidden: { title: string; why: string }[];
  lastType: string | null;
};

export async function suggest(hid: string, sliders: Sliders, opts: { date?: string; sameTypeOk?: boolean } = {}): Promise<Suggest> {
  const { data: st } = await sb.from("date_settings").select("*").eq("household_id", hid).single();
  const date = opts.date ?? nextTuesday();
  const weekStart = addDays(date, -weekday(date));      // Sunday
  const weekEnd = addDays(weekStart, 6);
  const month = Number(date.slice(5, 7));
  const today = ilToday();

  const [ideasR, histR, w, holiday] = await Promise.all([
    sb.from("date_ideas").select("*").eq("household_id", hid).eq("status", "active"),
    sb.from("date_history").select("*,date_ideas(title,type_tag,kind,event_start,address,link)").eq("household_id", hid).eq("undone", false).order("date_on", { ascending: false }).limit(10),
    weatherFor(date, st.home_lat, st.home_lon, st.date_start.slice(0, 5)),
    holidayOn(date),
  ]);
  const ideas = ideasR.data ?? [];
  const hist = histR.data ?? [];
  const thisWeek = hist.find((h: any) => h.date_on >= weekStart && h.date_on <= weekEnd) ?? null;
  const lastType = hist.find((h: any) => h.date_on < weekStart)?.date_ideas?.type_tag ?? null;

  const hidden: { title: string; why: string }[] = [];
  const candidates: any[] = [];
  const events: any[] = [];

  for (const i of ideas) {
    if (i.cooldown_until && i.cooldown_until > date) { continue; }
    if (i.kind === "event") {
      const d = eventDay(i);
      if (!d || d < today) continue;
      const ahead = (Date.parse(d) - Date.parse(today)) / 86400000;
      if (ahead > eventWindowDays(i)) continue;
      const wd = weekday(d);
      if (wd < 1 || wd > 3) continue;                     // Mon, Tue, Wed only
      i.event_day = d;
      i.move_note = wd === 2 ? null : `move date to ${wd === 1 ? "Mon" : "Wed"}`;
      events.push(i);
      if (d < weekStart || d > weekEnd) continue;           // other weeks: list only
    } else if (Array.isArray(i.months) && i.months.length && !i.months.includes(month)) {
      continue;                                             // out of season
    }
    const wb = weatherBlock(i, w);
    if (wb) { hidden.push({ title: i.title, why: wb }); continue; }
    candidates.push(i);
  }

  // Score: distance from the sliders (lower is better), small bonus for liked ideas.
  for (const i of candidates) {
    let d = 0, n = 0;
    for (const k of SLIDERS) {
      const v = sliders[k];
      if (v == null || i[k] == null) continue;
      d += Math.abs(v - i[k]); n++;
    }
    let s = n ? d / n : 2;
    s -= Math.min(1, ((i.rating_up ?? 0) - (i.rating_down ?? 0)) * 0.25);
    if (!opts.sameTypeOk && lastType && i.type_tag === lastType) s += 1;   // not the same kind two weeks in a row
    if (i.kind === "event") s -= 0.3;                                       // events are rare, lift them a bit
    i.score = Math.round(s * 100) / 100;
  }
  candidates.sort((a, b) => a.score - b.score);
  events.sort((a, b) => (a.event_start < b.event_start ? -1 : 1));
  return { date, weather: w, holiday, thisWeek, top: candidates.slice(0, 3), more: candidates.slice(3, 10), events, hidden, lastType };
}

// ---------- pick / unpick ----------

export async function pick(hid: string, ideaId: number, dateOn: string, user: string | null) {
  const { data: st } = await sb.from("date_settings").select("*").eq("household_id", hid).single();
  const { data: idea } = await sb.from("date_ideas").select("*").eq("id", ideaId).eq("household_id", hid).single();
  if (!idea) throw new Error("idea not found");
  const on = idea.kind === "event" && idea.event_start ? ilToday(new Date(idea.event_start)) : dateOn;
  const cooldown = addDays(on, st.cooldown_days);
  const { data: h, error } = await sb.from("date_history").insert({
    household_id: hid, idea_id: ideaId, date_on: on, moved_from_tuesday: weekday(on) !== 2,
    prev_cooldown: idea.cooldown_until, picked_by: user,
  }).select("*").single();
  if (error) throw error;
  await sb.from("date_ideas").update({ cooldown_until: cooldown }).eq("id", ideaId);
  // Events go on the shared Google Calendar, so the week shows "concert, no date to plan".
  let calendar = false, calendarError: string | null = null;
  if (idea.kind === "event" && idea.event_start) {
    try {
      const start = new Date(idea.event_start);
      const end = idea.event_end ? new Date(idea.event_end) : new Date(start.getTime() + 150 * 60000);
      const id = await addEvent({
        summary: `💞 ${idea.title}`,
        location: idea.address ?? undefined,
        description: [idea.description, idea.link, idea.ticket_price_ils ? `Ticket about ${idea.ticket_price_ils} ILS each` : null,
          idea.drive_min != null ? `Drive ${idea.drive_min} min` : null, idea.transit_min != null ? `Public transport ${idea.transit_min} min (${idea.transit_note ?? ""})` : null,
          "Added by the date app"].filter(Boolean).join("\n"),
        start, end,
      });
      await sb.from("date_history").update({ calendar_event_id: id }).eq("id", h.id);
      calendar = true;
    } catch (e) {
      calendarError = String((e as Error).message);
      console.error(e);
    }
  }
  return { history: h, idea, on, cooldown, calendar, calendarError };
}

// Undo a pick, or "we didn't go": works any time, also after the date.
// The date leaves the history, the idea can be suggested again, thumbs on it are taken back,
// and a calendar event is removed.
export async function unpick(hid: string, historyId: number) {
  const { data: h } = await sb.from("date_history").select("*").eq("id", historyId).eq("household_id", hid).single();
  if (!h) throw new Error("not found");
  if (h.undone) return h;
  const { data: idea } = await sb.from("date_ideas").select("rating_up,rating_down").eq("id", h.idea_id).single();
  const upd: Record<string, unknown> = {};
  if (h.thumbs === 1) upd.rating_up = Math.max(0, (idea?.rating_up ?? 0) - 1);
  if (h.thumbs === -1) upd.rating_down = Math.max(0, (idea?.rating_down ?? 0) - 1);
  // Rest time goes back, unless the idea was picked again later.
  const { count: later } = await sb.from("date_history").select("id", { count: "exact", head: true })
    .eq("idea_id", h.idea_id).eq("undone", false).gt("picked_at", h.picked_at);
  if (!later) upd.cooldown_until = h.prev_cooldown;
  if (Object.keys(upd).length) await sb.from("date_ideas").update(upd).eq("id", h.idea_id);
  await sb.from("date_history").update({ undone: true }).eq("id", historyId);
  if (h.calendar_event_id) {
    try { await removeEvent(h.calendar_event_id); } catch (e) { console.error(e); }
  }
  return h;
}

export { ilLocal };

// ---------- rating after the date ----------

export async function rate(hid: string, historyId: number, thumbs: 1 | -1 | null, note?: string) {
  const { data: h } = await sb.from("date_history").select("*").eq("id", historyId).eq("household_id", hid).single();
  if (!h) throw new Error("not found");
  const { data: idea } = await sb.from("date_ideas").select("rating_up,rating_down").eq("id", h.idea_id).single();
  let up = idea?.rating_up ?? 0, down = idea?.rating_down ?? 0;
  if (h.thumbs === 1) up--; else if (h.thumbs === -1) down--;
  if (thumbs === 1) up++; else if (thumbs === -1) down++;
  await sb.from("date_ideas").update({ rating_up: Math.max(0, up), rating_down: Math.max(0, down) }).eq("id", h.idea_id);
  const upd: Record<string, unknown> = { thumbs };
  if (note !== undefined) upd.note = note;
  await sb.from("date_history").update(upd).eq("id", historyId);
  return { ...h, thumbs };
}

// ---------- a past date we did (added by hand) ----------

// Adds a date we already went on: an existing idea (idea_id) or a new one (idea fields).
// Saves it in the history with thumbs and note, counts the thumbs on the idea,
// and starts the cooldown if the date was less than cooldown_days ago.
export async function addPast(hid: string, user: string | null, b: any) {
  const { data: st } = await sb.from("date_settings").select("cooldown_days").eq("household_id", hid).single();
  const on = String(b.date ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(on)) throw new Error("a date is needed");
  if (on > ilToday()) throw new Error("the date is in the future, use Pick for that");
  const thumbs = b.thumbs === -1 ? -1 : b.thumbs === 1 ? 1 : null;
  const n15 = (v: unknown, d: number) => Math.min(5, Math.max(1, Math.round(Number(v) || d)));

  let idea: any = null;
  let isNew = false;
  if (b.idea_id) {
    ({ data: idea } = await sb.from("date_ideas").select("*").eq("id", Number(b.idea_id)).eq("household_id", hid).single());
    if (!idea) throw new Error("idea not found");
  } else {
    const title = String(b.title ?? "").trim().slice(0, 140);
    if (!title) throw new Error("a title is needed");
    const address = b.address ? String(b.address).trim().slice(0, 200) || null : null;
    const { data, error } = await sb.from("date_ideas").insert({
      household_id: hid, title,
      description: b.description ? String(b.description).slice(0, 400) : null,
      link: /^https?:\/\//.test(String(b.link ?? "")) ? String(b.link) : null,
      address, kind: "evergreen",
      type_tag: ["food", "nature", "culture", "sport", "home", "class", "show", "other"].includes(b.type_tag) ? b.type_tag : "other",
      place: n15(b.place, 3), budget: n15(b.budget, 2), length: n15(b.length, 2), plan_time: n15(b.plan_time, 1), physical: n15(b.physical, 2),
      months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], weather: "any",
      // An idea we did not like is kept for the record but not suggested again.
      source: "manual", status: thumbs === -1 ? "archived" : "active",
      ...(address ? {} : { travel: 1, travel_checked_at: new Date().toISOString() }),
    }).select("*").single();
    if (error) throw error;
    idea = data; isNew = true;
  }

  const { data: h, error } = await sb.from("date_history").insert({
    household_id: hid, idea_id: idea.id, date_on: on, moved_from_tuesday: false,
    prev_cooldown: idea.cooldown_until, picked_by: user, thumbs,
    note: b.note ? String(b.note).slice(0, 500) : null,
  }).select("*").single();
  if (error) throw error;

  const upd: Record<string, unknown> = {};
  if (thumbs === 1) upd.rating_up = (idea.rating_up ?? 0) + 1;
  if (thumbs === -1) upd.rating_down = (idea.rating_down ?? 0) + 1;
  const cool = addDays(on, st?.cooldown_days ?? 21);
  if (cool > ilToday() && (!idea.cooldown_until || cool > idea.cooldown_until)) upd.cooldown_until = cool;
  if (Object.keys(upd).length) await sb.from("date_ideas").update(upd).eq("id", idea.id);
  return { history: h, idea_id: idea.id, isNew, needsTravel: isNew && !!idea.address };
}
