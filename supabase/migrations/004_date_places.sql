-- Date picker app: real places for each idea (found by web search).
-- places: [{name, area, what, price_ils, maps_query, link}]  plan: one or two sentences on how the date goes.
alter table date_ideas add column if not exists places jsonb;
alter table date_ideas add column if not exists plan text;
alter table date_ideas add column if not exists details_checked_at timestamptz;
