# Date picker app: plan and change log

Plan doc: https://claude.ai/artifact/HYApW5uaAwwZLabDUr6T7U

A phone web app that picks our weekly Tuesday date. Six sliders, top 3 ideas that fit the weather,
the season and our mood. Ideas refill from the web every week. A picked date rests for 21 days.

## Where things live

| Part | Where |
| --- | --- |
| Database | Supabase project `nzmjcntcfsdrekugoyom` (same as the budget app), tables `date_*` |
| Backend | Supabase Edge Functions `date-api`, `date-scan`, `date-bot` (code in `supabase/functions/`) |
| Web app | `site/` on Cloudflare Workers (`wrangler.jsonc`, worker name `date-picker-app`) |
| Login | Same Supabase accounts as the budget site (household members) |

Secrets (Supabase > Edge Functions > Secrets, names only): `GOOGLE_MAPS_SECRET` (Routes API key), `GOOGLE_SA_JSON`,
`DATE_CALENDAR_ID`, `DATE_BOT_TOKEN`, `ANTHROPIC_API_KEY` (shared with the budget bot).

Deploying a function: upload `<name>/index.ts` plus `_shared/*.ts` with entrypoint `<name>/index.ts`,
verify_jwt off (each function checks the caller itself).

---

## Phase 1: works by hand (2026-11-29)

**What it does**
- Pick screen: six sliders (place, budget, length, plan time, physical, travel), each with "don't care".
  Shows the next date (coming Tuesday, 18:30), the evening weather, the top 3 fits, 7 more, and a
  "Surprise me" button.
- Filters before matching: cooldown, season (each idea has good months), weather for the date
  (rain over 50%, strong wind, heat for long active outdoor ideas, cold), and not the same kind of
  date as last week (can be turned off).
- "We pick this" saves the date and rests the idea for `cooldown_days` (21, can be set 7 to 180).
  Undo is possible for 24 hours.
- Travel: every idea with an address gets drive time, public transport time there (Tuesday at the
  start time) and a check for a bus or train home around 22:45, from Google Routes. Worked out once and
  saved. The travel slider score comes from drive time (walk distance = 1, 1 h+ = 5).
- Ideas tab: list, search, add, edit, archive. History tab. Settings: cooldown, start time, home address.
- 60 starter ideas around Gush Dan, tuned for weekday evenings.

**Files**
- `supabase/migrations/001_date_core.sql`: tables `date_settings`, `date_ideas`, `date_history`,
  `date_private` (server-only values, holds the internal key for cron), RLS by household.
- `supabase/seed/starter_ideas.sql`: the 60 starter ideas (skips titles that exist).
- `supabase/functions/_shared/common.ts`: server key, Israel time helpers (DST safe), caller check,
  Google Routes travel.
- `supabase/functions/_shared/match.ts`: weather (Open-Meteo), filters, slider scoring, pick / unpick.
- `supabase/functions/date-api/index.ts`: actions `suggest`, `pick`, `unpick`, `travel`.
- `site/`: the web app (one HTML file, Supabase JS from a CDN), manifest and icon.

**Matching**
Score = average distance between each active slider and the idea's score (0 best, 4 worst), minus up to
1 for liked ideas, plus 1 if it is the same kind as last week's date. Lowest score first.
"fit" on a card = 5 minus the score.

