-- Chores bot: tables. Same Supabase project as the budget and date apps. All tables start with chores_
-- and use the same households / is_member() rules. The bot itself uses the server key.

create table if not exists chores_settings (
  household_id uuid primary key references households(id) on delete cascade,
  tg_chat_id bigint,                         -- our home Telegram group
  nag_time time default '08:00',             -- morning nag (Israel time). null = off
  last_nag date,                             -- day the morning nag was last sent
  board_msg_id bigint,                       -- the one chores list message at the bottom of the chat
  board_at timestamptz,                      -- when it was sent (Telegram allows deleting for 48 h only)
  follow text not null default 'change' check (follow in ('change', 'always')), -- 'always' = move the list down after every message
  junk_ids bigint[] not null default '{}',   -- other bot messages to delete on the next refresh
  last_action text,                          -- "✅ Omri did X" line shown on the list
  last_done_id bigint,                       -- for the Undo button
  created_at timestamptz not null default now()
);

-- People in the group (filled by the bot when someone writes to it or taps a button).
create table if not exists chores_people (
  id bigserial primary key,
  household_id uuid not null references households(id) on delete cascade,
  tg_user_id bigint,
  name text not null,
  unique (household_id, tg_user_id)
);

create table if not exists chores (
  id bigserial primary key,
  household_id uuid not null references households(id) on delete cascade,
  title text not null,                       -- kept as written (Hebrew / Russian stay as is)
  assignee text,                             -- person name, null = anyone
  due_on date,                               -- null = no date
  due_time time,                             -- optional: ping at this time on due_on
  repeat_every int check (repeat_every between 1 and 365),
  repeat_unit text check (repeat_unit in ('day', 'week', 'month')),
  status text not null default 'open' check (status in ('open', 'done', 'deleted')),
  pinged_at timestamptz,                     -- due time ping sent
  created_by text,
  done_by text,
  done_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists chores_open on chores (household_id, status, due_on);

-- Server-only values (the webhook / cron key). No policies = nobody but the server reads it.
create table if not exists chores_private (k text primary key, v text not null);
insert into chores_private (k, v) values ('hook', replace(gen_random_uuid()::text, '-', ''))
  on conflict (k) do nothing;

alter table chores_settings enable row level security;
alter table chores_people enable row level security;
alter table chores enable row level security;
alter table chores_private enable row level security;

drop policy if exists chores_settings_member on chores_settings;
create policy chores_settings_member on chores_settings for all using (is_member(household_id)) with check (is_member(household_id));
drop policy if exists chores_people_member on chores_people;
create policy chores_people_member on chores_people for all using (is_member(household_id)) with check (is_member(household_id));
drop policy if exists chores_member on chores;
create policy chores_member on chores for all using (is_member(household_id)) with check (is_member(household_id));

-- Tick every 15 minutes: morning nag at nag_time, pings for chores with a due time.
select cron.unschedule('chores-tick') where exists (select 1 from cron.job where jobname = 'chores-tick');
select cron.schedule('chores-tick', '*/15 * * * *',
  $job$select net.http_post(
    url := 'https://nzmjcntcfsdrekugoyom.supabase.co/functions/v1/chores-bot',
    headers := jsonb_build_object('content-type', 'application/json', 'x-chores-key', (select v from public.chores_private where k = 'hook')),
    body := '{}'::jsonb, timeout_milliseconds := 60000)$job$);
