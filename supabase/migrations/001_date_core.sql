-- Date picker app, Phase 1: core tables.
-- Lives in the same Supabase project as the family budget app. All tables start with date_
-- and use the same households / is_member() rules, so only the two of us see the data.

create table if not exists date_settings (
  household_id uuid primary key references households(id) on delete cascade,
  home_address text not null default 'Ha-Sar Moshe St, Ramat Gan, Israel',
  home_lat double precision not null default 32.0684,
  home_lon double precision not null default 34.8248,
  date_start time not null default '18:30',
  cooldown_days int not null default 21 check (cooldown_days between 7 and 180),
  created_at timestamptz not null default now()
);

create table if not exists date_ideas (
  id bigserial primary key,
  household_id uuid not null references households(id) on delete cascade,
  title text not null,                       -- kept as written (Hebrew names stay Hebrew)
  description text,
  link text,
  address text,                              -- null = at home
  kind text not null default 'evergreen' check (kind in ('evergreen', 'event')),
  type_tag text not null default 'other' check (type_tag in ('food','nature','culture','sport','home','class','show','other')),
  -- slider scores 1..5
  place smallint not null check (place between 1 and 5),         -- 1 indoors .. 5 outdoors
  budget smallint not null check (budget between 1 and 5),       -- 1 free .. 5 pricey (400+ ILS)
  length smallint not null check (length between 1 and 5),       -- 1 short (1-2 h) .. 5 long (4-5 h)
  plan_time smallint not null check (plan_time between 1 and 5), -- 1 go now .. 5 book weeks ahead
  physical smallint not null check (physical between 1 and 5),   -- 1 relaxed .. 5 active
  travel smallint check (travel between 1 and 5),                -- 1 nearby (walk) .. 5 1h+ drive (computed)
  months smallint[] not null default '{1,2,3,4,5,6,7,8,9,10,11,12}',
  weather text not null default 'any' check (weather in ('any', 'dry', 'dry_mild', 'rain_ok')),
  -- events
  event_start timestamptz,
  event_end timestamptz,
  ticket_price_ils int,
  -- travel (worked out once with Google Routes, from home)
  drive_min int,
  distance_m int,
  walk_min int,
  transit_min int,
  transit_back_ok boolean,
  transit_note text,
  travel_checked_at timestamptz,
  -- life cycle
  source text not null default 'manual' check (source in ('starter', 'scan', 'manual')),
  status text not null default 'active' check (status in ('inbox', 'active', 'archived')),
  cooldown_until date,
  rating_up int not null default 0,
  rating_down int not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists date_ideas_hh on date_ideas (household_id, status);
create index if not exists date_ideas_title on date_ideas (household_id, lower(title));

create table if not exists date_history (
  id bigserial primary key,
  household_id uuid not null references households(id) on delete cascade,
  idea_id bigint not null references date_ideas(id) on delete cascade,
  date_on date not null,
  moved_from_tuesday boolean not null default false,
  prev_cooldown date,                        -- for undo
  picked_by uuid,
  picked_at timestamptz not null default now(),
  undone boolean not null default false,
  thumbs smallint check (thumbs in (-1, 1)),
  note text
);
create index if not exists date_history_hh on date_history (household_id, date_on desc);

-- Private values only the server can read (no policies = no access from the browser).
create table if not exists date_private (k text primary key, v text not null);
insert into date_private (k, v) values ('tick', encode(extensions.gen_random_bytes(24), 'hex')) on conflict (k) do nothing;

-- Row level security
alter table date_settings enable row level security;
alter table date_ideas enable row level security;
alter table date_history enable row level security;
alter table date_private enable row level security;
do $$ begin
  if not exists (select 1 from pg_policies where tablename = 'date_settings' and policyname = 'ds_all') then
    create policy ds_all on date_settings for all using (is_member(household_id)) with check (is_member(household_id));
  end if;
  if not exists (select 1 from pg_policies where tablename = 'date_ideas' and policyname = 'di_all') then
    create policy di_all on date_ideas for all using (is_member(household_id)) with check (is_member(household_id));
  end if;
  if not exists (select 1 from pg_policies where tablename = 'date_history' and policyname = 'dh_all') then
    create policy dh_all on date_history for all using (is_member(household_id)) with check (is_member(household_id));
  end if;
end $$;

-- One settings row for our household
insert into date_settings (household_id) select id from households on conflict do nothing;
