-- WishTree database. Adds only the private schema "wishtree" and public functions named wt_*, so it can share a
-- Supabase project with another app without touching that app's tables.
--
-- Security model
--   * Tables live in the private schema "wishtree", which the Supabase API does not expose.
--   * Row-level security is enabled on every table, with no policies: API roles can read nothing.
--   * The server reaches the data only through the wt_* functions below. Each one checks a 256-bit secret
--     whose SHA-256 hash is stored in wishtree.secrets, so no service-role key is needed anywhere.
--   * Money history is append-only, and a verified launch cannot be edited. Triggers enforce both.

create schema if not exists wishtree;
revoke all on schema wishtree from public;

create table wishtree.secrets (name text primary key, sha256_hex text not null check (sha256_hex ~ '^[0-9a-f]{64}$'));
create table wishtree.kv (key text primary key, value jsonb not null, updated_at timestamptz not null default now());
create table wishtree.rate_buckets (key text primary key, tokens double precision not null, at timestamptz not null);
create table wishtree.assets (
  id text primary key check (id ~ '^[A-Za-z0-9_-]{16,40}\.(png|json)$'), content_type text not null check (content_type in ('image/png', 'application/json')),
  body bytea not null check (octet_length(body) <= 1100000), created_at timestamptz not null default now());

create type wishtree.launch_state as enum ('prepared', 'built', 'submitted', 'confirmed', 'verified', 'expired', 'failed');
create table wishtree.launches (
  id uuid primary key default gen_random_uuid(),
  launch_hash text not null unique check (launch_hash ~ '^[0-9a-f]{64}$'),
  kind text not null check (kind in ('community', 'official')),
  network text not null,
  creator_wallet text not null, name text not null, ticker text not null check (ticker ~ '^[A-Z0-9]{2,10}$'), description text not null,
  website text, x text, telegram text, image_url text not null, metadata_uri text not null unique,
  shareholders jsonb not null,
  state wishtree.launch_state not null default 'prepared',
  mint text unique, message_hash text, last_valid_block_height bigint, signature text unique, signed_tx text,
  fail_reason text, expires_at timestamptz not null, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  first_submitted_at timestamptz, verified_at timestamptz, launched_at timestamptz,
  fee_status text check (fee_status in ('verified', 'changed')), fee_proof jsonb, fee_checked_at timestamptz,
  market jsonb, market_at timestamptz, pending_lamports numeric(20, 0) check (pending_lamports >= 0), pending_at timestamptz,
  check (state not in ('submitted', 'confirmed', 'verified') or (signature is not null and mint is not null)),
  check (state <> 'verified' or (verified_at is not null and fee_proof is not null))
);
create index launches_state_idx on wishtree.launches (state, updated_at);
create index launches_public_idx on wishtree.launches (launched_at desc) where state = 'verified';
create unique index launches_one_official on wishtree.launches (network) where kind = 'official' and state = 'verified';

create or replace function wishtree.guard_launch() returns trigger language plpgsql set search_path = '' as $$
begin
  if (new.id, new.launch_hash, new.kind, new.network, new.creator_wallet, new.name, new.ticker, new.description, new.website, new.x, new.telegram, new.image_url, new.metadata_uri, new.shareholders)
     is distinct from (old.id, old.launch_hash, old.kind, old.network, old.creator_wallet, old.name, old.ticker, old.description, old.website, old.x, old.telegram, old.image_url, old.metadata_uri, old.shareholders) then
    raise exception 'launch details are immutable';
  end if;
  if old.state = 'verified' and (new.state, new.mint, new.signature, new.verified_at, new.launched_at) is distinct from (old.state, old.mint, old.signature, old.verified_at, old.launched_at) then
    raise exception 'a verified launch is immutable';
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger guard_launch before update on wishtree.launches for each row execute function wishtree.guard_launch();

-- Our own collection attempts. At most one open attempt per token.
create table wishtree.collections (
  id uuid primary key default gen_random_uuid(), mint text not null, signature text unique, last_valid_block_height bigint,
  state text not null default 'open' check (state in ('open', 'sent', 'finalized', 'failed', 'expired')), expected_lamports numeric(20, 0), note text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now());
create unique index collections_one_open on wishtree.collections (mint) where state in ('open', 'sent');

-- Finalized transactions that touched the treasury, waiting to be read.
create table wishtree.chain_queue (
  signature text primary key, slot bigint not null, block_time timestamptz, state text not null default 'pending' check (state in ('pending', 'done', 'ignored', 'error')),
  attempts int not null default 0, note text, created_at timestamptz not null default now());
