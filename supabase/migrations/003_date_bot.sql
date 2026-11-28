-- Date picker app, Phase 3: date bot (Sunday nudge, Wednesday "how was it?"), ratings, holidays.

alter table date_settings add column if not exists tg_chat_id bigint;        -- our "Dates" Telegram group
alter table date_settings add column if not exists last_nudge date;
alter table date_settings add column if not exists last_feedback date;
alter table date_settings add column if not exists last_sliders jsonb;       -- sliders of the last pick (the bot uses them)
alter table date_settings add column if not exists site_url text;            -- link for the "Open the app" button

-- Bot tick: every hour on Sunday and Wednesday (UTC days). The function sends the Sunday nudge at
-- 21:00 and the Wednesday question at 09:00 Israel time, once each.
select cron.schedule('date-bot-tick', '0 * * * 0,3',
  $job$select net.http_post(
    url := 'https://nzmjcntcfsdrekugoyom.supabase.co/functions/v1/date-bot',
    headers := jsonb_build_object('content-type', 'application/json', 'x-date-key', (select v from public.date_private where k = 'tick')),
    body := '{}'::jsonb, timeout_milliseconds := 60000)$job$);
