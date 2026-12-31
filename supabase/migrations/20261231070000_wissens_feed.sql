-- Wissens-Feed: Quellen, Karten, was jede Person gesehen/gelikt/gemerkt hat, Rückfragen.
-- Liegt im Supabase-Projekt der Language Learning App (gemeinsamer Login, Freigabeliste allowed_emails).
-- Alle Tabellen mit Präfix wf_, damit sie sich später sauber in ein anderes Projekt übertragen lassen.

-- Quellen: eine Zeile je Feed oder Schnittstelle, abgearbeitet von der Edge Function wf-fetch.
create table if not exists public.wf_sources (
  id text primary key,                       -- kurze Kennung, z. B. 'idw', 'wiki-tag'
  name text not null,                        -- Anzeigename
  kind text not null,                        -- rss | wiki_onthisday | wiki_random | apod | met | trivia | gutenberg | worldbank | ...
  url text,                                  -- Feed- oder Schnittstellen-Adresse
  fach text not null,                        -- Wissenschaft | Geschichte | Erdkunde | Kunst | Literatur | Quiz | Schule
  card_type text not null default 'neu',     -- neu | wissen | tag | quiz | kunst | buch | zahl | video
  lang text not null default 'de',
  license text,
  evergreen boolean not null default false,  -- zeitlos (Vorrat) oder aktuell (News)
  per_run int not null default 10,           -- höchstens so viele neue Karten je Lauf
  enabled boolean not null default true,
  last_run_at timestamptz, last_ok_at timestamptz, last_error text, last_count int not null default 0
);

-- Karten: Dubletten werden über external_url erkannt.
create table if not exists public.wf_cards (
  id bigint generated always as identity primary key,
  source_id text not null references public.wf_sources(id) on delete cascade,
  external_url text not null unique,         -- Original-Link
  card_type text not null default 'neu',
  fach text not null,
  lang text not null default 'de',
  title text not null,
  summary text,                              -- nur der Anriss, den die Quelle mitliefert
  image_url text,
  extra jsonb not null default '{}'::jsonb,  -- z. B. Quiz-Antworten, Künstler, Video-ID
  license text,
  attribution text,
  published_at timestamptz,                  -- Ursprungsdatum
  event_date date,                           -- für „An diesem Tag“
  evergreen boolean not null default false,
  created_at timestamptz not null default now()  -- wann bei uns angelegt
);
create index if not exists wf_cards_created_idx on public.wf_cards (created_at desc);
create index if not exists wf_cards_fach_idx on public.wf_cards (fach);
create index if not exists wf_cards_source_idx on public.wf_cards (source_id);
create index if not exists wf_cards_event_idx on public.wf_cards (extract(month from event_date), extract(day from event_date));

-- Pro Person: wann gezeigt (Anzeigedatum), wie oft, Like, Merken, Quiz-Antwort.
create table if not exists public.wf_user_cards (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  card_id bigint not null references public.wf_cards(id) on delete cascade,
  first_shown_at timestamptz not null default now(),
  last_shown_at timestamptz not null default now(),
  shown_count int not null default 1,
  liked boolean not null default false,
  saved boolean not null default false,
  saved_at timestamptz,
  quiz_answer text,
  primary key (user_id, card_id)
);
create index if not exists wf_user_cards_saved_idx on public.wf_user_cards (user_id, saved_at desc) where saved;
create index if not exists wf_user_cards_card_idx on public.wf_user_cards (card_id);

-- Rückfragen an Claude (Antwort schreibt die Edge Function wf-ask).
create table if not exists public.wf_questions (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  card_id bigint not null references public.wf_cards(id) on delete cascade,
  question text not null check (length(question) between 1 and 500),
  answer text,
  created_at timestamptz not null default now()
);
create index if not exists wf_questions_card_idx on public.wf_questions (user_id, card_id, created_at);
create index if not exists wf_questions_cardid_idx on public.wf_questions (card_id);

