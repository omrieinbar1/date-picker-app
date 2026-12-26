// Supabase Edge Function: chores-bot
// A separate Telegram bot for house chores. It lives in our home group.
//  - Free text in Hebrew / Russian / English (Claude Haiku reads it): add, done, remove, change, settings.
//  - One chores list message, kept at the bottom of the chat: on every change the old one is deleted
//    and a new one is sent (silent). Other bot messages and the messages to the bot are deleted too.
//  - Cron tick every 15 min (internal key): morning nag at nag_time, ping at a chore's due time.
//  - action "setup" (internal key): finds the group, sets the webhook and the command menu.
// Secrets: CHORES_BOT_TOKEN, ANTHROPIC_API_KEY (shared). The webhook secret is the key in chores_private.
import { addDays, CORS, household, ilToday, json, niceDate, sb, TZ } from "../_shared/common.ts";
import { addItems, buyWords, showList } from "./groceries.ts";

const TG = `https://api.telegram.org/bot${(Deno.env.get("CHORES_BOT_TOKEN") ?? "").trim()}`;
const AI_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const MODEL = "claude-haiku-5-5";
const MAX_BUTTONS = 40;

const HELP = `🧹 <b>Chores bot</b>

Talk to me in any language. I write the chores in English, so the list stays easy to read. If I am not sure, I ask. Fix any chore: בוט תקן את 2 ל-wash the dishes
3 ways:
• Tap <b>➕ Add chore</b> under the list and write.
• Reply to the list message.
• Start with "בוט" / "бот" / "bot", or tag me.

Examples:
• לשטוף רצפה עד שישי, עומרי
• вынести мусор каждый вторник
• סיימתי 3   /   готово 2
• תמחק את 4
• שים תזכורות ל-2 כל יום בשעות 18 ו-19
• תזכיר כל בוקר ב-7:30   /   no morning reminder

Tap ✅ on the list when a chore is done.
Every morning I post the list and tag who has chores today.

🛒 <b>Shopping</b> (goes to the groceries app)
• בוט לקנות חלב, 2 קילו עגבניות
• бот купить молоко и яйца
• bot buy milk, eggs
• /buy – what is on the shopping list

/list – show the list   /help – this message`;

// ---------- small helpers ----------

