// One Claude run with web search (used by the weekly scan and the place finder).
// Continues on pause_turn. Falls back to the basic search tool if the new one is refused.
// Secret: ANTHROPIC_API_KEY (shared with the budget bot).
import Anthropic from "npm:@anthropic-ai/sdk@1.8.0";

export const MODEL = "claude-haiku-5-5";
// The place finder needs careful research (real names, real prices), so it uses a stronger model.
export const MODEL_RESEARCH = "claude-sonnet-5-5";
const anthropic = new Anthropic({ apiKey: Deno.env.get("ANTHROPIC_API_KEY") });

// Edge Functions are stopped after 150 s, so a run has a time limit (budgetMs) and stops cleanly before that.
// basic: use the plain search tool (faster than the new one with dynamic filtering).
export async function askWeb(
  text: string, maxSearches = 8, model = MODEL, opts: { basic?: boolean; budgetMs?: number; maxTokens?: number } = {},
): Promise<{ text: string; searches: number; errors: string[]; tokensIn: number; tokensOut: number }> {
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: text }];
  let toolType = opts.basic ? "web_search_20250305" : "web_search_20260209";
  const end = Date.now() + (opts.budgetMs ?? 130_000);
  let searches = 0, tokensIn = 0, tokensOut = 0;
  const errors: string[] = [];
  for (let round = 0; round < 4; round++) {
    let res: Anthropic.Message;
    const left = end - Date.now();
    if (left < 5_000) throw new Error("web search took too long");
    try {
      res = await anthropic.messages.create({
        model,
        max_tokens: opts.maxTokens ?? 16000,
        tools: [{
          type: toolType, name: "web_search", max_uses: maxSearches,
          // Country "IL" is not supported by web search, so only the time zone is given.
          user_location: { type: "approximate", timezone: "Asia/Jerusalem" },
        } as any],
        messages,
      }, { timeout: left, maxRetries: 0 });
    } catch (e) {
      if (e instanceof Anthropic.BadRequestError && toolType !== "web_search_20250305") {
        toolType = "web_search_20250305";
        round--;
        continue;
      }
      throw e;
    }
    searches += (res.usage as any)?.server_tool_use?.web_search_requests ?? 0;
    // Token counts, to see the cost of a run.
    tokensIn += (res.usage?.input_tokens ?? 0) + ((res.usage as any)?.cache_read_input_tokens ?? 0);
    tokensOut += res.usage?.output_tokens ?? 0;
    // Search errors come back inside the answer, not as an exception.
    for (const b of res.content as any[]) {
      if (b.type === "web_search_tool_result" && b.content?.type === "web_search_tool_result_error") errors.push(String(b.content.error_code));
    }
    if (res.stop_reason === "pause_turn") {
      messages.push({ role: "assistant", content: res.content });
      continue;
    }
    // Text with citations comes in many pieces; they join with no gap (a new line would break the JSON).
    const out = res.content.filter((b) => b.type === "text").map((b: any) => b.text).join("");
    return { text: out, searches, errors, tokensIn, tokensOut };
  }
  throw new Error("web search did not finish");
}

// Pulls the JSON array out of <tag>[...]</tag> (or the first [...] in the text).
export function parseTagged(text: string, tag: string): any[] {
  const m = text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)) ?? text.match(/(\[[\s\S]*\])/);
  if (!m) return [];
  try {
    const arr = JSON.parse(m[1]);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

// Cleans a list of places from Claude. Keeps 0..4 places with a name.
export function cleanPlaces(x: unknown): any[] {
  if (!Array.isArray(x)) return [];
  return x.slice(0, 4).map((p: any) => ({
    name: String(p?.name ?? "").trim().slice(0, 100),
    area: p?.area ? String(p.area).trim().slice(0, 80) : null,
    what: p?.what ? String(p.what).trim().slice(0, 200) : null,
    price_ils: p?.price_ils != null && !isNaN(Number(p.price_ils)) ? Math.round(Number(p.price_ils)) : null,
    maps_query: String(p?.maps_query ?? `${p?.name ?? ""} ${p?.area ?? ""}`).trim().slice(0, 150),
    link: /^https?:\/\//.test(String(p?.link ?? "")) ? String(p.link) : null,
  })).filter((p) => p.name);
}
