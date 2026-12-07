// Supabase Edge Function: date-bot
// The separate Telegram bot for dates (not the budget bot). It talks only in our "Dates" group.
//  - Telegram webhook: /date, /events, /help, Pick buttons, thumbs buttons.
//  - Cron tick (internal key): Sunday 21:00 nudge with 3 ideas, Wednesday 09:00 "how was it?".
//  - action "setup" (internal key): finds the group, sets the webhook and the command menu.
// Secrets: DATE_BOT_TOKEN. The webhook secret is the internal key from date_private.
import { addDays, CORS, household, ilClock, ilToday, internalKey, json, niceDate, sb } from "../_shared/common.ts";
import { pick, rate, suggest, unpick } from "../_shared/match.ts";
import { addEvent, removeEvent } from "../_shared/calendar.ts";
import { chatTurn } from "../_shared/planner.ts";

// Supabase runtime: lets work go on after the webhook has answered Telegram.
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;

const TOKEN = (Deno.env.get("DATE_BOT_TOKEN") ?? "").trim();
const TG = `https://api.telegram.org/bot${TOKEN}`;
const BOT_ID = Number(TOKEN.split(":")[0]);   // the bot's own user id is the first part of its token
const BUDGET = ["", "free", "under 100 ₪", "100-250 ₪", "250-400 ₪", "400+ ₪"];
const LENGTH = ["", "1-2 h", "2 h", "3 h", "3-4 h", "4-5 h"];
const HELP = `💞 Date bot

Every Sunday at 21:00 I send 3 ideas for Tuesday. Press Pick to choose one.
On Wednesday morning I ask how the date was.

/date – ideas for the next date now
/events – upcoming concerts and shows
/plan – talk with me: "/plan we want something cosy and cheap this week"
   Then just reply to my messages to keep talking.
/prefs – what I know you like
/help – this message

The app has the sliders, the inbox and the full list.`;

