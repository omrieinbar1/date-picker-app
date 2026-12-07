// Place finder: web search turns a vague idea into real places with prices and Google Maps searches.
// Fills date_ideas.plan, .places, fixes .budget, and points .address at the first place.
import { sb } from "./common.ts";
import { askWeb, cleanPlaces, MODEL_RESEARCH, parseTagged } from "./claude.ts";

// One idea per call: careful research with Sonnet takes about a minute per idea,
// and Edge Functions stop after 150 s.
const BATCH = 1;
const SEARCHES = 5;

// Budget slider from the total price for both of us (ILS).
export function budgetScore(total: number): number {
  if (total <= 0) return 1;
  if (total < 100) return 2;
  if (total <= 250) return 3;
  if (total <= 400) return 4;
  return 5;
}

function prompt(home: string, ideas: any[], prefs?: string | null) {
  const list = ideas.map((i) => JSON.stringify({
    id: i.id, title: i.title, description: i.description, address: i.address ?? "at home", type: i.type_tag,
  })).join("\n");
  return `A couple who live at ${home} (Israel) go on a weekday evening date (from about 18:30).
For each date idea below, use the web_search tool (you have about ${SEARCHES} searches per idea; search in Hebrew and English, for example "best desserts Tel Aviv" or "קינוחים מומלצים תל אביב") and make it
concrete with REAL places that are open on weekday evenings. Do not answer from memory.
${prefs ? `What the couple wants (follow it):\n${prefs}\n` : ""}
Ideas:
${list}

For each idea give:
- plan: one or two short sentences in simple English: how the evening goes, in order.
- places: 1 to 4 real places (a crawl or tour needs 3-4, a single venue needs 1). For each place:
  name (keep Hebrew names as they are written, do not translate), area (street or neighborhood and city),
  what (what to order or do there, short), price_ils (rough price for BOTH people at this place, number),
  maps_query (what to type in Google Maps to find it, like "name, street, city"), link (official page or a review, or null).
  Prefer well reviewed places close to each other and close to home. For an "at home" idea give 0-2 places
  (for example where to buy what you need), or [] if nothing is needed.
- total_ils: rough total price for both people for the whole evening (number, 0 if free).
- note: anything to check, like "book ahead" or "closed on Mondays" (short, or null).

Use current prices from menus or reviews where you can. Do not invent places; if unsure, use fewer places.
Do not put citations or line breaks inside the JSON.
When done, answer with ONLY this, no other text:
<details>[{"id":0,"plan":"","places":[{"name":"","area":"","what":"","price_ils":0,"maps_query":"","link":null}],"total_ils":0,"note":null}]</details>`;
}

// Finds places for the given ideas and saves them. Returns ids done.
export async function findPlaces(hid: string, ideas: any[]) {
  const { data: st } = await sb.from("date_settings").select("home_address,prefs").eq("household_id", hid).single();
  const r = await askWeb(prompt(st?.home_address ?? "Ramat Gan", ideas, st?.prefs), SEARCHES * ideas.length, MODEL_RESEARCH, { basic: true, budgetMs: 115_000, maxTokens: 4000 });
  // No search, no trust: do not save guessed places.
  if (!r.searches) throw new Error(`web search did not run${r.errors.length ? ` (${[...new Set(r.errors)].join(", ")})` : ""}`);
  const out = parseTagged(r.text, "details");
  const done: any[] = [];
  for (const x of out) {
    const idea = ideas.find((i) => i.id === Number(x?.id));
    if (!idea) continue;
    const places = cleanPlaces(x.places);
    const total = x.total_ils != null && !isNaN(Number(x.total_ils)) ? Math.round(Number(x.total_ils)) : null;
    const note = x.note ? String(x.note).trim().slice(0, 300) : null;
    const plan = [x.plan ? String(x.plan).trim().slice(0, 600) : null, note ? `Note: ${note}` : null, total != null ? `About ${total} ₪ for both.` : null]
      .filter(Boolean).join(" ") || null;
    const upd: Record<string, unknown> = { plan, places, details_checked_at: new Date().toISOString() };
    if (total != null) upd.budget = budgetScore(total);
    // Ideas out of the house: travel is worked out to the first real place.
    if (idea.address && places.length) {
      const addr = places[0].maps_query || `${places[0].name}, ${places[0].area ?? ""}`;
      if (addr !== idea.address) Object.assign(upd, { address: addr.slice(0, 200), travel_checked_at: null });
    }
    await sb.from("date_ideas").update(upd).eq("id", idea.id);
    done.push({ id: idea.id, title: idea.title, places: places.map((p) => p.name), total });
  }
  // Ideas the answer skipped are marked too, so a batch run does not loop on them.
  const missed = ideas.filter((i) => !done.some((d) => d.id === i.id)).map((i) => i.id);
  if (missed.length) await sb.from("date_ideas").update({ details_checked_at: new Date().toISOString() }).in("id", missed);
  return { done, missed, searches: r.searches, tokens: [r.tokensIn, r.tokensOut], ...(out.length ? {} : { raw: r.text.slice(0, 800) }) };
}

// One idea, or the next batch of dateless ideas that have no places yet.
export async function findPlacesNext(hid: string, ideaId?: number) {
  let q = sb.from("date_ideas").select("id,title,description,address,type_tag").eq("household_id", hid);
  // ideaId: one idea (the "Find places" button); otherwise the next one in line.
  q = ideaId ? q.eq("id", ideaId) : q.is("details_checked_at", null).eq("kind", "evergreen").neq("status", "archived").order("id").limit(BATCH);
  const { data: ideas } = await q;
  if (!ideas?.length) return { done: [], missed: [], searches: 0, left: 0 };
  const r = await findPlaces(hid, ideas);
  const { count } = await sb.from("date_ideas").select("id", { count: "exact", head: true }).eq("household_id", hid)
    .is("details_checked_at", null).eq("kind", "evergreen").neq("status", "archived");
  return { ...r, left: count ?? 0 };
}
