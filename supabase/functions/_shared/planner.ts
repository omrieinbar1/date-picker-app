// The date planner: a chat with Claude about our dates.
// It knows our ideas, history, thumbs and notes, and "what we want" (date_settings.prefs).
// It can search the web, save what we want, add a new idea to the inbox, and update an idea's plan.
// Used by date-api (action "chat", from the app) and date-bot (/plan, or a reply to the bot).
import Anthropic from "npm:@anthropic-ai/sdk@1.8.0";
import { ilToday, nextTuesday, niceDate, sb } from "./common.ts";
import { budgetScore } from "./details.ts";
import { cleanPlaces, MODEL_RESEARCH } from "./claude.ts";

const anthropic = new Anthropic({ apiKey: Deno.env.get("ANTHROPIC_API_KEY") });
const MAX_PER_DAY = 60;          // cost guard: planner answers per day
const HISTORY = 16;              // last messages sent back to the model
const TYPES = ["food", "nature", "culture", "sport", "home", "class", "show", "other"];

const TOOLS: any[] = [
  {
    type: "web_search_20250305", name: "web_search", max_uses: 4,
    user_location: { type: "approximate", timezone: "Asia/Jerusalem" },
  },
  {
    name: "save_prefs",
    description: "Save the couple's guidance on what dates they want (likes, dislikes, budget, food, places to avoid). Pass the FULL new text, merged with the old one, short bullet lines in simple English. It is also used by the weekly idea scan.",
    input_schema: { type: "object", properties: { prefs: { type: "string" } }, required: ["prefs"] },
  },
  {
    name: "add_idea",
    description: "Add a new date idea to the app inbox (they accept it there). Use REAL places you checked. Ask before adding unless they asked for it.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string" }, description: { type: "string" },
        type_tag: { type: "string", enum: TYPES },
        place: { type: "integer", description: "1 indoors .. 5 outdoors" },
        length: { type: "integer", description: "1 one-two hours .. 5 four-five hours" },
        plan_time: { type: "integer", description: "1 just go .. 5 book weeks ahead" },
        physical: { type: "integer", description: "1 relaxed .. 5 active" },
        at_home: { type: "boolean" },
        plan: { type: "string", description: "one or two sentences: how the evening goes" },
        total_ils: { type: "integer", description: "rough total for both" },
        places: {
          type: "array", items: {
            type: "object",
            properties: { name: { type: "string" }, area: { type: "string" }, what: { type: "string" }, price_ils: { type: "integer" }, maps_query: { type: "string" }, link: { type: "string" } },
            required: ["name"],
          },
        },
      },
      required: ["title", "description", "type_tag", "place", "length", "plan_time", "physical", "plan"],
    },
  },
  {
    name: "update_idea_plan",
    description: "Change the plan (and places, total) of an existing idea, by its id, after they agreed on a better version.",
    input_schema: {
      type: "object",
      properties: { id: { type: "integer" }, plan: { type: "string" }, total_ils: { type: "integer" }, places: { type: "array", items: { type: "object" } } },
      required: ["id", "plan"],
    },
  },
];

const clamp = (v: unknown) => Math.min(5, Math.max(1, Math.round(Number(v) || 3)));