create index chain_queue_pending on wishtree.chain_queue (slot) where state = 'pending';

-- Append-only ledger, written only from finalized chain data.
create table wishtree.payouts (
  signature text not null, ordinal int not null, mint text not null, slot bigint not null, block_time timestamptz,
  total_lamports numeric(20, 0) not null check (total_lamports >= 0), charity_lamports numeric(20, 0) not null check (charity_lamports >= 0),
  creator_lamports numeric(20, 0) not null check (creator_lamports >= 0), operations_lamports numeric(20, 0) not null check (operations_lamports >= 0),
  created_at timestamptz not null default now(), primary key (signature, ordinal),
  check (charity_lamports + creator_lamports + operations_lamports <= total_lamports));
create index payouts_mint on wishtree.payouts (mint);
create table wishtree.treasury_moves (
  signature text primary key, slot bigint not null, block_time timestamptz, delta_lamports numeric(20, 0) not null, payout_lamports numeric(20, 0) not null default 0,
  created_at timestamptz not null default now());
create table wishtree.donations (
  signature text primary key references wishtree.treasury_moves (signature), lamports numeric(20, 0) not null check (lamports > 0), destination text not null, charity text not null,
  sent_at timestamptz, receipt_reference text, receipt_url text check (receipt_url is null or receipt_url ~ '^https://'), receipt_at timestamptz, created_at timestamptz not null default now(),
  check ((receipt_reference is null) = (receipt_at is null)));
create table wishtree.audit (id bigint generated always as identity primary key, at timestamptz not null default now(), actor text not null, action text not null, detail jsonb not null default '{}');

create or replace function wishtree.append_only() returns trigger language plpgsql set search_path = '' as $$
begin raise exception '% is append-only', tg_table_name; end $$;
create trigger append_only before update or delete on wishtree.payouts for each row execute function wishtree.append_only();
create trigger append_only before update or delete on wishtree.treasury_moves for each row execute function wishtree.append_only();
create trigger append_only before update or delete on wishtree.audit for each row execute function wishtree.append_only();
create trigger append_only before update or delete on wishtree.assets for each row execute function wishtree.append_only();

create or replace function wishtree.guard_donation() returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then raise exception 'donations cannot be deleted'; end if;
  if (new.signature, new.lamports, new.destination, new.charity, new.sent_at) is distinct from (old.signature, old.lamports, old.destination, old.charity, old.sent_at) or old.receipt_reference is not null then
    raise exception 'a donation record is immutable; only a missing receipt can be added';
  end if;
  return new;
end $$;
create trigger guard_donation before update or delete on wishtree.donations for each row execute function wishtree.guard_donation();

do $$ declare t text; begin
  for t in select tablename from pg_tables where schemaname = 'wishtree' loop
    execute format('alter table wishtree.%I enable row level security', t);
    execute format('revoke all on wishtree.%I from public', t);
  end loop;
end $$;

-- ------------------------------------------------------------------------------------------------ functions
create or replace function wishtree.auth(p_secret text) returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if p_secret is null or not exists (select 1 from wishtree.secrets s where s.name = 'server' and s.sha256_hex = encode(sha256(convert_to(p_secret, 'UTF8')), 'hex')) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
end $$;

create or replace function public.wt_rate(p_secret text, p_key text, p_capacity double precision, p_refill double precision) returns boolean language plpgsql security definer set search_path = '' as $$
declare v double precision;
begin
  perform wishtree.auth(p_secret);
  if random() < 0.01 then delete from wishtree.rate_buckets where at < now() - interval '1 day'; end if;
  insert into wishtree.rate_buckets as b (key, tokens, at) values (left(p_key, 160), p_capacity - 1, clock_timestamp())
  on conflict (key) do update set
    tokens = least(p_capacity, b.tokens + extract(epoch from clock_timestamp() - b.at) * p_refill) - 1, at = clock_timestamp()
    where least(p_capacity, b.tokens + extract(epoch from clock_timestamp() - b.at) * p_refill) >= 1
  returning tokens into v;
  return v is not null;
end $$;

create or replace function public.wt_kv_get(p_secret text, p_key text) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform wishtree.auth(p_secret); return (select value from wishtree.kv where key = p_key); end $$;
create or replace function public.wt_kv_set(p_secret text, p_key text, p_value jsonb) returns void language plpgsql security definer set search_path = '' as $$
begin perform wishtree.auth(p_secret);
  insert into wishtree.kv (key, value) values (p_key, p_value) on conflict (key) do update set value = excluded.value, updated_at = now(); end $$;
