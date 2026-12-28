// Shopping words for the chores bot: "בוט לקנות חלב, ביצים", "bot buy milk", "бот купить молоко", "/buy milk".
// Items go to the groceries app list (table groc_items). No AI is needed here, so it costs nothing.
import { sb } from "../_shared/common.ts";
import { addMods, exact, guess, norm, splitAmount } from "./match.js";

// The full item list lives in one place: the groceries site. Kept in memory while the function is warm.
const CATALOG_URL = "https://groceries-app.oomri-ein-bar.workers.dev/catalog.json";
let saved: any[] | null = null;
async function catalog(): Promise<any[]> {
  if (saved) return saved;
  try {
    const r = await fetch(CATALOG_URL, { signal: AbortSignal.timeout(4000) });
    if (r.ok) return saved = await r.json();
    console.error("catalog", r.status);
  } catch (e) { console.error("catalog", e); }
  return [];
}

const SHOW = /^(?:מה\s+(?:צריך\s+)?(?:לקנות|קונים)|רשימת\s+(?:ה)?קניות|what\s+(?:do\s+we\s+(?:need\s+to\s+)?|to\s+)buy|(?:shopping|groceries|grocery)(?:\s+list)?|что\s+(?:нужно\s+|надо\s+)?купить|список\s+покупок)\s*[?.!]*$/i;
const BUY = /^(?:(?:צריך|צריכים|צריכה|נא|need\s+to|please|нужно|надо)\s+)?(?:לקנות|תקנה|תקני|תקנו|קנה|קני|קנו|buy|купить|купи|купите)(?=[\s:,-]|$)[\s:,-]*/i;

// null = not about shopping. "" = show the list. Else the items as written.
export function buyWords(text: string): string | null {
  const t = text.trim();
  if (SHOW.test(t)) return "";
  const m = t.match(BUY);
  return m ? t.slice(m[0].length).trim() : null;
}

// "milk, 2 kg tomatoes and eggs" -> three parts. A known name with "and" inside stays whole.
export function splitItems(text: string, known: any[]): string[] {
  const is = (s: string) => !!exact(known, splitAmount(s).name);
  const out: string[] = [];
  // A comma between two digits is an amount (1,5 kg), not a new item.
  for (const part of text.split(/[\n;،]+|,(?!\d)|(?<!\d),/).map((s) => s.trim()).filter(Boolean)) {
    if (is(part)) { out.push(part); continue; }
    for (const p of part.split(/\s+(?:and|и|&|\+)\s+/i).map((s) => s.trim()).filter(Boolean)) {
      // Hebrew "and" is a letter glued to the word: "חלב וביצים". Cut only where both sides are known items.
      const w = p.split(/\s+/);
      let from = 0;
      for (let i = 1; i < w.length; i++) {
        if (w[i].length > 2 && w[i][0] === "ו" && is(w.slice(from, i).join(" ")) && [w.length, i + 1, i + 2, i + 3].some((e) => e <= w.length && is([w[i].slice(1), ...w.slice(i + 1, e)].join(" ")))) {
          out.push(w.slice(from, i).join(" "));
          w[i] = w[i].slice(1);
          from = i;
        }
      }
      out.push(w.slice(from).join(" "));
    }
  }
  // "חלב, וביצים": a comma and then the glued "and".
  return out.map((s) => !is(s) && s[0] === "ו" && is(s.slice(1)) ? s.slice(1) : s).slice(0, 40);
}

async function rows(hid: string): Promise<any[]> {
  const { data, error } = await sb.from("groc_items").select("*").eq("household_id", hid);
  if (error) throw error;
  return data ?? [];
}
const label = (x: any) => x.name + (x.mods?.length ? ` (${x.mods.join(", ")})` : "");

export async function showList(hid: string): Promise<string> {
  const [all, cat] = [await rows(hid), await catalog()];
  const on = all.filter((x) => x.on_list), aisles = [...new Set(cat.map((c) => c.aisle))];
  const place = (a: string) => aisles.includes(a) ? aisles.indexOf(a) : 999; // same order as in the app
  if (!on.length) return "🛒 Nothing to buy.";
  const groups = new Map<string, string[]>();
  for (const x of on.sort((a, b) => place(a.aisle) - place(b.aisle) || a.name.localeCompare(b.name))) groups.set(x.aisle, [...(groups.get(x.aisle) ?? []), (x.urgent ? "🏃 " : "") + label(x)]);
  // Telegram takes at most 4096 letters in a message.
  const text = `🛒 To buy (${on.length})\n` + [...groups].map(([a, l]) => `\n${a}\n${l.map((s) => "• " + s).join("\n")}`).join("\n");
  return text.length > 4000 ? text.slice(0, 3990) + "\n…" : text;
}

export async function addItems(hid: string, text: string): Promise<string> {
  const [mine, cat] = [await rows(hid), await catalog()];
  const added = new Set<any>(), had = new Set<any>(), bad: string[] = [];
  for (const part of splitItems(text, [...mine, ...cat])) {
    const { name: raw, amount } = splitAmount(part), clean = raw.slice(0, 80).trim();
    if (!norm(clean)) continue;
    const hit = exact(mine, clean), now = new Date().toISOString();
    // The catalog knows the word, but we may already have that item under its English name.
    // It also knows the kinds: "soy milk" is Milk with Soy.
    const found = hit ?? exact(cat, clean), opt = found?.opt ?? null;
    const c = hit ? null : found?.x, x = hit?.x ?? (c && mine.find((m) => norm(m.name) === norm(c.name)));
    if (x) {
      const old = x.mods ?? [], mods = addMods(x, { opt, amount }, c?.quick ?? x.quick);
      if (x.on_list && mods.join() === old.join()) { had.add(x); continue; }
      const up = x.on_list ? { mods } : { mods, on_list: true, hidden: false, added_at: now, added_by: null };
      const { error } = await sb.from("groc_items").update(up).eq("id", x.id);
      if (error) { console.error(error); bad.push(x.name); continue; }
      Object.assign(x, up);
      added.add(x);
      continue;
    }
    const g = c ?? guess(cat, clean);
    const fresh = {
      household_id: hid, name: c ? c.name : clean[0].toUpperCase() + clean.slice(1),
      name_he: c?.he ?? null, name_ru: c?.ru ?? null, aliases: c?.alt ?? [], icon: c ? null : g?.icon ?? null,
      aisle: g?.aisle ?? "Other", stores: g?.stores ?? [], uses: g?.uses ?? [], quick: g?.quick ?? [], custom: !c,
      on_list: true, mods: [opt, amount].filter(Boolean), added_at: now, added_by: null,
    };
    const { data, error } = await sb.from("groc_items").insert(fresh).select().single();
    if (error) { console.error(error); bad.push(clean); continue; }
    mine.push(data);
    added.add(data);
  }
  // Written at the end, so each item shows once with everything that is on it.
  const names = (l: Set<any>, not?: Set<any>) => [...l].filter((x) => !not?.has(x)).map(label).join(", ");
  const say = [
    added.size ? `🛒 Added: ${names(added)}` : "",
    names(had, added) ? `✔️ Already on the list: ${names(had, added)}` : "",
    bad.length ? `⚠️ Not saved, try again: ${bad.join(", ")}` : "",
  ].filter(Boolean);
  return say.join("\n") || "🤔 What to buy? Example: בוט לקנות חלב, ביצים";
}
