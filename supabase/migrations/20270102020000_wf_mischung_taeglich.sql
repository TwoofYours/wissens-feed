-- Feed mischt reihum aus allen Quellen: pro Runde eine Karte je Quelle (neue Meldungen zuerst, sonst zufällig),
-- damit keine Quelle überwiegt. „An diesem Tag“ von heute bleibt ganz oben.
create or replace function public.wf_feed(p_limit int default 20, p_fach text default null, p_exclude bigint[] default '{}')
returns setof public.wf_cards
language sql stable security invoker set search_path = '' as $$
  with unseen as (
    select c.* from public.wf_cards c
     where (p_fach is null or c.fach = p_fach)
       and not (c.id = any (coalesce(p_exclude, '{}')))
       and not exists (select 1 from public.wf_user_cards u where u.card_id = c.id and u.user_id = (select auth.uid()))
  ),
  heute as (
    select id from unseen
     where card_type = 'tag'
       and extract(month from event_date) = extract(month from (now() at time zone 'Europe/Berlin'))
       and extract(day from event_date) = extract(day from (now() at time zone 'Europe/Berlin'))
     order by random() limit 2
  ),
  rest as (
    select id, row_number() over (
             partition by source_id
             order by case when not evergreen and created_at > now() - interval '7 days' then coalesce(published_at, created_at) end desc nulls last, random()
           ) as runde
      from unseen where card_type <> 'tag'
  )
  select c.* from (
    select h.id, 0::bigint as runde, 0::double precision as zufall from heute h
    union all select r.id, r.runde, random() from rest r
  ) x join public.wf_cards c on c.id = x.id
  order by x.runde, x.zufall
  limit greatest(1, least(p_limit, 50));
$$;

-- Neue Karten nur noch einmal am Tag (06:17 Uhr deutscher Winterzeit = 05:17 UTC)
select cron.unschedule('wf-fetch');
select cron.schedule('wf-fetch', '17 5 * * *', $$select public.run_wf_fetch()$$);

-- Ähnlich viele neue Karten je Quelle und Tag
update public.wf_sources set per_run = 10 where id in ('wiki-artikel', 'met', 'trivia', 'gutenberg');