-- A lease so two overlapping cron runs cannot work at the same time.
create or replace function public.wt_lease(p_secret text, p_key text, p_seconds int) returns boolean language plpgsql security definer set search_path = '' as $$
declare ok text;
begin perform wishtree.auth(p_secret);
  insert into wishtree.kv as k (key, value) values ('lease:' || p_key, to_jsonb(extract(epoch from clock_timestamp()) + p_seconds))
  on conflict (key) do update set value = excluded.value, updated_at = now() where (k.value #>> '{}')::double precision < extract(epoch from clock_timestamp())
  returning key into ok;
  return ok is not null; end $$;

create or replace function public.wt_asset_put(p_secret text, p_id text, p_type text, p_b64 text) returns void language plpgsql security definer set search_path = '' as $$
begin perform wishtree.auth(p_secret); insert into wishtree.assets (id, content_type, body) values (p_id, p_type, decode(p_b64, 'base64')); end $$;
create or replace function public.wt_asset_get(p_secret text, p_id text) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform wishtree.auth(p_secret);
  return (select jsonb_build_object('type', content_type, 'b64', replace(encode(body, 'base64'), E'\n', '')) from wishtree.assets where id = p_id); end $$;

create or replace function public.wt_launch_insert(p_secret text, p_row jsonb) returns jsonb language plpgsql security definer set search_path = '' as $$
declare r wishtree.launches;
begin perform wishtree.auth(p_secret);
  insert into wishtree.launches (launch_hash, kind, network, creator_wallet, name, ticker, description, website, x, telegram, image_url, metadata_uri, shareholders, expires_at)
  values (p_row->>'launch_hash', p_row->>'kind', p_row->>'network', p_row->>'creator_wallet', p_row->>'name', p_row->>'ticker', p_row->>'description', p_row->>'website', p_row->>'x', p_row->>'telegram',
          p_row->>'image_url', p_row->>'metadata_uri', p_row->'shareholders', (p_row->>'expires_at')::timestamptz) returning * into r;
  return to_jsonb(r); end $$;
create or replace function public.wt_launch_get(p_secret text, p_by text, p_val text) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform wishtree.auth(p_secret);
  return (select to_jsonb(l) from wishtree.launches l where case p_by when 'hash' then l.launch_hash = p_val when 'mint' then l.mint = p_val when 'signature' then l.signature = p_val else false end); end $$;

-- Compare-and-set: applies the patch only if the launch is still in one of p_from (and, when given, still
-- bound to p_signature). Returns null when another request got there first.
create or replace function public.wt_launch_move(p_secret text, p_id uuid, p_from text[], p_patch jsonb, p_signature text default null) returns jsonb language plpgsql security definer set search_path = '' as $$
declare r wishtree.launches; p wishtree.launches;
begin perform wishtree.auth(p_secret);
  select * into r from wishtree.launches where id = p_id for update;
  if not found or not (r.state::text = any (p_from)) or (p_signature is not null and r.signature is distinct from p_signature) then return null; end if;
  p := jsonb_populate_record(r, p_patch);
  update wishtree.launches set state = p.state, mint = p.mint, message_hash = p.message_hash, last_valid_block_height = p.last_valid_block_height, signature = p.signature, signed_tx = p.signed_tx,
    fail_reason = p.fail_reason, first_submitted_at = coalesce(r.first_submitted_at, p.first_submitted_at), verified_at = p.verified_at, launched_at = p.launched_at,
    fee_status = p.fee_status, fee_proof = p.fee_proof, fee_checked_at = p.fee_checked_at
  where id = p_id returning * into r;
  insert into wishtree.audit (actor, action, detail) values ('server', 'launch:' || r.state, jsonb_build_object('id', r.id, 'mint', r.mint, 'signature', r.signature, 'reason', r.fail_reason));
  return to_jsonb(r); end $$;
create or replace function public.wt_launch_open(p_secret text, p_limit int) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform wishtree.auth(p_secret);
  return coalesce((select jsonb_agg(to_jsonb(l)) from (select * from wishtree.launches where state in ('submitted', 'confirmed') or (state in ('built', 'expired') and mint is not null and updated_at > now() - interval '2 days') order by updated_at limit p_limit) l), '[]'); end $$;
-- Round-robin list of verified tokens, least recently checked first.
create or replace function public.wt_tokens_due(p_secret text, p_what text, p_limit int) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform wishtree.auth(p_secret);
  return coalesce((select jsonb_agg(jsonb_build_object('mint', l.mint, 'shareholders', l.shareholders, 'fee_status', l.fee_status, 'pending_lamports', l.pending_lamports::text)) from (
    select * from wishtree.launches where state = 'verified' order by case p_what when 'fees' then fee_checked_at else pending_at end nulls first limit p_limit) l), '[]'); end $$;
create or replace function public.wt_tokens_update(p_secret text, p_rows jsonb) returns void language plpgsql security definer set search_path = '' as $$
begin perform wishtree.auth(p_secret);
  update wishtree.launches l set
    market = coalesce(r->'market', l.market), market_at = case when r ? 'market' then now() else l.market_at end,
    pending_lamports = case when r ? 'pending' then (r->>'pending')::numeric else l.pending_lamports end, pending_at = case when r ? 'pending' then now() else l.pending_at end,
    fee_status = coalesce(r->>'fee_status', l.fee_status), fee_proof = coalesce(r->'fee_proof', l.fee_proof), fee_checked_at = case when r ? 'fee_status' then now() else l.fee_checked_at end
  from jsonb_array_elements(p_rows) r where l.mint = r->>'mint' and l.state = 'verified'; end $$;

create or replace function wishtree.token_json(l wishtree.launches) returns jsonb language sql stable set search_path = '' as $$
  select (to_jsonb(l) - 'launch_hash' - 'signed_tx' - 'message_hash') || jsonb_build_object('pending_lamports', l.pending_lamports::text,
    'collected_total', coalesce(sum(p.total_lamports), 0)::text, 'collected_charity', coalesce(sum(p.charity_lamports), 0)::text, 'payouts', count(p.signature))
  from (select 1) one left join wishtree.payouts p on p.mint = l.mint $$;
create or replace function public.wt_tokens(p_secret text, p_mint text, p_search text, p_sort text, p_limit int, p_offset int) returns jsonb language plpgsql security definer set search_path = '' as $$
declare q text := nullif(replace(replace(replace(lower(coalesce(p_search, '')), '\', '\\'), '%', '\%'), '_', '\_'), '');
begin perform wishtree.auth(p_secret);
  return jsonb_build_object(
    'total', (select count(*) from wishtree.launches l where l.state = 'verified' and (p_mint is null or l.mint = p_mint) and (q is null or lower(l.name) like '%' || q || '%' or lower(l.ticker) like q || '%' or lower(l.mint) = q)),
    'tokens', coalesce((select jsonb_agg(t.j order by t.rn) from (
      select wishtree.token_json(l) j, row_number() over (order by
        case when p_sort = 'charity' then (select coalesce(sum(charity_lamports), 0) from wishtree.payouts p where p.mint = l.mint) end desc nulls last,
        case when p_sort = 'market_cap' then (l.market->>'marketCapSol')::double precision end desc nulls last,
        case when p_sort = 'volume' then (l.market->>'volume24hUsd')::double precision end desc nulls last, l.launched_at desc, l.mint) rn
      from wishtree.launches l where l.state = 'verified' and (p_mint is null or l.mint = p_mint) and (q is null or lower(l.name) like '%' || q || '%' or lower(l.ticker) like q || '%' or lower(l.mint) = q)
      order by rn limit least(p_limit, 100) offset p_offset) t), '[]')); end $$;

create or replace function public.wt_collection_open(p_secret text, p_mint text, p_expected text) returns uuid language plpgsql security definer set search_path = '' as $$
declare v uuid;
begin perform wishtree.auth(p_secret);
  insert into wishtree.collections (mint, expected_lamports) values (p_mint, p_expected::numeric) on conflict (mint) where state in ('open', 'sent') do nothing returning id into v;
  return v; end $$;
create or replace function public.wt_collection_move(p_secret text, p_id uuid, p_from text, p_to text, p_signature text, p_height bigint, p_note text) returns boolean language plpgsql security definer set search_path = '' as $$
begin perform wishtree.auth(p_secret);
  update wishtree.collections set state = p_to, signature = coalesce(p_signature, signature), last_valid_block_height = coalesce(p_height, last_valid_block_height), note = p_note, updated_at = now() where id = p_id and state = p_from;
  return found; end $$;
create or replace function public.wt_collections_active(p_secret text) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform wishtree.auth(p_secret);
  return coalesce((select jsonb_agg(jsonb_build_object('id', id, 'mint', mint, 'state', state, 'signature', signature, 'last_valid_block_height', last_valid_block_height, 'age_seconds', extract(epoch from now() - created_at))) from wishtree.collections where state in ('open', 'sent')), '[]'); end $$;

create or replace function public.wt_queue_add(p_secret text, p_rows jsonb, p_cursor jsonb) returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin perform wishtree.auth(p_secret);
  insert into wishtree.chain_queue (signature, slot, block_time, state) select r->>'signature', (r->>'slot')::bigint, to_timestamp((r->>'blockTime')::double precision), case when (r->>'failed')::boolean then 'ignored' else 'pending' end
    from jsonb_array_elements(p_rows) r on conflict (signature) do nothing;
  get diagnostics n = row_count;
  insert into wishtree.kv (key, value) values ('scan', p_cursor) on conflict (key) do update set value = excluded.value, updated_at = now();
  return n; end $$;
create or replace function public.wt_queue_next(p_secret text, p_limit int) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform wishtree.auth(p_secret);
  return coalesce((select jsonb_agg(q.signature order by q.slot) from (select signature, slot from wishtree.chain_queue where state = 'pending' order by attempts, slot limit p_limit) q), '[]'); end $$;
create or replace function public.wt_queue_fail(p_secret text, p_signature text, p_note text) returns void language plpgsql security definer set search_path = '' as $$
begin perform wishtree.auth(p_secret);
  update wishtree.chain_queue set attempts = attempts + 1, note = left(p_note, 300), state = case when attempts >= 20 then 'error' else state end where signature = p_signature and state = 'pending'; end $$;
-- Records one finalized treasury transaction. All rows land together, and replaying it changes nothing.
create or replace function public.wt_record_tx(p_secret text, p_tx jsonb) returns boolean language plpgsql security definer set search_path = '' as $$
begin perform wishtree.auth(p_secret);
  insert into wishtree.treasury_moves (signature, slot, block_time, delta_lamports, payout_lamports) values (p_tx->>'signature', (p_tx->>'slot')::bigint, to_timestamp((p_tx->>'blockTime')::double precision), (p_tx->>'delta')::numeric,
    (select coalesce(sum((e->>'charity')::numeric), 0) from jsonb_array_elements(p_tx->'payouts') e)) on conflict (signature) do nothing;
  if not found then update wishtree.chain_queue set state = 'done' where signature = p_tx->>'signature'; return false; end if;
  insert into wishtree.payouts (signature, ordinal, mint, slot, block_time, total_lamports, charity_lamports, creator_lamports, operations_lamports)
    select p_tx->>'signature', (e->>'ordinal')::int, e->>'mint', (p_tx->>'slot')::bigint, to_timestamp((p_tx->>'blockTime')::double precision), (e->>'total')::numeric, (e->>'charity')::numeric, (e->>'creator')::numeric, (e->>'operations')::numeric
    from jsonb_array_elements(p_tx->'payouts') e;
  insert into wishtree.chain_queue (signature, slot, state) values (p_tx->>'signature', (p_tx->>'slot')::bigint, 'done') on conflict (signature) do update set state = 'done';
  return true; end $$;

create or replace function wishtree.donation_json(d wishtree.donations) returns jsonb language sql stable set search_path = '' as $$ select to_jsonb(d) || jsonb_build_object('lamports', d.lamports::text) $$;
create or replace function public.wt_donation_add(p_secret text, p_signature text, p_destination text, p_lamports text, p_charity text) returns jsonb language plpgsql security definer set search_path = '' as $$
declare m wishtree.treasury_moves; d wishtree.donations;
begin perform wishtree.auth(p_secret);
  select * into m from wishtree.treasury_moves where signature = p_signature;
  if not found or p_lamports::numeric > -m.delta_lamports then raise exception 'not a treasury outflow of that size'; end if;
  insert into wishtree.donations (signature, lamports, destination, charity, sent_at) values (p_signature, p_lamports::numeric, p_destination, p_charity, m.block_time) on conflict (signature) do nothing returning * into d;
  if not found then return null; end if;
  insert into wishtree.audit (actor, action, detail) values ('admin', 'donation:add', wishtree.donation_json(d));
  return wishtree.donation_json(d); end $$;
create or replace function public.wt_donation_receipt(p_secret text, p_signature text, p_reference text, p_url text, p_at timestamptz) returns jsonb language plpgsql security definer set search_path = '' as $$
declare d wishtree.donations;
begin perform wishtree.auth(p_secret);
  update wishtree.donations set receipt_reference = p_reference, receipt_url = p_url, receipt_at = p_at where signature = p_signature and receipt_reference is null returning * into d;
  if not found then return null; end if;
  insert into wishtree.audit (actor, action, detail) values ('admin', 'donation:receipt', wishtree.donation_json(d));
  return wishtree.donation_json(d); end $$;

create or replace function public.wt_impact(p_secret text) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform wishtree.auth(p_secret);
  return (with v as (select * from wishtree.launches where state = 'verified'), p as (select p.* from wishtree.payouts p join v on v.mint = p.mint)
    select jsonb_build_object(
      'collected_total', (select coalesce(sum(total_lamports), 0)::text from p), 'collected_charity', (select coalesce(sum(charity_lamports), 0)::text from p),
      'pending_total', (select coalesce(sum(pending_lamports), 0)::text from v where fee_status = 'verified'),
      'pending_charity', (select coalesce(sum(floor(pending_lamports * ((shareholders->0->>'shareBps')::int) / 10000)), 0)::text from v where fee_status = 'verified'),
      'pending_as_of', (select min(pending_at) from v where fee_status = 'verified'),
      'verified', (select count(*) from v where fee_status = 'verified'), 'changed', (select count(*) from v where fee_status = 'changed'),
      'donated', (select coalesce(sum(lamports), 0)::text from wishtree.donations), 'receipted', (select coalesce(sum(lamports), 0)::text from wishtree.donations where receipt_reference is not null),
      'other_out', (select coalesce(sum(-m.delta_lamports), 0)::text from wishtree.treasury_moves m where m.delta_lamports < 0 and not exists (select 1 from wishtree.donations d where d.signature = m.signature)),
      'queue_pending', (select count(*) from wishtree.chain_queue where state = 'pending'), 'queue_error', (select count(*) from wishtree.chain_queue where state = 'error'),
      'treasury', (select jsonb_build_object('value', value, 'at', updated_at) from wishtree.kv where key = 'treasury_balance'),
      'donations', coalesce((select jsonb_agg(wishtree.donation_json(d) order by d.sent_at desc nulls last) from (select * from wishtree.donations order by sent_at desc nulls last limit 200) d), '[]'))); end $$;
create or replace function public.wt_leaderboard(p_secret text, p_limit int) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform wishtree.auth(p_secret);
  return coalesce((select jsonb_agg(to_jsonb(t) order by t.charity desc, t.first_at, t.mint) from (
    select l.mint, l.name, l.ticker, l.image_url, sum(p.charity_lamports) charity, sum(p.charity_lamports)::text charity_lamports, count(*) payouts, min(p.slot) first_at
    from wishtree.launches l join wishtree.payouts p on p.mint = l.mint where l.state = 'verified' and l.fee_status = 'verified' group by l.id having sum(p.charity_lamports) > 0 order by charity desc, first_at, l.mint limit least(p_limit, 100)) t), '[]'); end $$;
create or replace function public.wt_payouts(p_secret text, p_limit int) returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform wishtree.auth(p_secret);
  return coalesce((select jsonb_agg(jsonb_build_object('signature', p.signature, 'mint', p.mint, 'at', p.block_time, 'total', p.total_lamports::text, 'charity', p.charity_lamports::text, 'creator', p.creator_lamports::text, 'operations', p.operations_lamports::text) order by p.slot desc, p.ordinal)
    from (select p.* from wishtree.payouts p join wishtree.launches l on l.mint = p.mint and l.state = 'verified' order by p.slot desc, p.ordinal limit least(p_limit, 200)) p), '[]'); end $$;
create or replace function public.wt_audit(p_secret text, p_actor text, p_action text, p_detail jsonb) returns void language plpgsql security definer set search_path = '' as $$
begin perform wishtree.auth(p_secret); insert into wishtree.audit (actor, action, detail) values (p_actor, p_action, p_detail); end $$;

-- Only the wt_* functions are callable from the API, and each checks the secret first.
do $$ declare f record; begin
  for f in select p.oid::regprocedure sig, n.nspname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'wishtree' or (n.nspname = 'public' and p.proname like 'wt\_%') loop
    execute format('revoke all on function %s from public', f.sig);
    if f.nspname = 'public' and exists (select 1 from pg_roles where rolname = 'anon') then execute format('grant execute on function %s to anon', f.sig); end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then execute format('revoke all on function %s from authenticated', f.sig); end if;
  end loop;
end $$;
