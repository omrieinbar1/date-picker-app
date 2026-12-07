-- Date planner chat: talk with the planner (bot or app) and guide it.
-- prefs: what we want, in our own words. The planner keeps it up to date, and the weekly scan
-- and the place finder read it too.
alter table date_settings add column if not exists prefs text;

-- The talk itself (both the Telegram group and the app write here, so it is one conversation).
create table if not exists date_chat (
  id bigserial primary key,
  household_id uuid not null references households(id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  who text,                      -- first name, or 'app'
  source text not null default 'app' check (source in ('app', 'bot')),
  text text not null,
  created_at timestamptz not null default now()
);
create index if not exists date_chat_hh on date_chat (household_id, id desc);
alter table date_chat enable row level security;
do $$ begin
  if not exists (select 1 from pg_policies where tablename = 'date_chat' and policyname = 'dc_all') then
    create policy dc_all on date_chat for all using (is_member(household_id)) with check (is_member(household_id));
  end if;
end $$;

-- Ideas the planner adds from the chat are marked source = 'chat'.
alter table date_ideas drop constraint if exists date_ideas_source_check;
alter table date_ideas add constraint date_ideas_source_check check (source in ('starter', 'scan', 'manual', 'chat'));
