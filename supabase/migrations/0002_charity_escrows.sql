-- Direct charity routing: every coin pays its creator fees 50/50 into two Pump donation escrows (Marine Toys for
-- Tots Foundation and Make-A-Wish America), which forward to donate.gg. Per coin we keep the latest chain reading
-- of each escrow: `donated` is the escrow's own on-chain running total of what it forwarded, `waiting` is what is
-- still inside it. Both come from the chain, so they can be re-read at any time and never drift.

alter table wishtree.launches add column if not exists escrow jsonb, add column if not exists escrow_at timestamptz;
alter table wishtree.launches drop constraint if exists launches_escrow_shape;
alter table wishtree.launches add constraint launches_escrow_shape check (escrow is null or jsonb_typeof(escrow) = 'array');

-- Charity share of a coin's waiting fees: everything for the two-escrow split, the first recipient's share otherwise.
create or replace function wishtree.charity_bps(s jsonb) returns int language sql immutable set search_path = '' as $$
  select case when jsonb_array_length(s) = 2 and s->0->>'shareBps' = '5000' and s->1->>'shareBps' = '5000' then 10000 else (s->0->>'shareBps')::int end $$;
create or replace function wishtree.escrow_total(e jsonb) returns numeric language sql immutable set search_path = '' as $$
  select coalesce((select sum((x.el->>'donated')::numeric + (x.el->>'waiting')::numeric) from jsonb_array_elements(coalesce(e, '[]'::jsonb)) as x(el)), 0) $$;

create or replace function public.wt_tokens_update(p_secret text, p_rows jsonb) returns void language plpgsql security definer set search_path = '' as $$
begin perform wishtree.auth(p_secret);
  update wishtree.launches l set
    market = coalesce(r->'market', l.market), market_at = case when r ? 'market' then now() else l.market_at end,
    pending_lamports = case when r ? 'pending' then (r->>'pending')::numeric else l.pending_lamports end, pending_at = case when r ? 'pending' then now() else l.pending_at end,
    escrow = case when jsonb_typeof(r->'escrow') = 'array' then r->'escrow' else l.escrow end, escrow_at = case when jsonb_typeof(r->'escrow') = 'array' then now() else l.escrow_at end,
    fee_status = coalesce(r->>'fee_status', l.fee_status), fee_proof = coalesce(r->'fee_proof', l.fee_proof), fee_checked_at = case when r ? 'fee_status' then now() else l.fee_checked_at end
  from jsonb_array_elements(p_rows) r where l.mint = r->>'mint' and l.state = 'verified'; end $$;

create or replace function wishtree.token_json(l wishtree.launches) returns jsonb language sql stable set search_path = '' as $$
  select (to_jsonb(l) - 'launch_hash' - 'signed_tx' - 'message_hash') || jsonb_build_object('pending_lamports', l.pending_lamports::text,
    'collected_total', (coalesce(sum(p.total_lamports), 0) + wishtree.escrow_total(l.escrow))::text,
    'collected_charity', (coalesce(sum(p.charity_lamports), 0) + wishtree.escrow_total(l.escrow))::text, 'payouts', count(p.signature))
  from (select 1) one left join wishtree.payouts p on p.mint = l.mint $$;

