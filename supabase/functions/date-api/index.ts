// Supabase Edge Function: date-api
// Backend for the date picker web app. Deployed with verify_jwt = false:
// it checks the caller itself (logged-in household member, or the internal key for cron).
import { caller, computeTravel, CORS, internalKey, json, locate, sb } from "../_shared/common.ts";
import { addPast, pick, rate, suggest, unpick } from "../_shared/match.ts";
import { findPlacesNext } from "../_shared/details.ts";
import { chatTurn } from "../_shared/planner.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const who = await caller(req);
  if (!who) return json({ error: "not allowed" }, 401);
  let body: any = {};
  try { body = await req.json(); } catch { /* empty body */ }
  const { hid, user } = who;
  try {
    switch (body.action) {
      case "suggest":
        return json(await suggest(hid, body.sliders ?? {}, { date: body.date, sameTypeOk: !!body.sameTypeOk }));

      case "pick": {
        if (body.sliders) await sb.from("date_settings").update({ last_sliders: body.sliders }).eq("household_id", hid);
        const r = await pick(hid, Number(body.idea_id), String(body.date), user);
        return json({ ok: true, ...r });
      }

      case "unpick": {
        const h = await unpick(hid, Number(body.history_id));
        return json({ ok: true, history: h });
      }

      case "rate": {
        const t = body.thumbs === 1 ? 1 : body.thumbs === -1 ? -1 : null;
        return json({ ok: true, history: await rate(hid, Number(body.history_id), t, body.note) });
      }

      // A date we already did (new or existing idea), with thumbs and a note.
      case "add_past": {
        const r = await addPast(hid, user, body);
        if (r.needsTravel) {
          const { data: st } = await sb.from("date_settings").select("home_address,date_start").eq("household_id", hid).single();
          const { data: i } = await sb.from("date_ideas").select("id,address,event_start").eq("id", r.idea_id).single();
          try { if (st && i) await computeTravel(i, st.home_address, String(st.date_start).slice(0, 5)); } catch (e) { console.error("travel", e); }
        }
        return json({ ok: true, ...r });
      }

      // We moved: new home address. Finds the place on the map (for the weather)
      // and marks all travel times to be worked out again.
      case "set_home": {
        const address = String(body.address ?? "").trim().slice(0, 200);
        if (address.length < 5) return json({ error: "write the full address" }, 400);
        const ll = await locate(address);
        if (!ll) return json({ error: "Google Maps could not find this address" }, 400);
        await sb.from("date_settings").update({ home_address: address, home_lat: ll.lat, home_lon: ll.lon }).eq("household_id", hid);
        await sb.from("date_ideas").update({ travel_checked_at: null }).eq("household_id", hid).not("address", "is", null);
        return json({ ok: true, ...ll });
      }

      // Travel times for one idea, or for up to 15 ideas that have none yet.
      case "travel": {
        const { data: st } = await sb.from("date_settings").select("*").eq("household_id", hid).single();
        let q = sb.from("date_ideas").select("id,address,event_start").eq("household_id", hid).not("address", "is", null);
        q = body.idea_id ? q.eq("id", Number(body.idea_id)) : q.is("travel_checked_at", null).neq("status", "archived").limit(15);
        const { data: list } = await q;
        const out: any[] = [];
        for (const i of list ?? []) {
          try { out.push({ id: i.id, ...(await computeTravel(i, st.home_address, st.date_start.slice(0, 5))) }); }
          catch (e) { out.push({ id: i.id, error: String((e as Error).message) }); }
        }
        const { count } = await sb.from("date_ideas").select("id", { count: "exact", head: true })
          .eq("household_id", hid).is("travel_checked_at", null).neq("status", "archived").not("address", "is", null);
        return json({ ok: true, done: out, left: count ?? 0 });
      }

      // Real places for one idea (idea_id), or for the next 4 ideas without places.
      case "places": {
        const r = await findPlacesNext(hid, body.idea_id ? Number(body.idea_id) : undefined);
        // New addresses need new travel times.
        const { data: st } = await sb.from("date_settings").select("home_address,date_start").eq("household_id", hid).single();
        const { data: list } = await sb.from("date_ideas").select("id,address,event_start").in("id", r.done.map((d: any) => d.id))
          .is("travel_checked_at", null).not("address", "is", null);
        for (const i of list ?? []) {
          try { if (st) await computeTravel(i, st.home_address, String(st.date_start).slice(0, 5)); } catch (e) { console.error("travel", e); }
        }
        return json({ ok: true, ...r });
      }

      // Talk with the date planner (the same conversation as /plan in the Telegram group).
      case "chat": {
        let name: string | null = "app";
        if (user) {
          const { data: u } = await sb.auth.admin.getUserById(user);
          const m = u?.user?.user_metadata ?? {};
          name = String(m.first_name ?? m.name ?? m.full_name ?? u?.user?.email?.split("@")[0] ?? "app").split(" ")[0];
        }
        return json({ ok: true, ...(await chatTurn(hid, String(body.text ?? ""), name, "app")) });
      }

      // "Scan now" button: runs the weekly web scan right away.
      case "scan_now": {
        const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/date-scan`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-date-key": await internalKey() },
          body: JSON.stringify({ force: true }),
        });
        return json(await r.json(), r.status);
      }

      default:
        return json({ error: "unknown action" }, 400);
    }
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error).message ?? e) }, 500);
  }
});
