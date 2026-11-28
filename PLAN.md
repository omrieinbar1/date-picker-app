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
