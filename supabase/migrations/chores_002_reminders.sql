-- Chores bot: reminders on single chores. One row = one time of day (several rows = several times).
-- days = weekdays (0 Sunday .. 6 Saturday), null = every day. The bot pings until the chore is done.

create table if not exists chores_reminders (
  id bigserial primary key,
  household_id uuid not null references households(id) on delete cascade,
  chore_id bigint not null references chores(id) on delete cascade,
  at time not null,                          -- Israel time
  days smallint[],                           -- null = every day
  last_sent date,                            -- day it was last sent (once a day per row)
  created_at timestamptz not null default now()
);
create index if not exists chores_reminders_chore on chores_reminders (chore_id);
create index if not exists chores_reminders_hh on chores_reminders (household_id);

alter table chores_reminders enable row level security;
drop policy if exists chores_reminders_member on chores_reminders;
create policy chores_reminders_member on chores_reminders for all using (is_member(household_id)) with check (is_member(household_id));