async function context(hid: string) {
  const [{ data: st }, { data: ideas }, { data: hist }] = await Promise.all([
    sb.from("date_settings").select("*").eq("household_id", hid).single(),
    sb.from("date_ideas").select("id,title,status,kind,budget,type_tag,cooldown_until,rating_up,rating_down,event_start")
      .eq("household_id", hid).in("status", ["active", "inbox"]).order("id"),
    sb.from("date_history").select("date_on,thumbs,note,date_ideas(title)").eq("household_id", hid).eq("undone", false)
      .order("date_on", { ascending: false }).limit(12),
  ]);
  const B = ["", "free", "<100", "100-250", "250-400", "400+"];
  const list = (ideas ?? []).map((i: any) =>
    `#${i.id} ${i.title} [${i.type_tag}, ${B[i.budget]}₪${i.status === "inbox" ? ", inbox" : ""}${i.kind === "event" && i.event_start ? `, event ${ilToday(new Date(i.event_start))}` : ""}${i.cooldown_until && i.cooldown_until > ilToday() ? ", resting" : ""}${i.rating_up ? `, 👍${i.rating_up}` : ""}${i.rating_down ? `, 👎${i.rating_down}` : ""}]`
  ).join("\n");
  const past = (hist ?? []).map((h: any) =>
    `${h.date_on} ${h.date_ideas?.title ?? "?"}${h.thumbs === 1 ? " 👍" : h.thumbs === -1 ? " 👎" : ""}${h.note ? ` (note: ${h.note})` : ""}`
  ).join("\n");
  return { st, text: `Today: ${ilToday()}. Next date night: ${niceDate(nextTuesday())} from ${String(st.date_start).slice(0, 5)}.
Home: ${st.home_address}.
What they want (saved guidance):
${st.prefs || "(nothing saved yet)"}

Their past dates (newest first):
${past || "(none yet)"}

Their ideas (id, title, type, budget for both):
${list}` };
}

function system(ctx: string) {
  return `You are the date planner for a married couple in Israel. They go on a date every week, usually a weekday evening.
You help them think: talk ideas through, make vague ideas concrete (where exactly, what to order, prices, timing, booking),
suggest new ideas that fit what they like, and remember their guidance.
Style: short, warm, simple English (they may write Hebrew; answer in the language they wrote in). Keep Hebrew place names as written.
Plain text for a chat app: short lines, no markdown tables, no headings. Maximum about 150 words unless they ask for more.
Use web_search for real places, opening hours and prices; do not invent places.
When they tell you what they like or do not like, call save_prefs with the full merged text.
Call add_idea only when they ask for it or say yes to your offer. Call update_idea_plan only after they agree.
Refer to ideas by title (you can mention the #id when it helps).

${ctx}`;
}

export async function chatTurn(hid: string, text: string, who: string | null, source: "app" | "bot") {
  text = text.trim().slice(0, 2000);
  if (!text) throw new Error("empty message");
  const since = new Date(Date.now() - 24 * 3600000).toISOString();
  const { count } = await sb.from("date_chat").select("id", { count: "exact", head: true })
    .eq("household_id", hid).eq("role", "assistant").gte("created_at", since);
  if ((count ?? 0) >= MAX_PER_DAY) return { reply: "I talked a lot today 🙂 Let's continue tomorrow.", actions: [] };

  const { data: prev } = await sb.from("date_chat").select("role,who,text").eq("household_id", hid)
    .order("id", { ascending: false }).limit(HISTORY);
  await sb.from("date_chat").insert({ household_id: hid, role: "user", who, source, text });

  const msgs: Anthropic.MessageParam[] = [];
  for (const m of (prev ?? []).reverse()) {
    const content = m.role === "user" && m.who ? `${m.who}: ${m.text}` : m.text;
    const last = msgs[msgs.length - 1];
    if (last && last.role === m.role) last.content = `${last.content}\n\n${content}`;
    else msgs.push({ role: m.role as "user" | "assistant", content });
  }
  const mine = who ? `${who}: ${text}` : text;
  const lastMsg = msgs[msgs.length - 1];
  if (lastMsg && lastMsg.role === "user") lastMsg.content = `${lastMsg.content}\n\n${mine}`;
  else msgs.push({ role: "user", content: mine });
  if (msgs[0]?.role === "assistant") msgs.shift();

  const ctx = await context(hid);
  const actions: string[] = [];
  const end = Date.now() + 110_000;            // Edge Functions stop at 150 s
  let reply = "";
  for (let round = 0; round < 6; round++) {
    const left = end - Date.now();
    if (left < 8_000) break;
    const res = await anthropic.messages.create({
      model: MODEL_RESEARCH, max_tokens: 3000, system: system(ctx.text), tools: TOOLS, messages: msgs,
    }, { timeout: left, maxRetries: 1 });
    msgs.push({ role: "assistant", content: res.content });
    reply = res.content.filter((b) => b.type === "text").map((b: any) => b.text).join("").trim() || reply;
    if (res.stop_reason === "pause_turn") continue;
    if (res.stop_reason !== "tool_use") break;
    const results: any[] = [];
    for (const b of res.content as any[]) {
      if (b.type !== "tool_use") continue;
      let out = "";
      try { out = await runTool(hid, b.name, b.input, actions); }
      catch (e) { out = `error: ${(e as Error).message}`; }
      results.push({ type: "tool_result", tool_use_id: b.id, content: out });
    }
    msgs.push({ role: "user", content: results });
  }
  reply = reply.replace(/\n{3,}/g, "\n\n").slice(0, 3500) || "Sorry, I lost my thought. Try again?";
  await sb.from("date_chat").insert({ household_id: hid, role: "assistant", source, text: reply });
  return { reply, actions };
}