create or replace function public.wt_tokens(p_secret text, p_mint text, p_search text, p_sort text, p_limit int, p_offset int) returns jsonb language plpgsql security definer set search_path = '' as $$
declare q text := nullif(replace(replace(replace(lower(coalesce(p_search, '')), '\', '\\'), '%', '\%'), '_', '\_'), '');
begin perform wishtree.auth(p_secret);
  return jsonb_build_object(
    'total', (select count(*) from wishtree.launches l where l.state = 'verified' and (p_mint is null or l.mint = p_mint) and (q is null or lower(l.name) like '%' || q || '%' or lower(l.ticker) like q || '%' or lower(l.mint) = q)),
    'tokens', coalesce((select jsonb_agg(t.j order by t.rn) from (
      select wishtree.token_json(l) j, row_number() over (order by
        case when p_sort = 'charity' then (select coalesce(sum(charity_lamports), 0) from wishtree.payouts p where p.mint = l.mint) + wishtree.escrow_total(l.escrow) end desc nulls last,
        case when p_sort = 'market_cap' then (l.market->>'marketCapSol')::double precision end desc nulls last,
        case when p_sort = 'volume' then (l.market->>'volume24hUsd')::double precision end desc nulls last, l.launched_at desc, l.mint) rn
      from wishtree.launches l where l.state = 'verified' and (p_mint is null or l.mint = p_mint) and (q is null or lower(l.name) like '%' || q || '%' or lower(l.ticker) like q || '%' or lower(l.mint) = q)
      order by rn limit least(p_limit, 100) offset p_offset) t), '[]')); end $$;

create or replace function public.wt_impact(p_secret text) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform wishtree.auth(p_secret);
  return (with v as (select * from wishtree.launches where state = 'verified'), p as (select p.* from wishtree.payouts p join v on v.mint = p.mint),
    e as (select x.el->>'charity' charity, (x.el->>'donated')::numeric donated, (x.el->>'waiting')::numeric waiting from v cross join lateral jsonb_array_elements(coalesce(v.escrow, '[]'::jsonb)) as x(el))
    select jsonb_build_object(
      'collected_total', ((select coalesce(sum(total_lamports), 0) from p) + (select coalesce(sum(donated + waiting), 0) from e))::text,
      'collected_charity', ((select coalesce(sum(charity_lamports), 0) from p) + (select coalesce(sum(donated + waiting), 0) from e))::text,
      'pending_total', (select coalesce(sum(pending_lamports), 0)::text from v where fee_status = 'verified'),
      'pending_charity', (select coalesce(sum(floor(pending_lamports * wishtree.charity_bps(shareholders) / 10000)), 0)::text from v where fee_status = 'verified'),
      'pending_as_of', (select min(pending_at) from v where fee_status = 'verified'),
      'escrow_donated', (select coalesce(sum(donated), 0)::text from e), 'escrow_waiting', (select coalesce(sum(waiting), 0)::text from e),
      'escrow_as_of', (select min(escrow_at) from v where escrow is not null),
      'escrow_by_charity', coalesce((select jsonb_agg(jsonb_build_object('charity', charity, 'donated', d::text, 'waiting', w::text) order by charity) from (select charity, sum(donated) d, sum(waiting) w from e group by charity) g), '[]'),
      'verified', (select count(*) from v where fee_status = 'verified'), 'changed', (select count(*) from v where fee_status = 'changed'),
      'donated', (select coalesce(sum(lamports), 0)::text from wishtree.donations), 'receipted', (select coalesce(sum(lamports), 0)::text from wishtree.donations where receipt_reference is not null),
      'other_out', (select coalesce(sum(-m.delta_lamports), 0)::text from wishtree.treasury_moves m where m.delta_lamports < 0 and not exists (select 1 from wishtree.donations d where d.signature = m.signature)),
      'queue_pending', (select count(*) from wishtree.chain_queue where state = 'pending'), 'queue_error', (select count(*) from wishtree.chain_queue where state = 'error'),
      'treasury', (select jsonb_build_object('value', value, 'at', updated_at) from wishtree.kv where key = 'treasury_balance'),
      'donations', coalesce((select jsonb_agg(wishtree.donation_json(d) order by d.sent_at desc nulls last) from (select * from wishtree.donations order by sent_at desc nulls last limit 200) d), '[]'))); end $$;

create or replace function public.wt_leaderboard(p_secret text, p_limit int) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform wishtree.auth(p_secret);
  return coalesce((select jsonb_agg(to_jsonb(t) order by t.charity desc, t.first_at, t.mint) from (
    select l.mint, l.name, l.ticker, l.image_url, c.charity, c.charity::text charity_lamports, c.payouts, l.launched_at first_at
    from wishtree.launches l cross join lateral (select coalesce(sum(p.charity_lamports), 0) + wishtree.escrow_total(l.escrow) charity, count(p.signature) payouts from wishtree.payouts p where p.mint = l.mint) c
    where l.state = 'verified' and l.fee_status = 'verified' and c.charity > 0 order by c.charity desc, l.launched_at, l.mint limit least(p_limit, 100)) t), '[]'); end $$;

-- Same lockdown as 0001: only the wt_* functions are callable from the API.
do $$ declare f record; begin
  for f in select p.oid::regprocedure sig, n.nspname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'wishtree' or (n.nspname = 'public' and p.proname like 'wt\_%') loop
    execute format('revoke all on function %s from public', f.sig);
    if f.nspname = 'public' and exists (select 1 from pg_roles where rolname = 'anon') then execute format('grant execute on function %s to anon', f.sig); end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then execute format('revoke all on function %s from authenticated', f.sig); end if;
  end loop;
end $$;