async function tg(method: string, body: unknown) {
  const r = await fetch(`${TG}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!j.ok) console.error(method, j.description);
  return j;
}

const esc = (s: unknown) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));
const ilTime = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit" });

function line(n: number, i: any): string {
  const bits = [BUDGET[i.budget], LENGTH[i.length]];
  if (!i.address) bits.push("🛋 at home");
  else if (i.walk_min != null) bits.push(`🚶 ${i.walk_min} min`);
  else {
    if (i.drive_min != null) bits.push(`🚗 ${i.drive_min} min`);
    if (i.transit_min != null) bits.push(`🚌 ${i.transit_min} min${i.transit_back_ok === false ? " (no bus back late)" : ""}`);
  }
  const ev = i.kind === "event" && i.event_start ? `🎫 ${niceDate(ilToday(new Date(i.event_start)))} ${ilTime(i.event_start)}${i.move_note ? ` (${i.move_note})` : ""}\n   ` : "";
  const ps = Array.isArray(i.places) ? i.places : [];
  const where = ps.length
    ? `\n   📍 ${ps.map((p: any) => `<a href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(p.maps_query || p.name)}">${esc(p.name)}</a>`).join(" → ")}`
    : "";
  return `<b>${n}. ${esc(i.title)}</b>\n   ${ev}${bits.join(" · ")}${where}${i.link ? `\n   <a href="${esc(i.link)}">details</a>` : ""}`;
}

// The Sunday message (also /date).
async function ideasMessage(hid: string, chat: number) {
  const { data: st } = await sb.from("date_settings").select("*").eq("household_id", hid).single();
  const r = await suggest(hid, st.last_sliders ?? {});
  const parts = [`💞 <b>Date night: ${niceDate(r.date)}, ${String(st.date_start).slice(0, 5)}</b>`, `🌤 ${esc(r.weather.text)}`];
  if (r.holiday) parts.push(`🕯 ${esc(r.holiday)}: many places may be closed, transit may not run.`);
  const kb: any[] = [];
  if (r.thisWeek) {
    const t = r.thisWeek;
    parts.push(`\nThis week: <b>${esc(t.date_ideas?.title)}</b> on ${niceDate(t.date_on)}${t.date_ideas?.event_start ? " " + ilTime(t.date_ideas.event_start) : ""}. No date to plan 🎉`);
  } else if (r.top.length) {
    parts.push("");
    r.top.forEach((i, n) => parts.push(line(n + 1, i)));
    kb.push(r.top.map((i, n) => ({ text: `Pick ${n + 1}`, callback_data: `p:${i.id}:${i.event_day ?? r.date}` })));
  } else {
    parts.push("\nNo ideas fit right now. Open the app and move the sliders.");
  }
  const later = r.events.filter((e: any) => !r.top.some((t: any) => t.id === e.id)).slice(0, 3);
  if (later.length) parts.push(`\n🎫 Coming events: ${later.map((e: any) => `${esc(e.title)} (${niceDate(e.event_day)})`).join(", ")}`);
  const { count } = await sb.from("date_ideas").select("id", { count: "exact", head: true }).eq("household_id", hid).eq("status", "inbox");
  if (count) parts.push(`📥 ${count} new ideas in the app inbox.`);
  if (st.site_url) kb.push([{ text: "Open the app", url: st.site_url }]);
  return tg("sendMessage", {
    chat_id: chat, text: parts.join("\n"), parse_mode: "HTML", link_preview_options: { is_disabled: true },
    reply_markup: kb.length ? { inline_keyboard: kb } : undefined,
  });
}

async function eventsMessage(hid: string, chat: number) {
  const r = await suggest(hid, {});
  const text = r.events.length
    ? "🎫 <b>Upcoming events</b>\n" + r.events.slice(0, 10).map((e: any, n: number) => line(n + 1, e)).join("\n")
    : "No events yet. The Sunday scan adds them.";
  return tg("sendMessage", { chat_id: chat, text, parse_mode: "HTML", link_preview_options: { is_disabled: true } });
}

// Wednesday morning: ask about yesterday's date (or Monday's).
async function feedback(hid: string, chat: number) {
  const t = ilToday();
  const { data } = await sb.from("date_history").select("id,date_on,date_ideas(title)").eq("household_id", hid)
    .eq("undone", false).is("thumbs", null).gte("date_on", addDays(t, -2)).lt("date_on", t);
  for (const h of data ?? []) {
    await tg("sendMessage", {
      chat_id: chat, text: `☀️ How was <b>${esc((h as any).date_ideas?.title)}</b>?`, parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[{ text: "👍 Loved it", callback_data: `r:${h.id}:1` }, { text: "👎 Not again", callback_data: `r:${h.id}:-1` }], [{ text: "🚫 We didn't go", callback_data: `u:${h.id}` }]] },
    });
  }
  return (data ?? []).length;
}

async function tick(hid: string) {
  const { data: st } = await sb.from("date_settings").select("*").eq("household_id", hid).single();
  if (!st.tg_chat_id) return { skipped: "no group yet" };
  const { hour, dow } = ilClock();
  const t = ilToday();
  const done: string[] = [];
  if (dow === 0 && hour === 21 && st.last_nudge !== t) {
    await sb.from("date_settings").update({ last_nudge: t }).eq("household_id", hid);
    await ideasMessage(hid, st.tg_chat_id);
    done.push("nudge");
  }
  if (dow === 3 && hour === 9 && st.last_feedback !== t) {
    await sb.from("date_settings").update({ last_feedback: t }).eq("household_id", hid);
    await feedback(hid, st.tg_chat_id);
    done.push("feedback");
  }
  return { done };
}

async function setup(hid: string) {
  const { data: st } = await sb.from("date_settings").select("*").eq("household_id", hid).single();
  let chat = st.tg_chat_id;
  if (!chat) {
    await tg("deleteWebhook", { drop_pending_updates: false });
    const u = await tg("getUpdates", { allowed_updates: ["message", "my_chat_member", "callback_query"] });
    for (const up of u.result ?? []) {
      const c = up.message?.chat ?? up.my_chat_member?.chat;
      if (c && (c.type === "group" || c.type === "supergroup")) chat = c.id;
    }
    if (chat) await sb.from("date_settings").update({ tg_chat_id: chat }).eq("household_id", hid);
  }
  const hook = await tg("setWebhook", {
    url: `${Deno.env.get("SUPABASE_URL")}/functions/v1/date-bot`,
    secret_token: await internalKey(),
    allowed_updates: ["message", "callback_query", "my_chat_member"],
  });
  await tg("setMyCommands", { commands: [
    { command: "date", description: "Ideas for the next date" },
    { command: "events", description: "Upcoming concerts and shows" },
    { command: "plan", description: "Talk with the date planner" },
    { command: "prefs", description: "What the planner knows you like" },
    { command: "help", description: "How the date bot works" },
  ] });
  return { chat, webhook: hook.ok };
}

// /help and /start: how the bot works, with a link to the website.
async function helpMessage(hid: string, chat: number) {
  const { data: st } = await sb.from("date_settings").select("site_url").eq("household_id", hid).single();
  const url = st?.site_url;
  return tg("sendMessage", {
    chat_id: chat, text: HELP + (url ? `\n\n🌐 ${url}` : ""), link_preview_options: { is_disabled: true },
    reply_markup: url ? { inline_keyboard: [[{ text: "Open the app", url }]] } : undefined,
  });
}

async function onUpdate(hid: string, up: any) {
  const { data } = await sb.from("date_settings").select("tg_chat_id").eq("household_id", hid).single();
  const st = data ?? { tg_chat_id: null };
  const chat = up.message?.chat ?? up.my_chat_member?.chat ?? up.callback_query?.message?.chat;
  if (!chat) return;
  // The first group that adds the bot becomes our chat. After that, other chats are ignored.
  if (!st.tg_chat_id && (chat.type === "group" || chat.type === "supergroup")) {
    await sb.from("date_settings").update({ tg_chat_id: chat.id }).eq("household_id", hid);
    st.tg_chat_id = chat.id;
    await tg("sendMessage", { chat_id: chat.id, text: "👋 Hi! I will send date ideas here every Sunday at 21:00. Try /date" });
  }
  if (chat.id !== st.tg_chat_id) return;

  if (up.callback_query) {
    const q = up.callback_query;
    const [kind, a, b] = String(q.data ?? "").split(":");
    let answer = "";
    try {
      if (kind === "p") {
        const r = await pick(hid, Number(a), b, null);
        answer = `Picked ✓`;
        const who = q.from?.first_name ? ` (${q.from.first_name})` : "";
        await tg("sendMessage", {
          chat_id: chat.id, parse_mode: "HTML",
          text: `✅ <b>${esc(r.idea.title)}</b> on ${niceDate(r.on)}${who}.${r.calendar ? " Added to the calendar." : ""} It rests until ${niceDate(r.cooldown)}.`,
        });
        await tg("editMessageReplyMarkup", { chat_id: chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } });
      } else if (kind === "u") {
        // "We didn't go": the date leaves the history and the idea can come up again.
        await unpick(hid, Number(a));
        answer = "Removed ✓";
        await tg("editMessageReplyMarkup", { chat_id: chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } });
        await tg("sendMessage", { chat_id: chat.id, text: "🚫 Okay, removed from our dates. The idea can come up again." });
      } else if (kind === "r") {
        await rate(hid, Number(a), Number(b) === 1 ? 1 : -1);
        answer = "Thanks ✓";
        await tg("editMessageReplyMarkup", { chat_id: chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } });
        await tg("sendMessage", { chat_id: chat.id, text: Number(b) === 1 ? "👍 Saved. It will come up more." : "👎 Saved. It will come up less." });
      }
    } catch (e) {
      answer = String((e as Error).message).slice(0, 180);
    }
    await tg("answerCallbackQuery", { callback_query_id: q.id, text: answer });
    return;
  }

  const text: string = up.message?.text ?? "";
  const cmd = text.split(/[\s@]/)[0].toLowerCase();
  // Talk with the planner: /plan <text>, or a reply to one of the bot's messages.
  const replyToBot = up.message?.reply_to_message?.from?.id === BOT_ID;
  if (cmd === "/plan" || (replyToBot && text && !text.startsWith("/"))) {
    const ask = cmd === "/plan" ? text.replace(/^\/plan(@\w+)?/i, "").trim() : text;
    if (!ask) {
      await tg("sendMessage", { chat_id: chat.id, text: 'Tell me what you have in mind, like:\n/plan something cosy and cheap this Tuesday\n/plan help us plan the dessert crawl\n/plan we don\'t like loud bars\nThen reply to my messages to keep talking.' });
      return;
    }
    await tg("sendChatAction", { chat_id: chat.id, action: "typing" });
    const work = (async () => {
      try {
        const r = await chatTurn(hid, ask, up.message?.from?.first_name ?? null, "bot");
        const extra = r.actions.length ? `\n\n✓ ${r.actions.join(", ")}` : "";
        await tg("sendMessage", {
          chat_id: chat.id, text: r.reply + extra, link_preview_options: { is_disabled: true },
          reply_parameters: { message_id: up.message.message_id, allow_sending_without_reply: true },
        });
      } catch (e) {
        console.error("plan", e);
        await tg("sendMessage", { chat_id: chat.id, text: `Sorry, something went wrong: ${String((e as Error).message).slice(0, 150)}` });
      }
    })();
    // Answer Telegram now; the planner can take up to a minute (web search).
    if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(work); else await work;
    return;
  }
  if (cmd === "/prefs") {
    const { data: st } = await sb.from("date_settings").select("prefs").eq("household_id", hid).single();
    await tg("sendMessage", { chat_id: chat.id, text: st?.prefs ? `💭 What I know you want:\n${st.prefs}\n\nTo change it: /plan and tell me.` : "I don't know yet what you like. Tell me: /plan we love ... and we don't like ..." });
    return;
  }
  if (cmd === "/date") await ideasMessage(hid, chat.id);
  else if (cmd === "/events") await eventsMessage(hid, chat.id);
  else if (cmd === "/help" || cmd === "/start") await helpMessage(hid, chat.id);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const key = await internalKey();
  const isTelegram = req.headers.get("x-telegram-bot-api-secret-token") === key;
  const isInternal = req.headers.get("x-date-key") === key;
  if (!isTelegram && !isInternal) return json({ error: "not allowed" }, 401);
  let body: any = {};
  try { body = await req.json(); } catch { /* empty */ }
  try {
    const hid = await household();
    if (isTelegram) { await onUpdate(hid, body); return json({ ok: true }); }
    if (body.action === "setup") return json(await setup(hid));
    if (body.action === "test") {
      const { data: st } = await sb.from("date_settings").select("tg_chat_id").eq("household_id", hid).single();
      if (!st?.tg_chat_id) return json({ error: "no group yet" }, 400);
      return json(await tg("sendMessage", { chat_id: st.tg_chat_id, text: body.text ?? "👋 Date bot is set up. Ideas come here every Sunday at 21:00. Try /date" }));
    }
    // Setup check: adds one test event to the shared calendar and deletes it right away.
    if (body.action === "calendar_test") {
      const start = new Date(Date.now() + 7 * 86400000);
      const id = await addEvent({ summary: "Date app test (deleted right away)", start, end: new Date(start.getTime() + 3600000) });
      await removeEvent(id);
      return json({ ok: true, added_and_deleted: id });
    }
    if (body.action === "nudge_now") {
      const { data: st } = await sb.from("date_settings").select("tg_chat_id").eq("household_id", hid).single();
      if (!st?.tg_chat_id) return json({ error: "no group yet" }, 400);
      return json(await ideasMessage(hid, st.tg_chat_id));
    }
    return json(await tick(hid));
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error).message ?? e) }, 500);
  }
});