**Live status**
- Tables created and starter ideas loaded on 2026-11-29 (SQL run by Claude with Omri's approval).
- `date-api` deployed.

---

## Phase 2: fills itself (2026-11-29)

**What it does**
- Weekly web scan, Sunday 18:00 Israel time: Claude (Haiku, with web search) looks for 3 to 15 new
  ideas, about two thirds dated events. New ideas land in the **Inbox** tab: Keep, Toss or Edit.
  If the first search finds fewer than 3, it searches once more, wider.
- Event rules: Monday, Tuesday or Wednesday evening only. Shown up to 3 weeks ahead, or up to
  2 months ahead when the ticket is over 150 ILS per person. Mon/Wed events say "move date to Mon/Wed".
  Past events are archived by the scan.
- Scan skips anything we already have (same title or same link). Hebrew names stay as written.
- New ideas get travel times right away.
- Google Calendar: picking an event adds it to our shared calendar (with reminders a day and 2 hours
  before). Undo removes it. The Pick screen then says "This week: X on Wed. No date to plan".
- Settings: "Scan now" button and the last scan date.

**Files**
- `supabase/migrations/002_date_scan.sql`: `date_sources` (sites to look at first), scan columns on
  `date_settings` (`last_scan`, `scan_min` 3, `scan_max` 15), `calendar_event_id` on `date_history`,
  cron job `date-scan` (`0 15,16 * * 0` UTC; the function only runs at 18:00 Israel time, once a day).
- `supabase/functions/date-scan/index.ts`: the scan (prompt, web search with `pause_turn` handling,
  JSON parse, rule checks, dedupe, insert to inbox, travel, archive old events).
- `supabase/functions/_shared/calendar.ts`: Google service account sign-in (RS256 JWT) and
  add / remove event.
- `date-api`: new action `scan_now`. `pick` / `unpick` now add / remove the calendar event.
- `site/index.html`: Inbox tab, Scan now.

**Cost**
About 8 web searches a week ($10 per 1,000) plus Haiku tokens: roughly 1 to 3 ILS a month.

**Live status**
- `date_sources` and the `date-scan` cron job created on 2026-11-29.

---

## Phase 3: nice extras (2026-11-29)

**What it does**
- Separate Telegram date bot (not the budget bot), talking only in our "Dates" group.
  - Sunday 21:00: "Date night: Tue …" with the weather, holiday warning, 3 ideas (budget, length,
    drive and bus time, link) and Pick 1/2/3 buttons. If a date is already picked for the week, it says
    "This week: X. No date to plan". Also lists coming events and the inbox count.
  - Wednesday 09:00: "How was X?" with 👍 / 👎 buttons for the date of the last two days.
  - Commands: /date (ideas now), /events, /help. Command menu is set on setup.
  - The bot uses the sliders of our last pick in the app.
- Ratings: 👍 / 👎 and a note on each past date in the History tab. Liked ideas rank higher.
- Holidays: Hebcal check of the date. A holiday or its eve shows a warning in the app and the bot.

**Files**
- `supabase/migrations/003_date_bot.sql`: `tg_chat_id`, `last_nudge`, `last_feedback`, `last_sliders`,
  `site_url` on `date_settings`; cron job `date-bot-tick` (`0 * * * 0,3` UTC; the function acts only
  at 21:00 Sunday / 09:00 Wednesday Israel time, once each).
- `supabase/functions/date-bot/index.ts`: webhook (secret token = internal key), tick, `setup`
  (finds the group from pending updates, sets the webhook and commands), `test`, `nudge_now`.
- `supabase/functions/_shared/holiday.ts`: Hebcal lookup.
- `_shared/match.ts`: `holiday` in suggest, `rate()`. `date-api`: action `rate`; `pick` saves sliders.
- `site/index.html`: thumbs and notes in History, holiday banner.

**Live status**
- Phase 3 columns and the `date-bot-tick` cron job created on 2026-11-29.

## Go-live (2026-11-29, night)
- Site: https://date-picker-app.oomri-ein-bar.workers.dev (Cloudflare builds from `main`). Saved as `date_settings.site_url` for the bot's "Open the app" button.
- Functions deployed: `date-api`, `date-scan`, `date-bot` (all verify_jwt off, they check the caller).
- Calendar check: `date-bot` action `calendar_test` added and deleted one test event. Works.
- Travel times: filled for the starter ideas with an address (date-api `travel`, 15 per call).
- First web scan: 10 new ideas in the inbox (6 searches, 1 try).
- Web search: country "IL" is not supported in the search location, so only the time zone is sent.
- Bot group: webhook is set. The group is saved the first time someone writes `/start` in the Dates group.
- The temporary `date-envcheck` function can be deleted.

## Feature: add a past date we did (2026-11-29)
**Why:** Omri asked to put in dates we already did and liked, so the app knows them and can suggest them again.
**What:**
- History tab: new button "+ Add a past date". Form: what you did (pick an idea from the list, or type a new one), the date (default last Tuesday, no future dates), how was it (👍 loved it / okay / 👎 not again), a note.
- A new title becomes a new idea (source `manual`). Extra fields for a new idea: address, type, place, budget, length, physical, plan time, link. A new idea rated 👎 is kept for the record but archived, so it is not suggested.
- Server: `date-api` action `add_past` (`addPast()` in `_shared/match.ts`). It saves a `date_history` row with thumbs and note, adds the thumbs to the idea's `rating_up` / `rating_down` (liked ideas rank higher), and starts the cooldown when the date was less than `cooldown_days` ago. A new idea with an address gets travel times right away.
- No database change.

## Feature: change home address when we move (2026-11-29)
**Why:** Omri asked to be able to change the home address for the next move.
**What:**
- Settings tab: the home address field already existed. Now saving a new address asks "OK?" first, then:
  - `date-api` action `set_home`: finds the address on Google Maps (`locate()` in `_shared/common.ts`, Routes API start point), saves `home_address`, `home_lat`, `home_lon` (the weather uses lat/lon), and marks all travel times to be worked out again.
  - The app then runs the travel times right away (15 ideas per call, about 4 Google calls per idea; well inside the free tier).
- Weekly scan prompt no longer says "Ramat Gan" by hand; it uses the saved home address.
- No database change.

## Feature: /help in the bot links to the website (2026-11-29)
**Why:** Omri asked that the bot's help command gives the website link.
**What:** `/help` (and `/start`) now end with the site link (`date_settings.site_url`) and an "Open the app" button. New `helpMessage()` in `date-bot/index.ts`. No database change.

---

# Chores bot (separate bot, same repo) (2026-11-29)

A Telegram bot in our home group that keeps the house chores list and nags. It shares this repo and the
Supabase project, but it is its own bot (`CHORES_BOT_TOKEN`), its own function and its own `chores_*` tables.

**Choices (Omri, 2026-11-29)**
- New bot, not the budget or date bot (1A).
- Bot hears only messages meant for it (2A): the ➕ button, a reply to its list, a tag, or a message
  that starts with "בוט" / "бот" / "bot". Note: the bot must be a group admin (to delete messages), and
  Telegram sends admins every message. The code drops all other messages right away and saves nothing.
  "@בוט" can't be a real tag (bot usernames are English), so the keyword is the Hebrew way.
- Chores can have a person, a due day, a due time and a repeat. Morning list at 08:00, can be changed
  in free text ("תזכיר כל בוקר ב-7:30", "no morning reminder").

**How the chat stays clean**
- One list message only. On every change the bot deletes the old list and sends a new one at the
  bottom (silent). Button taps (✅, ↩️) edit the list in place.
- Messages to the bot, its "write the chore" prompts, help and "didn't get it" answers are deleted
  with the next list. A message the bot did not understand is kept so nothing is lost.
- Morning list (with a sound) tags who has chores today. Chores with a time get a ping at that time.
- Telegram lets a bot delete only for 48 hours, so the list is sent fresh at least every 40 hours.
- Optional "list always at the bottom" (say "keep the list always at the bottom"): the list moves down
  after every family message.

**Using it**
- ➕ Add chore → write "לשטוף רצפה עד שישי, עומרי". One message can hold several chores.
- ✅ n under the list = done. Repeating chores come back with the next date. ↩️ Undo for the last one.
- Free text: "סיימתי 3", "готово 2", "תמחק את 4", "תעביר את 2 למחר", "вынести мусор каждый вторник".
- /list, /help.

**Files**
- `supabase/migrations/chores_001_core.sql`: `chores_settings`, `chores_people`, `chores`,
  `chores_private` (webhook + cron key), RLS by household, cron `chores-tick` every 15 minutes.
- `supabase/functions/chores-bot/index.ts`: webhook, Haiku parsing, list, tick, `setup` action.
  Uses `_shared/common.ts`.

**Deploy (when Omri says)**
1. Omri: make the bot in BotFather, save the token as secret `CHORES_BOT_TOKEN`.
2. Run `chores_001_core.sql` (Omri approves the SQL).
3. Deploy `chores-bot` (entry `chores-bot/index.ts` + `_shared/*.ts`, verify_jwt off).
4. Omri: add the bot to the home group as admin with "Delete messages".
5. Call action `setup` (net.http_post with the `x-chores-key` header from `chores_private`).
   It sets the webhook, finds the group and sends the first list.

**Cost**: Haiku about 1 cent per 10 messages to the bot. Edge Function calls (about 3,000 a month
for the tick) are inside the free plan.

**Live status**: live since 2026-12-07 (bot @Chores_nagger_bot, SQL run by Omri, function deployed with the connector).
## Feature: real places, prices and Google Maps for each idea (2026-11-29)
**Why:** Omri: the ideas were vague (for example "3 dessert spots" with no names, and "under 100 ₪" looked too cheap for 3 fancy Tel Aviv desserts). He wants to know where, what to search in Google Maps, and real prices.
**What:**
- New columns on `date_ideas` (migration `004_date_places.sql`): `places` jsonb list of `{name, area, what, price_ils, maps_query, link}`, `plan` text (how the evening goes + note + total for both), `details_checked_at`.
- Place finder `_shared/details.ts`: Claude Sonnet + web search (basic search tool, about 5 searches), 1 idea per call. Haiku gave vague places (1 search, one famous chain), so the finder uses the stronger model. Gives 1-4 real places open on weekday evenings, a rough price for both at each place, a total, and a note. It fixes the `budget` slider from the real total and points `address` at the first place (then travel times are worked out again).
- `date-api` action `places`: one idea (`idea_id`) or the next idea without places (returns `left` and token counts).
- Time limit: Edge Functions are stopped after 150 s. Sonnet with 6 searches for 3 ideas went over that and was killed with nothing saved. Now one idea per call, and `askWeb` has a time budget (115 s here) and stops cleanly.
- Weekly scan has the same time limit: web search gets up to 110 s in total (a second try only starts in the first 70 s), so there is time left to save ideas and work out travel times.
- Bug found: text with citations comes in many pieces. Joining them with new lines broke the JSON; they are now joined with no gap.
- Web search code moved to `_shared/claude.ts` (`askWeb`, `parseTagged`, `cleanPlaces`), used by both the scan and the place finder.
- Weekly scan: every new idea comes with `plan` and `places`. For the non-event ideas, the scan also reads date idea pages, blogs and forums (Hebrew and English, Reddit) and fits them to real places near home.
- App: idea cards (Pick, Events, Ideas, Inbox) show "how it goes" and the places, each with a 📍 Google Maps button. Ideas tab: "🔎 Find places" button per idea. A new idea added by hand gets places right away.
- Bot: each idea line shows the places as Google Maps links.
- One time run (Omri approved, about 5 ₪): all 60 starter ideas.

## Feature: "We didn't go" on a picked date, any time (2026-12-02)
**Why:** Omri: they picked a date in the app and in the end did not do it. Undo only worked for 24 hours after the pick, so it could not be fixed after the date time passed.
**What:**
- `unpick` in `_shared/match.ts` has no time limit now. It also takes back thumbs given on that date, and gives the rest time (cooldown) back only if the idea was not picked again later. A calendar event is removed, as before.
- App, History tab: each date has a button. Before the date it says "Undo pick", after the date "We didn't go" (asks to confirm first).
- Bot: the Wednesday "how was it?" message has a third button "🚫 We didn't go".
- No database change. The date is marked `undone` and leaves the history.

## Chores bot: reminders on a chore (2026-12-07)

Omri asked for reminders on single chores, several times a day and on several days.
Example: `בוט, שים תזכורות ל2 כל יום בשעות 18 ו-19` = chore 2, every day, at 18:00 and 19:00.

- New table `chores_reminders` (one row per time of day; `days` = weekdays 0 to 6, null = every day;
  `last_sent` makes each row fire once a day). Cascade delete with the chore.
- Haiku has a new action `remind`. New reminders replace the old ones of that chore.
  "בטל תזכורות" / "убери напоминания" removes them.
- Every 15 min tick: a reminder fires from its time up to 2 hours after (so a missed tick still sends it),
  only while the chore is open. Tapping ✅ stops it. A time that already passed today is skipped for today.
- Morning list, due-time pings and reminders of one tick go out as ONE new list message with a header
  line per item (before, two posts in one tick would have deleted each other).
- The list shows `🔔 18:00, 19:00` on the chore line (weekdays too when not every day).
- A repeating chore passes its reminders on to the next round.

**Files**: `supabase/migrations/chores_002_reminders.sql`, `supabase/functions/chores-bot/index.ts`.
**Deploy**: run the SQL (Omri pastes it), then redeploy `chores-bot`.

- 2026-12-07: the list is one list in the order chores were added (new ones at the end). No more groups by
  due date. A chore shows `📅 today`, `📅 Fri 11/12` or `⚠️ late (...)` on its line.

### Group description (255 characters max) and guide, 2026-12-07

Short, for the Telegram group description:

    🧹 @Chores_nagger_bot: tap ➕ under the list, reply to the list, or start with בוט / бот. Free text, any language. Done: ✅ or «סיימתי 2» / «готово 2». Reminders: «בוט שים תזכורות ל-2 כל יום ב-18 וב-19».

The longer guide is the /help text of the bot (`HELP` in `chores-bot/index.ts`).

## Chores bot: English titles (2026-12-07)

Omri wants the list in English to avoid the right-to-left mess, with a question when the bot is unsure
and a way to correct it.

- Haiku translates every new chore to short English (`title`) and keeps the words as written
  (`title_orig`, new column). It also says `unsure` when it is not confident.
- Unsure: the chore is added with ❓ (`title_ok = false`) and the bot posts a question under the list:
  "I wrote X for Y. Right?" with a 👍 button. Reply to the question with the right words (any language,
  translated again) to fix it. The question stays until someone answers, then it is deleted.
- Fix any chore later: `בוט תקן את 2 ל-wash the dishes` (edit action, title is translated to English).
- Haiku also sees `title_orig`, so "סיימתי לשטוף כלים" still finds "wash dishes".
- Old chores keep their old titles (no translation of existing rows).
- Migration `chores_003_translate.sql`: `title_orig`, `title_ok`, `ask_msg_id` on `chores`.
- Deploy order: SQL first, then redeploy `chores-bot` (the new code reads the new columns).

- 2026-12-07: on the list, the due hour (⏰) shows only on the due day, and is hidden when a reminder (🔔) has the same hour.

- 2026-12-07: the translation question is shorter: `❓ “original” → English` / `Translation OK? Tap 👍.` / `Wrong? Reply to this message with the right words.`
## Feature: talk with the date planner (2026-12-07)
**Why:** Omri: "talk to the date planner bot and guide it on what we want", and "confer with him and help us elaborate on our ideas".
**What:**
- New `_shared/planner.ts` (`chatTurn`): Claude Sonnet with web search. It gets our saved guidance, the last 12 dates (thumbs and notes), and all active and inbox ideas, plus the last 16 chat messages. Tools:
  - `save_prefs`: keeps "what we want" up to date (merged text).
  - `add_idea`: adds a new idea with real places to the inbox (source `chat`). Only when asked or after a yes.
  - `update_idea_plan`: changes an idea's plan, places and total after we agree.
- Telegram: `/plan <text>` starts a talk, and a reply to any bot message continues it. `/prefs` shows what the planner knows. The webhook answers Telegram at once and the planner works in the background (`EdgeRuntime.waitUntil`), because a web search can take a minute. Bot id comes from the token, so replies are recognised without an extra call.
- App: new "Planner" tab with the same conversation (one chat for app and bot) and an editable "What we want" box.
- Guidance is also used by the weekly scan and the place finder.
- Database (migration `005_date_chat.sql`): `date_settings.prefs`, new table `date_chat` (RLS: household members), `date_ideas.source` may be `chat`.
- Cost guard: at most 60 planner answers a day. Estimate: about 0.1 to 0.2 ₪ a message, up to about 0.5 ₪ when it searches the web.

## Chores bot: shopping words (2026-12-26)
**Why:** Omri wants to add groceries from the home Telegram group in Hebrew, English and Russian.
**What:**
- `בוט לקנות חלב, 2 קילו עגבניות`, `бот купить молоко и яйца`, `bot buy milk, eggs`, or `/buy milk`. Items go to the groceries app list (`groc_items`).
- Several items: comma, new line, "and", "и", or a Hebrew ו glued to a known item.
- The bot answers what was added and what is already on the list. `/buy` or `בוט מה לקנות` shows the list.
- New file `chores-bot/groceries.ts`. `chores-bot/match.js` is a copy from the groceries-app repo. No AI call, so no cost.
- The full item list is read from the groceries site (`catalog.json`). If the site does not answer, only items we already used are recognised, others are added as new.
- Change: "bot buy a gift" used to become a chore. Now a message that starts with a buy word goes to the shopping list.
- Deploy only after the groceries site is live. Files: `chores-bot/index.ts`, `chores-bot/groceries.ts`, `chores-bot/match.js`, `_shared/common.ts`. Then call `setup` once for the `/buy` menu line.
- Kinds (2026-12-26): "חלב סויה" or "soy milk" goes to the one Milk entry with "Soy". Two kinds in one message stay together: Milk (Soy, 2, 3%).
