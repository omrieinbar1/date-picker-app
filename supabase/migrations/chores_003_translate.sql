-- Chores bot: titles are kept in English. The words as written are kept too.
-- title_ok = false means the bot was not sure of the translation (shows ❓ and asks).
-- ask_msg_id = the Telegram question message waiting for an answer.
alter table chores add column if not exists title_orig text;
alter table chores add column if not exists title_ok boolean not null default true;
alter table chores add column if not exists ask_msg_id bigint;