async function runTool(hid: string, name: string, x: any, actions: string[]): Promise<string> {
  if (name === "save_prefs") {
    const prefs = String(x?.prefs ?? "").trim().slice(0, 2000);
    await sb.from("date_settings").update({ prefs }).eq("household_id", hid);
    actions.push("saved what you want");
    return "saved";
  }
  if (name === "add_idea") {
    const places = cleanPlaces(x.places);
    const total = x.total_ils != null && !isNaN(Number(x.total_ils)) ? Math.round(Number(x.total_ils)) : null;
    const { data, error } = await sb.from("date_ideas").insert({
      household_id: hid, title: String(x.title).slice(0, 140), description: String(x.description ?? "").slice(0, 400),
      kind: "evergreen", type_tag: TYPES.includes(x.type_tag) ? x.type_tag : "other",
      address: x.at_home ? null : (places[0]?.maps_query || null),
      place: clamp(x.place), budget: total != null ? budgetScore(total) : 3, length: clamp(x.length),
      plan_time: clamp(x.plan_time), physical: clamp(x.physical),
      months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], weather: "any",
      plan: [String(x.plan ?? "").slice(0, 600), total != null ? `About ${total} ₪ for both.` : ""].filter(Boolean).join(" "),
      places, details_checked_at: new Date().toISOString(),
      source: "chat", status: "inbox",
      ...(x.at_home || !places.length ? { travel: 1, travel_checked_at: new Date().toISOString() } : {}),
    }).select("id").single();
    if (error) throw error;
    actions.push(`added "${x.title}" to the inbox`);
    return `added as #${data.id} in the inbox`;
  }
  if (name === "update_idea_plan") {
    const id = Number(x.id);
    const total = x.total_ils != null && !isNaN(Number(x.total_ils)) ? Math.round(Number(x.total_ils)) : null;
    const upd: Record<string, unknown> = { plan: [String(x.plan).slice(0, 600), total != null ? `About ${total} ₪ for both.` : ""].filter(Boolean).join(" ") };
    if (total != null) upd.budget = budgetScore(total);
    if (Array.isArray(x.places) && x.places.length) {
      const places = cleanPlaces(x.places);
      upd.places = places;
      const { data: idea } = await sb.from("date_ideas").select("address").eq("id", id).eq("household_id", hid).single();
      if (idea?.address && places[0]?.maps_query && places[0].maps_query !== idea.address) Object.assign(upd, { address: places[0].maps_query, travel_checked_at: null });
    }
    const { data, error } = await sb.from("date_ideas").update(upd).eq("id", id).eq("household_id", hid).select("title").single();
    if (error || !data) throw new Error("idea not found");
    actions.push(`updated "${data.title}"`);
    return "updated";
  }
  return "unknown tool";
}