async function tg(method: string, body: unknown) {
  const r = await fetch(`${TG}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({ ok: false, description: "bad json" }));
  if (!j.ok && method !== "deleteMessage") console.error(method, j.description);
  return j;
}

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

// Israel time now as "HH:MM".
function ilHM(now = new Date()): string {
  return now.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}
const DAY_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function addMonths(d: string, n: number): string {
  const [y, m, day] = d.split("-").map(Number);
  const x = new Date(Date.UTC(y, m - 1 + n, 1, 12));
  const last = new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth() + 1, 0, 12)).getUTCDate();
  x.setUTCDate(Math.min(day, last));
  return x.toISOString().slice(0, 10);
}
function step(d: string, every: number, unit: string): string {
  if (unit === "day") return addDays(d, every);
  if (unit === "week") return addDays(d, every * 7);
  return addMonths(d, every);
}
// Next due day of a repeating chore after it is done: one step on, and never today or earlier.
function nextDue(c: any): string {
  const today = ilToday();
  let d = step(c.due_on ?? today, c.repeat_every, c.repeat_unit);
  for (let i = 0; d <= today && i < 1000; i++) d = step(d, c.repeat_every, c.repeat_unit);
  return d;
}
function repeatText(c: any): string {
  if (!c.repeat_every || !c.repeat_unit) return "";
  const u = c.repeat_unit;
  if (c.repeat_every === 1) return u === "day" ? "🔁 daily" : u === "week" ? "🔁 weekly" : "🔁 monthly";
  return `🔁 every ${c.repeat_every} ${u}s`;
}

let botMe: { id: number; username: string } | null = null;
async function me() {
  if (!botMe) { const j = await tg("getMe", {}); botMe = { id: j.result?.id, username: j.result?.username ?? "" }; }
  return botMe;
}

let hookKey: string | null = null;
async function key(): Promise<string> {
  if (hookKey) return hookKey;
  const { data } = await sb.from("chores_private").select("v").eq("k", "hook").single();
  hookKey = data?.v ?? "";
  return hookKey!;
}

async function settings(hid: string) {
  const { data } = await sb.from("chores_settings").select("*").eq("household_id", hid).maybeSingle();
  if (data) return data;
  const { data: made } = await sb.from("chores_settings").insert({ household_id: hid }).select("*").single();
  return made;
}
const saveSettings = (hid: string, v: object) => sb.from("chores_settings").update(v).eq("household_id", hid);

// Remember who is in the group (name + Telegram id), so the bot can tag them.
async function person(hid: string, from: any): Promise<string> {
  const name = String(from?.first_name ?? "Someone").trim() || "Someone";
  if (from?.id && !from.is_bot) {
    await sb.from("chores_people").upsert({ household_id: hid, tg_user_id: from.id, name }, { onConflict: "household_id,tg_user_id" });
  }
  return name;
}

async function addJunk(hid: string, ...ids: (number | undefined)[]) {
  const st = await settings(hid);
  const add = ids.filter((x): x is number => !!x);
  if (add.length) await saveSettings(hid, { junk_ids: [...(st.junk_ids ?? []), ...add].slice(-50) });
}

async function openChores(hid: string) {
  const { data } = await sb.from("chores").select("*").eq("household_id", hid).eq("status", "open")
    .order("id");
  const list: any[] = data ?? [];
  if (list.length) {
    const { data: rem } = await sb.from("chores_reminders").select("*").eq("household_id", hid).in("chore_id", list.map((c) => c.id));
    for (const c of list) c.reminders = (rem ?? []).filter((r: any) => r.chore_id === c.id);
  }
  return list;
}

const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
// "🔔 18:00, 19:00" (+ the weekdays when not every day).
function remindText(c: any): string {
  const rs: any[] = c.reminders ?? [];
  if (!rs.length) return "";
  const times = [...new Set(rs.map((r) => String(r.at).slice(0, 5)))].sort();
  const days = [...new Set(rs.flatMap((r) => r.days ?? []))].sort((a: any, b: any) => a - b);
  const every = rs.some((r) => !r.days);
  return `🔔 ${times.join(", ")}${every || !days.length ? "" : " " + days.map((d: any) => DAY_SHORT[d]).join("/")}`;
}

// ---------- the list message ----------

function chorLine(n: number, c: any, today: string): string {
  const bits: string[] = [];
  if (c.assignee) bits.push(`👤 ${esc(c.assignee)}`);
  if (c.due_on && c.due_on < today) bits.push(`⚠️ late (${niceDate(c.due_on)})`);
  else if (c.due_on === today) bits.push("📅 today");
  else if (c.due_on) bits.push(`📅 ${niceDate(c.due_on)}`);
  // The due hour only shows on the due day, and not when a reminder has the same hour.
  const rHours = new Set((c.reminders ?? []).map((r: any) => String(r.at).slice(0, 5)));
  if (c.due_time && c.due_on === today && !rHours.has(String(c.due_time).slice(0, 5))) bits.push(`⏰ ${String(c.due_time).slice(0, 5)}`);
  const r = repeatText(c);
  if (r) bits.push(r);
  const rm = remindText(c);
  if (rm) bits.push(rm);
  return `${n}. ${esc(c.title)}${c.title_ok === false ? " ❓" : ""}${bits.length ? `  <i>${bits.join(" · ")}</i>` : ""}`;
}

async function boardContent(hid: string, header?: string) {
  const st = await settings(hid);
  const list = await openChores(hid);
  const today = ilToday();
  const parts: string[] = [];
  if (header) parts.push(header, "");
  parts.push(`🧹 <b>Chores</b> (${list.length})`, "");
  // One list, in the order the chores were added (new ones go to the end).
  const ordered: any[] = [];
  for (const c of list) { ordered.push(c); parts.push(chorLine(ordered.length, c, today)); }
  if (!list.length) parts.push("Nothing to do 🎉");
  if (st.last_action) parts.push("", esc(st.last_action));
  parts.push("", "<i>➕ to add · ✅ when done · or reply to this message</i>");

  const kb: any[][] = [];
  const btns = ordered.slice(0, MAX_BUTTONS).map((c, i) => ({ text: `✅ ${i + 1}`, callback_data: `d:${c.id}` }));
  for (let i = 0; i < btns.length; i += 5) kb.push(btns.slice(i, i + 5));
  const last = [{ text: "➕ Add chore", callback_data: "a" }];
  if (st.last_done_id) last.push({ text: "↩️ Undo", callback_data: `u:${st.last_done_id}` });
  kb.push(last);
  return { st, text: parts.join("\n"), kb, ordered };
}

// Send a fresh list at the bottom of the chat, delete the old list and the other bot messages.
// loud = with a sound (morning nag, due pings). Otherwise silent.
async function repost(hid: string, opts: { header?: string; loud?: boolean } = {}) {
  const { st, text, kb } = await boardContent(hid, opts.header);
  if (!st.tg_chat_id) return null;
  const sent = await tg("sendMessage", {
    chat_id: st.tg_chat_id, text, parse_mode: "HTML", disable_notification: !opts.loud,
    link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: kb },
  });
  if (!sent.ok) return sent;
  const old = [st.board_msg_id, ...(st.junk_ids ?? [])].filter(Boolean);
  await saveSettings(hid, { board_msg_id: sent.result.message_id, board_at: new Date().toISOString(), junk_ids: [] });
  for (const id of old) await tg("deleteMessage", { chat_id: st.tg_chat_id, message_id: id });
  return sent;
}

// Update the list where it is (after a button tap). Falls back to a new list.
async function refreshInPlace(hid: string) {
  const { st, text, kb } = await boardContent(hid);
  if (!st.board_msg_id) return repost(hid);
  const r = await tg("editMessageText", {
    chat_id: st.tg_chat_id, message_id: st.board_msg_id, text, parse_mode: "HTML",
    link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: kb },
  });
  if (!r.ok && !String(r.description).includes("not modified")) return repost(hid);
  return r;
}

// Tag people (Telegram mention) in the morning / ping header.
async function tagFor(hid: string, name: string | null): Promise<string> {
  if (!name) return "anyone";
  const { data } = await sb.from("chores_people").select("name,tg_user_id").eq("household_id", hid);
  const p = (data ?? []).find((x: any) => x.name.toLowerCase() === name.toLowerCase() && x.tg_user_id);
  return p ? `<a href="tg://user?id=${p.tg_user_id}">${esc(name)}</a>` : esc(name);
}

// ---------- chore actions ----------

async function markDone(hid: string, c: any, by: string) {
  await sb.from("chores").update({ status: "done", done_by: by, done_at: new Date().toISOString() }).eq("id", c.id);
  let extra = "";
  if (c.repeat_every && c.repeat_unit) {
    const due = nextDue(c);
    const { data: made } = await sb.from("chores").insert({
      household_id: hid, title: c.title, assignee: c.assignee, due_on: due, due_time: c.due_time,
      repeat_every: c.repeat_every, repeat_unit: c.repeat_unit, created_by: `repeat:${c.id}`,
    }).select("id").single();
    // The reminders move to the next round of the chore.
    if (made && (c.reminders ?? []).length) {
      await sb.from("chores_reminders").insert(c.reminders.map((r: any) => ({
        household_id: hid, chore_id: made.id, at: r.at, days: r.days, last_sent: null,
      })));
    }
    extra = ` (next: ${niceDate(due)})`;
  }
  return `✅ ${by}: ${c.title}${extra}`;
}

async function undoDone(hid: string, id: number) {
  const { data: c } = await sb.from("chores").select("*").eq("id", id).eq("household_id", hid).single();
  if (!c || c.status !== "done") return null;
  await sb.from("chores").update({ status: "open", done_by: null, done_at: null }).eq("id", id);
  await sb.from("chores").delete().eq("household_id", hid).eq("created_by", `repeat:${id}`).eq("status", "open");
  return `↩️ Back on the list: ${c.title}`;
}

// ---------- Claude Haiku: read the free text ----------

const SYSTEM = `You read messages to a family chores bot in a Telegram group. Messages are in Hebrew, Russian or English, often short and with typos.
Reply with ONE JSON object only, no other text:
{"action":"add"|"done"|"delete"|"edit"|"remind"|"settings"|"list"|"help"|"unknown",
 "chores":[{"title":string,"title_orig":string,"unsure":boolean,"assignee":string|null,"due_on":"YYYY-MM-DD"|null,"due_time":"HH:MM"|null,"repeat_every":number|null,"repeat_unit":"day"|"week"|"month"|null}],
 "nums":[number],
 "changes":{"title":string|null,"assignee":string|null,"due_on":"YYYY-MM-DD"|null,"due_time":"HH:MM"|null,"repeat_every":number|null,"repeat_unit":"day"|"week"|"month"|null,"clear_due":boolean,"clear_assignee":boolean,"clear_repeat":boolean},
 "reminders":{"times":["HH:MM"],"days":"every"|[number],"clear":boolean},
 "nag_time":"HH:MM"|"off"|null,
 "follow":"always"|"change"|null}
Rules:
- add: one item per chore (a message can hold several). title = the chore itself, short, ALWAYS in plain English (translate it from Hebrew or Russian; if it is already English keep it). title_orig = the chore in the words the user wrote. unsure = true only if you are not confident of the English translation (slang, a name of a thing you do not know, two possible meanings). Leave out dates, times, names and words like "add", "תוסיף", "добавь", "בוט", "бот".
- assignee: the person who must do it. Use a name from "people" when it means the same person (Omri = עומרי = Омри). "me" / "אני" / "я" / "my" = sender. Unknown names: keep as written. Nobody named = null.
- due_on: "today/היום/сегодня" = today, "tomorrow/מחר/завтра" = today+1. A weekday name ("עד שישי", "в пятницу") = the next such day (today if today is that day). "this week/השבוע" = the coming Saturday. No date = null.
- repeat: "every day/כל יום/каждый день" = 1 day; "every week/כל שבוע/каждую неделю" = 1 week; "every Tuesday" = 1 week and due_on the next Tuesday; "every 2 weeks" = 2 week; "every month/כל חודש" = 1 month. A repeating chore with no date gets due_on today.
- done / delete / edit: "nums" are the chore numbers on the list ("סיימתי 3", "готово 2", "done 1 and 4"). If no number, match by the title words against "open" (title is English, title_orig is the original wording) and give its num. done = finished ("עשיתי", "סיימתי", "готово", "сделал"). delete = remove, cancel, not needed ("תמחק", "удали", "בטל").
- edit: one num, and only the fields that change. Others null, clear_* false. A new title (a correction like "בוט תקן את 2 ל-wash the dishes" or "assign" / rename) is ALWAYS English: translate it. Assigning ("assign 2 to me", "תן את 2 לעומרי") = changes.assignee.
- remind: reminders on ONE chore ("nums" has its number). times = the hours to remind ("שים תזכורות ל2 כל יום בשעות 18 ו-19" = chore 2, times ["18:00","19:00"], days "every"; "напоминай про 3 в 8, 14 и 20" = ["08:00","14:00","20:00"]). days: "every" for every day / not said; or an array of weekdays, 0 = Sunday ... 6 = Saturday ("ביום ראשון ורביעי" = [0,3]; "по вторникам и пятницам" = [2,5]). New reminders REPLACE the old ones of that chore. clear = true for "remove the reminders / בטל תזכורות / убери напоминания" (then times is []).
- settings: morning reminder time ("תזכיר כל בוקר ב-7:30" = "07:30"; "no morning reminder / בלי תזכורת בוקר / не напоминай утром" = "off"). follow "always" = keep the list always at the bottom after every message; "change" = only when chores change.
- list = show the list. help = how to use the bot. Anything else (chat, a question, not about chores) = unknown.
Today, the time now, the sender, the people and the open chores are given in the input.`;

async function parse(text: string, ctx: object): Promise<any | null> {
  if (!AI_KEY) return null;
  let r: Response;
  try {
    r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", signal: AbortSignal.timeout(45_000),
      headers: { "content-type": "application/json", "x-api-key": AI_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: MODEL, max_tokens: 1500, system: SYSTEM,
        messages: [{ role: "user", content: JSON.stringify(ctx) + "\n\nMESSAGE:\n" + text }] }),
    });
  } catch (e) { console.error("AI timeout or network error", e); return null; }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { console.error("AI error", JSON.stringify(j)); return null; }
  const raw = (j.content ?? []).map((c: any) => c.text ?? "").join("");
  const a = raw.indexOf("{"), b = raw.lastIndexOf("}");
  try { return a >= 0 && b > a ? JSON.parse(raw.slice(a, b + 1)) : null; } catch { return null; }
}

// A correction written in any language -> English title (+ the original words).
async function translate(text: string): Promise<{ title: string; orig: string } | null> {
  if (!AI_KEY) return null;
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", signal: AbortSignal.timeout(30_000),
      headers: { "content-type": "application/json", "x-api-key": AI_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: MODEL, max_tokens: 200,
        system: 'Translate this household chore into short plain English (keep it if it is already English). Reply with ONE JSON object only: {"title":string,"orig":string}. orig = the text as written.',
        messages: [{ role: "user", content: text }] }),
    });
    const j = await r.json();
    const raw = (j.content ?? []).map((c: any) => c.text ?? "").join("");
    const o = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    return o?.title ? { title: String(o.title).slice(0, 200), orig: String(o.orig ?? text).slice(0, 200) } : null;
  } catch (e) { console.error("translate failed", e); return null; }
}

const isDate = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
const isHM = (s: unknown) => typeof s === "string" && /^\d{1,2}:\d{2}$/.test(s);
const UNITS = ["day", "week", "month"];
function cleanChore(c: any) {
  const every = Number(c?.repeat_every);
  const rep = UNITS.includes(c?.repeat_unit) && every >= 1 && every <= 365;
  return {
    title: String(c?.title ?? "").trim().slice(0, 200),
    title_orig: c?.title_orig ? String(c.title_orig).trim().slice(0, 200) : null,
    title_ok: c?.unsure === true ? false : true,
    assignee: c?.assignee ? String(c.assignee).trim().slice(0, 40) : null,
    due_on: isDate(c?.due_on) ? c.due_on : (rep ? ilToday() : null),
    due_time: isHM(c?.due_time) ? c.due_time : null,
    repeat_every: rep ? Math.round(every) : null,
    repeat_unit: rep ? c.repeat_unit : null,
  };
}

// Handle one message meant for the bot. Returns the "last action" line, or null if not understood.
async function handleText(hid: string, text: string, from: any): Promise<string | null | "help"> {
  const by = await person(hid, from);
  const { ordered } = await boardContent(hid);
  const { data: people } = await sb.from("chores_people").select("name").eq("household_id", hid);
  const st = await settings(hid);
  const today = ilToday();
  const ctx = {
    today, weekday: DAY_LONG[new Date(today + "T12:00:00Z").getUTCDay()], now: ilHM(), sender: by,
    people: (people ?? []).map((p: any) => p.name),
    open: ordered.map((c, i) => ({ num: i + 1, title: c.title, title_orig: c.title_orig ?? null, assignee: c.assignee, due_on: c.due_on, repeat: repeatText(c) || null })),
    settings: { morning_reminder: st.nag_time ? String(st.nag_time).slice(0, 5) : "off" },
  };
  const p = await parse(text, ctx);
  if (!p) return null;
  const pick = (nums: unknown) => (Array.isArray(nums) ? nums : []).map((n) => ordered[Number(n) - 1]).filter(Boolean);

  switch (p.action) {
    case "add": {
      const rows = (p.chores ?? []).map(cleanChore).filter((c: any) => c.title);
      if (!rows.length) return null;
      const now = ilHM();
      const { data: made } = await sb.from("chores").insert(rows.map((c: any) => ({
        ...c, household_id: hid, created_by: by,
        // A due time that already passed today gets no ping.
        pinged_at: c.due_on === today && c.due_time && c.due_time.padStart(5, "0") <= now ? new Date().toISOString() : null,
      }))).select("id,title,title_orig,title_ok");
      // Not sure about the English? Ask. The question stays until someone answers it.
      for (const m of (made ?? []).filter((x: any) => x.title_ok === false)) {
        const st2 = await settings(hid);
        const q = await tg("sendMessage", {
          chat_id: st2.tg_chat_id, parse_mode: "HTML",
          text: `❓ ${m.title_orig ? `“${esc(m.title_orig)}” → ` : ""}<b>${esc(m.title)}</b>\nTranslation OK? Tap 👍.\nWrong? <b>Reply to this message</b> with the right words.`,
          reply_markup: { inline_keyboard: [[{ text: "👍 OK", callback_data: `t:${m.id}` }]] },
        });
        if (q.ok) await sb.from("chores").update({ ask_msg_id: q.result.message_id }).eq("id", m.id);
      }
      return `➕ ${by} added: ${rows.map((c: any) => c.title).join(", ")}`;
    }
    case "done": {
      const list = pick(p.nums);
      if (!list.length) return null;
      const lines: string[] = [];
      for (const c of list) lines.push(await markDone(hid, c, by));
      await saveSettings(hid, { last_done_id: list[list.length - 1].id });
      return lines.join("\n");
    }
    case "delete": {
      const list = pick(p.nums);
      if (!list.length) return null;
      await sb.from("chores").update({ status: "deleted" }).in("id", list.map((c) => c.id));
      return `🗑 ${by} removed: ${list.map((c) => c.title).join(", ")}`;
    }
    case "edit": {
      const [c] = pick(p.nums);
      const ch = p.changes ?? {};
      if (!c) return null;
      const up: any = {};
      if (ch.title) { up.title = String(ch.title).slice(0, 200); up.title_ok = true; up.ask_msg_id = null; }
      if (ch.assignee) up.assignee = String(ch.assignee).slice(0, 40);
      if (ch.clear_assignee) up.assignee = null;
      if (isDate(ch.due_on)) { up.due_on = ch.due_on; up.pinged_at = null; }
      if (isHM(ch.due_time)) { up.due_time = ch.due_time; up.pinged_at = null; }
      if (ch.clear_due) { up.due_on = null; up.due_time = null; }
      if (UNITS.includes(ch.repeat_unit) && Number(ch.repeat_every) >= 1) {
        up.repeat_every = Math.round(Number(ch.repeat_every)); up.repeat_unit = ch.repeat_unit;
        if (!c.due_on && !up.due_on) up.due_on = today;
      }
      if (ch.clear_repeat) { up.repeat_every = null; up.repeat_unit = null; }
      if (!Object.keys(up).length) return null;
      await sb.from("chores").update(up).eq("id", c.id);
      return `✏️ ${by} changed: ${up.title ?? c.title}`;
    }
    case "remind": {
      const [c] = pick(p.nums);
      if (!c) return null;
      const r = p.reminders ?? {};
      if (r.clear) {
        await sb.from("chores_reminders").delete().eq("chore_id", c.id);
        return `🔕 ${by} removed the reminders: ${c.title}`;
      }
      const times: string[] = [...new Set((Array.isArray(r.times) ? r.times : []).filter(isHM).map((t: string) => t.padStart(5, "0")))] as string[];
      if (!times.length) return null;
      const days = Array.isArray(r.days) ? [...new Set(r.days.map(Number).filter((d: number) => Number.isInteger(d) && d >= 0 && d <= 6))] : [];
      const now = ilHM();
      await sb.from("chores_reminders").delete().eq("chore_id", c.id);
      await sb.from("chores_reminders").insert(times.map((at) => ({
        household_id: hid, chore_id: c.id, at, days: days.length ? days : null,
        // A time that already passed today is skipped for today.
        last_sent: at <= now ? today : null,
      })));
      return `🔔 ${by} set reminders: ${c.title} · ${times.join(", ")}${days.length ? " · " + days.map((d: any) => DAY_SHORT[d]).join("/") : " · every day"}`;
    }
    case "settings": {
      const up: any = {};
      if (p.nag_time === "off") up.nag_time = null;
      else if (isHM(p.nag_time)) { up.nag_time = p.nag_time; if (p.nag_time.padStart(5, "0") > ilHM()) up.last_nag = null; }
      if (p.follow === "always" || p.follow === "change") up.follow = p.follow;
      if (!Object.keys(up).length) return null;
      await saveSettings(hid, up);
      const bits: string[] = [];
      if ("nag_time" in up) bits.push(up.nag_time ? `morning list at ${up.nag_time}` : "no morning list");
      if (up.follow) bits.push(up.follow === "always" ? "list always at the bottom" : "list moves down only on changes");
      return `⚙️ ${bits.join(", ")}`;
    }
    case "list": return "";
    case "help": return "help";
    default: return null;
  }
}

// Is this message meant for the bot? Returns the text without the "bot" word / tag, or null.
function forBot(msg: any, bot: { id: number; username: string }, junk: number[]): string | null {
  const text: string = msg.text ?? msg.caption ?? "";
  if (!text.trim()) return null;
  const reply = msg.reply_to_message;
  const tag = bot.username ? new RegExp(`@${bot.username}\\b`, "i") : null;
  if (tag && tag.test(text)) return text.replace(tag, "").trim();
  const kw = text.match(/^\s*(בוט|бот|bot)(?=[\s,.:!-]|$)[\s,.:!-]*/i);
  if (kw) return text.slice(kw[0].length).trim();
  if (reply && (reply.from?.id === bot.id || junk.includes(reply.message_id))) return text.trim();
  return null;
}

// Shopping: answer their message. Both are deleted with the next chores list, like all our messages.
async function shopping(hid: string, msg: any, items: string) {
  let text: string;
  try { text = items ? await addItems(hid, items) : await showList(hid); }
  catch (e) { console.error(e); text = "⚠️ The shopping list did not answer. Try again."; }
  const r = await tg("sendMessage", { chat_id: msg.chat.id, reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true }, text });
  await addJunk(hid, r.result?.message_id, msg.message_id);
}

async function onUpdate(hid: string, up: any) {
  const st = await settings(hid);
  const msg = up.message;
  const chat = msg?.chat ?? up.my_chat_member?.chat ?? up.callback_query?.message?.chat;
  if (!chat) return;

  // The group became a supergroup (new id).
  if (msg?.migrate_to_chat_id && chat.id === st.tg_chat_id) {
    await saveSettings(hid, { tg_chat_id: msg.migrate_to_chat_id, board_msg_id: null, junk_ids: [] });
    return;
  }
  // The first group that adds the bot becomes our home group. Other chats are ignored.
  if (!st.tg_chat_id && (chat.type === "group" || chat.type === "supergroup")) {
    await saveSettings(hid, { tg_chat_id: chat.id });
    st.tg_chat_id = chat.id;
    const hi = await tg("sendMessage", { chat_id: chat.id, text: HELP, parse_mode: "HTML" });
    await addJunk(hid, hi.result?.message_id);
    await repost(hid);
    return;
  }
  if (chat.id !== st.tg_chat_id) {
    if (msg && chat.type === "private") await tg("sendMessage", { chat_id: chat.id, text: "Hi! I work in the home group only. Add me there as admin." });
    return;
  }

  // Buttons on the list.
  if (up.callback_query) {
    const q = up.callback_query;
    const by = await person(hid, q.from);
    const [kind, a] = String(q.data ?? "").split(":");
    let answer = "";
    if (kind === "d") {
      const { data: c } = await sb.from("chores").select("*").eq("id", Number(a)).eq("household_id", hid).single();
      if (c && c.status === "open") {
        const line = await markDone(hid, c, by);
        await saveSettings(hid, { last_action: line, last_done_id: c.id });
        answer = "Done ✓";
      } else answer = "Already done";
      await refreshInPlace(hid);
    } else if (kind === "u") {
      const line = await undoDone(hid, Number(a));
      await saveSettings(hid, { last_action: line ?? st.last_action, last_done_id: null });
      answer = line ? "Undone" : "Nothing to undo";
      await refreshInPlace(hid);
    } else if (kind === "t") {
      await sb.from("chores").update({ title_ok: true, ask_msg_id: null }).eq("id", Number(a)).eq("household_id", hid);
      await tg("deleteMessage", { chat_id: chat.id, message_id: q.message?.message_id });
      answer = "Saved ✓";
      await refreshInPlace(hid);
    } else if (kind === "a") {
      const ask = await tg("sendMessage", {
        chat_id: chat.id, text: `✍️ ${esc(by)}, write the chore (any language). Example: לשטוף רצפה עד שישי, עומרי`,
        reply_markup: { force_reply: true, input_field_placeholder: "What needs doing?" },
      });
      await addJunk(hid, ask.result?.message_id);
    }
    await tg("answerCallbackQuery", { callback_query_id: q.id, text: answer });
    return;
  }

  if (!msg || msg.from?.is_bot) return;
  const text: string = msg.text ?? "";
  const bot = await me();

  // Commands.
  const cmd = text.startsWith("/") ? text.split(/[\s@]/)[0].toLowerCase() : "";
  if (cmd) {
    const target = text.split(/\s/)[0].split("@")[1];
    if (target && bot.username && target.toLowerCase() !== bot.username.toLowerCase()) return;
    if (cmd === "/help" || cmd === "/start") {
      const h = await tg("sendMessage", { chat_id: chat.id, text: HELP, parse_mode: "HTML" });
      await addJunk(hid, h.result?.message_id, msg.message_id);
      return;
    }
    if (cmd === "/buy") { await shopping(hid, msg, text.replace(/^\S+\s*/, "").trim()); return; }
    if (cmd === "/list") { await addJunk(hid, msg.message_id); await repost(hid); return; }
  }

  // A reply to a "is that translation right?" question = the correction.
  const rid = msg.reply_to_message?.message_id;
  if (rid && text.trim() && !cmd) {
    const { data: qc } = await sb.from("chores").select("*").eq("household_id", hid).eq("ask_msg_id", rid).eq("status", "open").maybeSingle();
    if (qc) {
      const by = await person(hid, msg.from);
      const t = await translate(text.trim());
      if (!t) {
        const r = await tg("sendMessage", { chat_id: chat.id, reply_parameters: { message_id: msg.message_id }, text: "🤔 I could not read that. Try again." });
        await addJunk(hid, r.result?.message_id);
        return;
      }
      await sb.from("chores").update({ title: t.title, title_orig: t.orig, title_ok: true, ask_msg_id: null }).eq("id", qc.id);
      await saveSettings(hid, { last_action: `✏️ ${by} fixed: ${t.title}` });
      await tg("deleteMessage", { chat_id: chat.id, message_id: rid });
      await tg("deleteMessage", { chat_id: chat.id, message_id: msg.message_id });
      await repost(hid);
      return;
    }
  }

  const ask = forBot(msg, bot, st.junk_ids ?? []);
  if (ask === null) {
    // Normal family chat: nothing is saved. If "always at the bottom" is on, move the list down.
    if (st.follow === "always" && st.board_msg_id) await repost(hid);
    return;
  }
  if (!ask) { await addJunk(hid, msg.message_id); await repost(hid); return; }

  const buy = buyWords(ask);
  if (buy !== null) { await shopping(hid, msg, buy); return; }

  const line = await handleText(hid, ask, msg.from);
  if (line === "help") {
    const h = await tg("sendMessage", { chat_id: chat.id, text: HELP, parse_mode: "HTML" });
    await addJunk(hid, h.result?.message_id, msg.message_id);
    return;
  }
  if (line === null) {
    // Not understood: keep their message, answer it. The answer is deleted with the next list.
    const r = await tg("sendMessage", {
      chat_id: chat.id, reply_parameters: { message_id: msg.message_id },
      text: "🤔 I did not get that. Try: \"לשטוף כלים מחר\" or \"готово 2\". /help",
    });
    await addJunk(hid, r.result?.message_id);
    return;
  }
  if (line) await saveSettings(hid, { last_action: line });
  // Clean up: their message goes, the new list comes at the bottom.
  const del = await tg("deleteMessage", { chat_id: chat.id, message_id: msg.message_id });
  if (!del.ok) await saveSettings(hid, { last_action: `${line}\n(Make me admin with "Delete messages" so I can keep the chat clean.)` });
  await repost(hid);
}

// ---------- cron tick (every 15 min) ----------

async function tick(hid: string) {
  const st = await settings(hid);
  if (!st.tg_chat_id) return { skipped: "no group yet" };
  const today = ilToday();
  const now = ilHM();
  const done: string[] = [];

  // Everything that needs a ping in this tick goes into ONE new list message.
  const headers: string[] = [];
  let loud = false;

  // Morning list, once a day, at nag_time (or up to 2 hours later if a tick was missed).
  const nag = st.nag_time ? String(st.nag_time).slice(0, 5) : null;
  if (nag && st.last_nag !== today && now >= nag && now < addHM(nag, 120)) {
    await saveSettings(hid, { last_nag: today });
    const list = (await openChores(hid)).filter((c: any) => c.due_on && c.due_on <= today);
    const count = new Map<string | null, number>();
    for (const c of list) count.set(c.assignee ?? null, (count.get(c.assignee ?? null) ?? 0) + 1);
    const who: string[] = [];
    for (const [name, n] of count) who.push(`${await tagFor(hid, name)}: ${n}`);
    headers.push(list.length ? `☀️ <b>Good morning!</b> Today: ${who.join(" · ")}` : "☀️ <b>Good morning!</b> Nothing due today 🎉");
    if (list.length) loud = true;
    done.push("morning");
  }

  // Ping for chores with a due time today.
  const { data: due } = await sb.from("chores").select("*").eq("household_id", hid).eq("status", "open")
    .eq("due_on", today).not("due_time", "is", null).is("pinged_at", null);
  const now5 = now.padStart(5, "0");
  const ping = (due ?? []).filter((c: any) => String(c.due_time).slice(0, 5) <= now5);
  const pinged = new Set<number>();
  if (ping.length) {
    await sb.from("chores").update({ pinged_at: new Date().toISOString() }).in("id", ping.map((c: any) => c.id));
    for (const c of ping) { pinged.add(c.id); headers.push(`⏰ <b>Now:</b> ${esc(c.title)} (${await tagFor(hid, c.assignee)})`); }
    loud = true;
    done.push(`ping ${ping.length}`);
  }

  // Reminders set on chores (several times a day, every day or chosen weekdays), until the chore is done.
  const dow = new Date(today + "T12:00:00Z").getUTCDay();
  const { data: rems } = await sb.from("chores_reminders").select("*,chores!inner(id,title,assignee,status)")
    .eq("household_id", hid).eq("chores.status", "open");
  const rdue = (rems ?? []).filter((r: any) => {
    const at = String(r.at).slice(0, 5);
    return r.last_sent !== today && (!r.days || r.days.includes(dow)) && at <= now5 && now5 < addHM(at, 120);
  });
  if (rdue.length) {
    await sb.from("chores_reminders").update({ last_sent: today }).in("id", rdue.map((r: any) => r.id));
    const seen = new Set<number>();
    for (const r of rdue) {
      const c = r.chores;
      if (seen.has(c.id) || pinged.has(c.id)) continue;
      seen.add(c.id);
      headers.push(`🔔 <b>Reminder:</b> ${esc(c.title)} (${await tagFor(hid, c.assignee)})`);
    }
    if (seen.size) loud = true;
    done.push(`reminders ${rdue.length}`);
  }

  if (headers.length) await repost(hid, { header: headers.join("\n"), loud });

  // Telegram lets a bot delete its messages only for 48 hours. Send a fresh list before that.
  if (!done.length && st.board_msg_id && st.board_at && Date.now() - new Date(st.board_at).getTime() > 40 * 3600_000) {
    await repost(hid);
    done.push("refresh");
  }
  return { done };
}
function addHM(hm: string, min: number): string {
  const [h, m] = hm.split(":").map(Number);
  const t = Math.min(h * 60 + m + min, 23 * 60 + 59);
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}

// ---------- setup ----------

async function setup(hid: string) {
  const st = await settings(hid);
  const bot = await me();
  let chat = st.tg_chat_id;
  if (!chat) {
    await tg("deleteWebhook", { drop_pending_updates: false });
    const u = await tg("getUpdates", { allowed_updates: ["message", "my_chat_member", "callback_query"] });
    for (const x of u.result ?? []) {
      const c = x.message?.chat ?? x.my_chat_member?.chat;
      if (c && (c.type === "group" || c.type === "supergroup")) chat = c.id;
    }
    if (chat) await saveSettings(hid, { tg_chat_id: chat });
  }
  const hook = await tg("setWebhook", {
    url: `${Deno.env.get("SUPABASE_URL")}/functions/v1/chores-bot`,
    secret_token: await key(),
    allowed_updates: ["message", "callback_query", "my_chat_member"],
  });
  await tg("setMyCommands", { commands: [
    { command: "list", description: "Show the chores list" },
    { command: "buy", description: "Shopping list, or /buy milk, eggs" },
    { command: "help", description: "How the chores bot works" },
  ] });
  const admin = chat ? await tg("getChatMember", { chat_id: chat, user_id: bot.id }) : null;
  if (chat && !st.board_msg_id) await repost(hid);
  return { bot: bot.username, chat, webhook: hook.ok, bot_status: admin?.result?.status ?? null, can_delete: admin?.result?.can_delete_messages ?? null };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const k = await key();
  const isTelegram = !!k && req.headers.get("x-telegram-bot-api-secret-token") === k;
  const isInternal = !!k && req.headers.get("x-chores-key") === k;
  if (!isTelegram && !isInternal) return json({ error: "not allowed" }, 401);
  let body: any = {};
  try { body = await req.json(); } catch { /* empty */ }
  try {
    const hid = await household();
    if (isTelegram) { await onUpdate(hid, body); return json({ ok: true }); }
    if (body.action === "setup") return json(await setup(hid));
    if (body.action === "list") return json(await repost(hid));
    return json(await tick(hid));
  } catch (e) {
    console.error(e);
    // Telegram must get 200, or it sends the same update again and again.
    return json({ error: String((e as Error).message ?? e) }, isTelegram ? 200 : 500);
  }
});
