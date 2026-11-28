-- Date picker app, Phase 2: weekly web scan, inbox, calendar link.

alter table date_settings add column if not exists last_scan date;
alter table date_settings add column if not exists scan_min int not null default 3;
alter table date_settings add column if not exists scan_max int not null default 15;
alter table date_history add column if not exists calendar_event_id text;

create table if not exists date_sources (
  id bigserial primary key,
  household_id uuid not null references households(id) on delete cascade,
  name text not null,
  url text not null,
  active boolean not null default true,
  last_scanned timestamptz
);
alter table date_sources enable row level security;
do $$ begin
  if not exists (select 1 from pg_policies where tablename = 'date_sources' and policyname = 'dsrc_all') then
    create policy dsrc_all on date_sources for all using (is_member(household_id)) with check (is_member(household_id));
  end if;
end $$;

insert into date_sources (household_id, name, url)
select h.id, v.name, v.url from households h cross join (values
  ('Time Out Israel', 'https://www.timeout.co.il'),
  ('Secret Tel Aviv', 'https://www.secrettelaviv.com'),
  ('Tel Aviv city events', 'https://www.tel-aviv.gov.il'),
  ('Ramat Gan city', 'https://www.ramat-gan.muni.il'),
  ('Eventim Israel', 'https://www.eventim.co.il'),
  ('Leaan tickets', 'https://www.leaan.co.il'),
  ('Zappa club', 'https://www.zappa-club.co.il'),
  ('Israel Nature and Parks', 'https://www.parks.org.il')
) as v(name, url)
where not exists (select 1 from date_sources s where s.household_id = h.id and s.url = v.url);

-- Weekly scan: Sunday 15:00 and 16:00 UTC. The function only runs at 18:00 Israel time
-- (so it works in summer and winter time) and only once a day.
do $$ begin
  perform cron.unschedule('date-scan') where exists (select 1 from cron.job where jobname = 'date-scan');
  perform cron.schedule('date-scan', '0 15,16 * * 0',
    $job$select net.http_post(
      url := 'https://nzmjcntcfsdrekugoyom.supabase.co/functions/v1/date-scan',
      headers := jsonb_build_object('content-type', 'application/json', 'x-date-key', (select v from public.date_private where k = 'tick')),
      body := '{}'::jsonb, timeout_milliseconds := 150000)$job$);
end $$;