-- Zeilenrechte: lesen nur freigegebene Personen; Quellen, Karten und Antworten schreibt nur die Edge Function.
alter table public.wf_sources enable row level security;
alter table public.wf_cards enable row level security;
alter table public.wf_user_cards enable row level security;
alter table public.wf_questions enable row level security;

drop policy if exists wf_sources_read on public.wf_sources;
create policy wf_sources_read on public.wf_sources for select to authenticated using ((select public.is_allowed()));
drop policy if exists wf_cards_read on public.wf_cards;
create policy wf_cards_read on public.wf_cards for select to authenticated using ((select public.is_allowed()));
drop policy if exists wf_user_cards_own on public.wf_user_cards;
create policy wf_user_cards_own on public.wf_user_cards for all to authenticated
  using (user_id = (select auth.uid()) and (select public.is_allowed()))
  with check (user_id = (select auth.uid()) and (select public.is_allowed()));
drop policy if exists wf_questions_read on public.wf_questions;
create policy wf_questions_read on public.wf_questions for select to authenticated
  using (user_id = (select auth.uid()) and (select public.is_allowed()));

-- Feed: noch nicht gesehene Karten. Zuerst „An diesem Tag“ (heute), dann neue Karten (7 Tage) und Vorrat im Wechsel.
create or replace function public.wf_feed(p_limit int default 20, p_fach text default null)
returns setof public.wf_cards
language sql stable security invoker set search_path = '' as $$
  with unseen as (
    select c.* from public.wf_cards c
     where (p_fach is null or c.fach = p_fach)
       and not exists (select 1 from public.wf_user_cards u where u.card_id = c.id and u.user_id = (select auth.uid()))
  ),
  heute as (
    select * from unseen
     where card_type = 'tag'
       and extract(month from event_date) = extract(month from (now() at time zone 'Europe/Berlin'))
       and extract(day from event_date) = extract(day from (now() at time zone 'Europe/Berlin'))
     order by random() limit 2
  ),
  neu as (
    select id, row_number() over (order by coalesce(published_at, created_at) desc) as rn from unseen
     where not evergreen and created_at > now() - interval '7 days' and card_type <> 'tag'
  ),
  vorrat as (
    select id, row_number() over (order by random()) as rn from unseen
     where (evergreen or created_at <= now() - interval '7 days') and card_type <> 'tag'
  )
  select c.* from (
    select h.id, 0::bigint as pos from heute h
    union all select n.id, n.rn * 2 - 1 from neu n
    union all select v.id, v.rn * 2 from vorrat v
  ) x join public.wf_cards c on c.id = x.id
  order by x.pos
  limit greatest(1, least(p_limit, 50));
$$;
revoke all on function public.wf_feed(int, text) from public, anon;
grant execute on function public.wf_feed(int, text) to authenticated;

-- Karten als gezeigt markieren.
create or replace function public.wf_mark_shown(p_ids bigint[])
returns void
language sql volatile security invoker set search_path = '' as $$
  insert into public.wf_user_cards (user_id, card_id)
  select (select auth.uid()), unnest(p_ids)
  on conflict (user_id, card_id) do update
    set last_shown_at = now(), shown_count = public.wf_user_cards.shown_count + 1;
$$;
revoke all on function public.wf_mark_shown(bigint[]) from public, anon;
grant execute on function public.wf_mark_shown(bigint[]) to authenticated;

-- Zeitplan: alle 3 Stunden neue Karten holen (Edge Function wf-fetch, geschützt mit job_token aus app_config).
create or replace function public.run_wf_fetch()
returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform net.http_post(
    url := (select value from public.app_config where key = 'functions_url') || '/wf-fetch',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select value from public.app_config where key = 'anon_key'),
      'x-job-token', (select value from public.app_config where key = 'job_token')),
    body := '{"mode":"run"}'::jsonb,
    timeout_milliseconds := 150000);
end $$;
revoke all on function public.run_wf_fetch() from public, anon, authenticated;

select cron.unschedule('wf-fetch') where exists (select 1 from cron.job where jobname = 'wf-fetch');
select cron.schedule('wf-fetch', '17 */3 * * *', 'select public.run_wf_fetch()');
