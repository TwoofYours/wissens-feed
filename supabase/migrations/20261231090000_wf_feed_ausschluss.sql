-- Feed seitenweise laden: Karten, die schon auf dem Gerät geladen, aber noch nicht gesehen sind, ausschließen (p_exclude).
drop function if exists public.wf_feed(int, text);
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
revoke all on function public.wf_feed(int, text, bigint[]) from public, anon;
grant execute on function public.wf_feed(int, text, bigint[]) to authenticated;
