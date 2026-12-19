-- BookVault 3.1 | Run ONCE after V3 Foundations. No credentials belong here.
-- Test on a separate project first. Re-running aborts at CREATE SCHEMA.
begin;
set local lock_timeout = '8s';
create schema bv_finance;
revoke all on schema bv_finance from public, anon, authenticated, service_role;
do $$
begin
 if exists(select 1 from pg_class c where c.oid in ('public.books'::regclass,
    'public.tenant_members'::regclass,'public.tenants'::regclass,'public.profiles'::regclass,
    'public.book_purchases'::regclass,'public.payment_events'::regclass,'storage.objects'::regclass)
    and not c.relrowsecurity) then raise exception 'Check V3 and Storage RLS before installing payments'; end if;
 if exists(select from public.books b join public.tenants t on split_part(b.storage_path,'/',1)=t.id::text where b.storage_path ~* '^[0-9a-f-]{36}/[0-9a-f-]{36}/'
 and (split_part(b.storage_path,'/',1)<>b.tenant_id::text or split_part(b.storage_path,'/',2)<>b.id::text))
 then raise exception 'Audit mismatched V3 book file paths before installing payments'; end if;
 if not exists (select 1 from storage.buckets where id='book-files' and public is false)
 then raise exception 'book-files must exist and be private'; end if;
 if exists (select 1 from public.books where price_ngn='NaN'::numeric)
 then raise exception 'Correct invalid prices before migrating'; end if;
 if exists (select storage_path from public.books group by storage_path having count(*)>1)
 then raise exception 'Resolve duplicate private file paths before migrating'; end if;
end $$;

-- One account for all stores. No automatic elevation of catalogue administrators.
create table bv_finance.config (
 singleton boolean primary key default true check(singleton),
 reviewer uuid not null references auth.users(id) on delete restrict,
 mode text not null check(mode in ('test','live')),
 enabled boolean not null default true
);
create table bv_finance.orders (
 ref text primary key default 'bv-' || gen_random_uuid()::text,
 buyer uuid not null, tenant uuid not null references public.tenants(id),
 book uuid not null, title text not null, email text not null,
 mode text not null check(mode in ('test','live')),
 rate_bps integer not null default 500 check(rate_bps=500),
 gross bigint not null check(gross>0),
 created_at timestamptz not null default now(), checkout_url text,
 verified_at timestamptz, fee bigint check(fee between 0 and gross),
 commission bigint check(commission between 0 and gross-fee),
 net bigint generated always as (gross-fee-commission) stored,
 purchase uuid unique references public.book_purchases(id) on delete restrict,
 issue text, reversed_at timestamptz, resolution text,
 check (verified_at is null or (fee is not null and commission is not null))
);
create index bv_orders_account on bv_finance.orders(buyer,book,created_at desc);
create index bv_orders_tenant on bv_finance.orders(tenant,verified_at desc);
create index bv_orders_book on bv_finance.orders(book,created_at desc);
create table bv_finance.withdrawals (
 id uuid primary key, tenant uuid not null references public.tenants(id),
 requested_by uuid not null, amount bigint not null check(amount>0),
 bank text not null, beneficiary text, account_no text check(account_no ~ '^[0-9]{10}$'),
 last4 text not null, created_at timestamptz not null default now(),
 state text not null default 'pending' check(state in ('pending','processing','paid','rejected')),
 started_by uuid, started_at timestamptz, closed_by uuid, closed_at timestamptz,
 payment_ref text, reason text,
 check ((state='paid') = (payment_ref is not null)),
 check ((state in ('pending','processing')) = (account_no is not null))
);
create unique index bv_payout_ref on bv_finance.withdrawals(lower(payment_ref)) where payment_ref is not null;
create index bv_requests on bv_finance.withdrawals(tenant,created_at desc);
create index bv_queue on bv_finance.withdrawals(state,created_at);
alter table bv_finance.config enable row level security;
alter table bv_finance.orders enable row level security;
alter table bv_finance.withdrawals enable row level security;
revoke all on all tables in schema bv_finance from public,anon,authenticated,service_role;

create function bv_finance.configure(p_reviewer uuid,p_mode text)
returns void language plpgsql set search_path='' as $$
begin
 if not exists(select from auth.users where id=p_reviewer and email_confirmed_at is not null)
 then raise exception 'Choose an existing confirmed Supabase Auth user'; end if;
 if exists(select from bv_finance.config where mode<>p_mode) then
   raise exception 'Use separate databases for test and live transactions';
 end if;
 insert into bv_finance.config(reviewer,mode) values(p_reviewer,p_mode)
 on conflict(singleton) do update set reviewer=excluded.reviewer;
end $$;

create function bv_finance.owner_of(t uuid) returns boolean language sql stable set search_path='' as $$
 select exists (select from public.tenant_members where tenant_id=t and user_id=auth.uid() and role='owner')
$$;
create function bv_finance.reviewer() returns boolean language sql stable set search_path='' as $$
 select exists(select from bv_finance.config where reviewer=auth.uid())
$$;

-- Only the buyer can read their own purchase records over the Data API.
-- Store owners get aggregate and redacted data through explicit functions.
drop policy if exists "buyers and tenant admins read purchases" on public.book_purchases;
create policy "buyer receipts" on public.book_purchases for select to authenticated using(buyer_id=(select auth.uid()));
create policy "private receipts" on public.book_purchases as restrictive for select to authenticated using(buyer_id=(select auth.uid()));
revoke all on public.book_purchases,public.payment_events,public.tenant_members,public.profiles from public,anon,authenticated;
grant select on public.book_purchases,public.tenant_members,public.profiles to authenticated;
revoke all on public.public_books,public.admin_books from public,anon,authenticated;
grant select on public.public_books to authenticated,anon;
grant select on public.admin_books to authenticated;

-- Trusted checkout functions. Prices, identity, attribution and fees never come from browser state.
create function public.bv_prepare(p_buyer uuid,p_book uuid,p_expected bigint,p_mode text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare cfg bv_finance.config; b public.books; o bv_finance.orders; mail text; k bigint;
begin
 select * into cfg from bv_finance.config where enabled and mode=p_mode;
 if not found then return '{"error":"disabled"}'; end if;
 select lower(trim(email)) into mail from auth.users where id=p_buyer and email_confirmed_at is not null;
 if mail is null then return '{"error":"confirm"}'; end if;
 perform pg_advisory_xact_lock(hashtextextended(p_buyer::text,1));
 select * into b from public.books where id=p_book and is_published and is_paid for share;
 if not found or exists(select from public.book_purchases where buyer_id=p_buyer and book_id=p_book and status='paid')
 or exists(select from public.tenant_members where tenant_id=b.tenant_id and user_id=p_buyer and role in ('owner','admin'))
 or exists(select from public.profiles where id=p_buyer and is_admin)
 then return '{"error":"unavailable"}'; end if;
 k:=(b.price_ngn*100)::bigint;
 if k is distinct from p_expected then return '{"error":"price"}'; end if;
 select * into o from bv_finance.orders where buyer=p_buyer and book=p_book and verified_at is null
 and gross=k and mode=p_mode and email=mail and tenant=b.tenant_id and issue is null and reversed_at is null
 and created_at>now()-interval '20 minutes' order by created_at desc limit 1;
 if found and o.checkout_url is not null then
   return jsonb_build_object('url',o.checkout_url,'ref',o.ref);
 end if;
 if found and o.created_at>now()-interval '45 seconds' then return '{"error":"busy"}'; end if;
 if (select count(*) from bv_finance.orders where buyer=p_buyer and created_at>now()-interval '1 hour')>=30
 then return '{"error":"busy"}'; end if;
 insert into bv_finance.orders(buyer,book,tenant,title,email,gross,mode)
 values(p_buyer,p_book,b.tenant_id,b.title,mail,k,cfg.mode) returning * into o;
 return jsonb_build_object('ref',o.ref,'amount',o.gross,'email',o.email);
end $$;

create function public.bv_link(p_ref text,p_url text)
returns boolean language plpgsql security definer set search_path='' as $$
begin
 update bv_finance.orders set checkout_url=p_url where ref=p_ref and verified_at is null and checkout_url is null and issue is null and reversed_at is null;
 return found;
end $$;

create function public.bv_lookup(p_ref text,p_buyer uuid,p_mode text)
returns jsonb language sql stable security definer set search_path='' as $$
 select jsonb_build_object('book',book,'email',email,'amount',gross)
 from bv_finance.orders where ref=p_ref and (p_buyer is null or buyer=p_buyer) and mode=p_mode
$$;

-- Serialize sales, disputes and payout accounting per storefront. Multiple callbacks
-- for the same reference are harmless. A second distinct charge needs review.
create function public.bv_confirm(p_ref text,p_mode text,p_amount bigint,p_fee bigint,p_email text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare o bv_finance.orders; pid uuid; problem text;
begin
 select * into strict o from bv_finance.orders where ref=p_ref;
 perform pg_advisory_xact_lock(hashtextextended(o.tenant::text,2));
 select * into strict o from bv_finance.orders where ref=p_ref for update;
 if o.mode is distinct from p_mode or o.gross is distinct from p_amount or p_fee is null or
    p_fee not between 0 and o.gross or lower(trim(p_email)) is distinct from o.email then
   raise exception 'Payment mismatch'; end if;
 if o.verified_at is null and o.reversed_at is null then
   problem:=o.issue;
   perform 1 from public.books where id=o.book and tenant_id=o.tenant for share;
   if not found or not exists(select from auth.users where id=o.buyer) then problem:='Missing book or buyer';
   elsif exists(select from public.book_purchases where buyer_id=o.buyer and book_id=o.book and status='paid') then
     problem:='Duplicate payment';
   else
     insert into public.book_purchases(tenant_id,book_id,buyer_id,amount_ngn,status,provider,provider_reference,paid_at)
     values(o.tenant,o.book,o.buyer,o.gross/100.0,'paid','paystack',o.ref,now()) returning id into pid;
   end if;
   update bv_finance.orders set purchase=pid,verified_at=now(),fee=p_fee,
     commission=round((o.gross-p_fee)::numeric * o.rate_bps/10000)::bigint,
     checkout_url=null,issue=problem
   where ref=p_ref returning * into o;
   insert into public.payment_events(provider,provider_event_id,event_type,purchase_id,processed_at)
   values('paystack',o.ref,'charge.success',pid,now());
 end if;
 return jsonb_build_object('book',o.book,'state',case when o.reversed_at is not null then 'reversed'
   when o.issue is not null or o.purchase is null then 'review' else 'paid' end);
end $$;

-- Hold the whole sale for reconciliation on a refund or dispute. Replay-safe.
create function public.bv_hold(p_ref text,p_event text,p_key text,p_mode text)
returns void language plpgsql security definer set search_path='' as $$
declare o bv_finance.orders;
begin
 select * into o from bv_finance.orders where ref=p_ref and mode=p_mode;
 if not found then return; end if;
 perform pg_advisory_xact_lock(hashtextextended(o.tenant::text,2));
 insert into public.payment_events(provider,provider_event_id,event_type,purchase_id,processed_at)
 values('paystack',p_ref||':'||p_event||':'||p_key,p_event,o.purchase,now()) on conflict do nothing;
 if found then
   update bv_finance.orders set issue=coalesce(issue,p_event),checkout_url=null where ref=p_ref and reversed_at is null;
 end if;
end $$;

-- SQL Editor only. Reconcile against Paystack first. Partial refunds remain held.
create function bv_finance.resolve(p_ref text,p_action text,p_note text)
returns void language plpgsql set search_path='' as $$
declare o bv_finance.orders;
begin
 select * into strict o from bv_finance.orders where ref=p_ref;
 perform pg_advisory_xact_lock(hashtextextended(o.tenant::text,2));
 select * into strict o from bv_finance.orders where ref=p_ref and reversed_at is null for update;
 if length(trim(coalesce(p_note,'')))<5 then raise exception 'Provide reconciliation evidence'; end if;
 if p_action='reverse' then
   update public.book_purchases set status='refunded',updated_at=now() where id=o.purchase;
   update bv_finance.orders set reversed_at=now(),issue=null,resolution=p_note,checkout_url=null where ref=p_ref;
 elsif p_action='release' and o.issue is not null and o.purchase is not null then
   update bv_finance.orders set issue=null,resolution=p_note where ref=p_ref;
 else raise exception 'Only reverse or release a reconciled sale'; end if;
end $$;

create function bv_finance.totals(t uuid)
returns table(gross bigint,fees bigint,commission bigint,earned bigint,held bigint,reserved bigint,paid bigint,available bigint)
language sql stable set search_path='' as $$
 with s as (
   select coalesce(sum(gross),0)::bigint g,coalesce(sum(fee),0)::bigint f,
   coalesce(sum(commission),0)::bigint c,coalesce(sum(net),0)::bigint n,
   coalesce(sum(net) filter(where issue is not null),0)::bigint h
   from bv_finance.orders where tenant=t and purchase is not null and reversed_at is null
 ), w as (
   select coalesce(sum(amount) filter(where state in ('pending','processing')),0)::bigint r,
   coalesce(sum(amount) filter(where state='paid'),0)::bigint p from bv_finance.withdrawals where tenant=t
 ) select g,f,c,n,h,r,p,n-h-r-p from s,w
$$;

-- A returning buyer can recover the latest checkout even after closing the tab.
create function public.bv_latest(p_book uuid)
returns text language sql stable security definer set search_path='' as $$
 select ref from bv_finance.orders where buyer=auth.uid() and book=p_book
   and (checkout_url is not null or verified_at is not null) order by created_at desc limit 1
$$;
revoke all on function public.bv_latest(uuid) from public,anon,service_role;
grant execute on function public.bv_latest(uuid) to authenticated;

-- A role badge is never authority. Every operation below checks auth.uid() again.
create function public.bv_access()
returns jsonb language sql stable security definer set search_path='' as $$
 select jsonb_build_object('reviewer',bv_finance.reviewer(),
  'mode',(select mode from bv_finance.config),'enabled',coalesce((select enabled from bv_finance.config),false),
  'pending',case when bv_finance.reviewer() then (select count(*) from bv_finance.withdrawals where state in ('pending','processing')) end)
$$;

create function public.bv_wallet(p_tenant uuid,p_offset integer default 0)
returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
 if not bv_finance.owner_of(p_tenant) then raise exception 'Publisher owner access required'; end if;
 return jsonb_build_object('totals',(select to_jsonb(x) from bv_finance.totals(p_tenant) x),
 'sales',coalesce((select jsonb_agg(x) from (
   select title,gross,fee,commission,net,verified_at,case when reversed_at is not null then 'Reversed'
    when issue is not null then 'On hold' else 'Verified' end as status
   from bv_finance.orders where tenant=p_tenant and purchase is not null order by verified_at desc,ref
   limit 20 offset greatest(0,p_offset)
 ) x),'[]'::jsonb),
 'requests',coalesce((select jsonb_agg(x) from (
   select id,amount,bank,last4,created_at,state,payment_ref,reason,closed_at
   from bv_finance.withdrawals where tenant=p_tenant order by created_at desc,id
   limit 20 offset greatest(0,p_offset)
 ) x),'[]'::jsonb));
end $$;

create function public.bv_request(p_tenant uuid,p_id uuid,p_amount bigint,p_bank text,p_name text,p_account text)
returns uuid language plpgsql security definer set search_path='' as $$
declare existing bv_finance.withdrawals;
begin
 if not bv_finance.owner_of(p_tenant) then raise exception 'Publisher owner access required'; end if;
 if not exists(select from bv_finance.config where enabled) then raise exception 'Withdrawals are paused'; end if;
 if bv_finance.reviewer() then raise exception 'Use a separate publisher and reviewer account'; end if;
 if p_amount is null or p_amount<=0 or length(trim(coalesce(p_bank,''))) not between 2 and 80
 or length(trim(coalesce(p_name,''))) not between 2 and 120 or coalesce(p_account,'') !~ '^[0-9]{10}$'
 then raise exception 'Provide a valid amount, bank, account name and 10-digit account number'; end if;
 perform pg_advisory_xact_lock(hashtextextended(p_tenant::text,2));
 select * into existing from bv_finance.withdrawals where id=p_id;
 if found then
  if existing.requested_by=auth.uid() and existing.tenant=p_tenant and existing.amount=p_amount
    and existing.last4=right(p_account,4) and existing.bank=trim(p_bank) then return p_id; end if;
  raise exception 'Refresh your withdrawal history before retrying';
 end if;
 if p_amount>(select available from bv_finance.totals(p_tenant)) then raise exception 'Insufficient available earnings'; end if;
 insert into bv_finance.withdrawals(id,tenant,requested_by,amount,bank,beneficiary,account_no,last4)
 values(p_id,p_tenant,auth.uid(),p_amount,trim(p_bank),trim(p_name),p_account,right(p_account,4));
 return p_id;
end $$;

create function public.bv_queue(p_closed boolean default false,p_offset integer default 0)
returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
 if not bv_finance.reviewer() then raise exception 'Designated reviewer only'; end if;
 return jsonb_build_object('requests',coalesce((select jsonb_agg(x) from (
   select w.id,t.name,t.slug,w.tenant,w.amount,w.bank,w.last4,w.created_at,w.state,w.payment_ref,w.reason,w.closed_at,
     (select available<0 from bv_finance.totals(w.tenant)) as blocked
   from bv_finance.withdrawals w join public.tenants t on t.id=w.tenant
   where (w.closed_at is not null)=p_closed order by case when p_closed then w.closed_at end desc,w.created_at,w.id
   limit 20 offset greatest(0,p_offset)) x),'[]'::jsonb),
 'issues',coalesce((select jsonb_agg(x) from (
   select ref,issue,gross from bv_finance.orders where issue is not null order by created_at limit 20 offset greatest(0,p_offset)
 ) x),'[]'::jsonb));
end $$;

create function public.bv_destination(p_id uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
 if not bv_finance.reviewer() then raise exception 'Designated reviewer only'; end if;
 return (select jsonb_build_object('bank',bank,'name',beneficiary,'account',account_no)
 from bv_finance.withdrawals where id=p_id and state='processing' and requested_by<>auth.uid());
end $$;

create function public.bv_review(p_id uuid,p_from text,p_to text,p_note text)
returns void language plpgsql security definer set search_path='' as $$
declare w bv_finance.withdrawals; note text:=trim(coalesce(p_note,''));
begin
 perform 1 from bv_finance.config where reviewer=auth.uid() for share;
 if not found then raise exception 'Designated reviewer only'; end if;
 select * into strict w from bv_finance.withdrawals where id=p_id;
 perform pg_advisory_xact_lock(hashtextextended(w.tenant::text,2));
 select * into strict w from bv_finance.withdrawals where id=p_id for update;
 if w.requested_by=auth.uid() then raise exception 'Self-review is disabled'; end if;
 if w.state is distinct from p_from or w.closed_at is not null then raise exception 'Request already changed. Refresh the queue'; end if;
 if p_to in ('processing','paid') and (select available from bv_finance.totals(w.tenant))<0 then
   raise exception 'Earnings on hold. Reconcile before paying'; end if;
 if p_to='processing' and w.state='pending' then
   update bv_finance.withdrawals set state=p_to,started_by=auth.uid(),started_at=now() where id=p_id;
 elsif p_to='paid' and w.state='processing' and length(note) between 4 and 100 then
   update bv_finance.withdrawals set state=p_to,closed_by=auth.uid(),closed_at=now(),payment_ref=note,
     account_no=null,beneficiary=null where id=p_id;
 elsif p_to='rejected' and length(note) between 3 and 240 then
   update bv_finance.withdrawals set state=p_to,closed_by=auth.uid(),closed_at=now(),reason=note,
     account_no=null,beneficiary=null where id=p_id;
 else raise exception 'Invalid transition, transfer reference or rejection reason'; end if;
exception when unique_violation then raise exception 'That payment reference has already been recorded';
end $$;

revoke all on all functions in schema bv_finance from public,anon,authenticated,service_role;
do $$
declare fn regprocedure;
begin
 foreach fn in array array[
   'public.bv_prepare(uuid,uuid,bigint,text)'::regprocedure,'public.bv_link(text,text)'::regprocedure,
   'public.bv_lookup(text,uuid,text)'::regprocedure,'public.bv_confirm(text,text,bigint,bigint,text)'::regprocedure,
   'public.bv_hold(text,text,text,text)'::regprocedure
 ] loop
   execute format('revoke all on function %s from public,anon,authenticated',fn);
   execute format('grant execute on function %s to service_role',fn);
 end loop;
 foreach fn in array array[
   'public.bv_access()'::regprocedure,'public.bv_wallet(uuid,integer)'::regprocedure,
   'public.bv_request(uuid,uuid,bigint,text,text,text)'::regprocedure,
   'public.bv_queue(boolean,integer)'::regprocedure,'public.bv_destination(uuid)'::regprocedure,
   'public.bv_review(uuid,text,text,text)'::regprocedure
 ] loop
   execute format('revoke all on function %s from public,anon,service_role',fn);
   execute format('grant execute on function %s to authenticated',fn);
 end loop;
end $$;

-- The original V3 policies allowed linking someone else's path to a free row.
-- Keep legacy files in place. Validate all new paths and preserve paid entitlements.
create unique index bv_private_file on public.books(storage_path);
create function bv_finance.guard_book() returns trigger language plpgsql security definer set search_path='' as $$
declare prefix text;
begin
 if tg_op='DELETE' then
   if exists(select from public.book_purchases where book_id=old.id)
      or exists(select from bv_finance.orders where book=old.id and created_at>now()-interval '1 day')
   then raise exception 'This title has a purchase or recent checkout. Unpublish it instead'; end if;
   return old;
 end if;
 if tg_op='UPDATE' and (new.id<>old.id or new.tenant_id<>old.tenant_id)
 then raise exception 'Book ownership cannot be reassigned'; end if;
 if new.price_ngn='NaN'::numeric then raise exception 'Invalid book price'; end if;
 prefix:='^'||new.tenant_id::text||'/'||new.id::text||'/[A-Za-z0-9_-][A-Za-z0-9_.-]*$';
 if tg_op='INSERT' or new.storage_path is distinct from old.storage_path then
   if new.storage_path !~ prefix or not exists(select from storage.objects where bucket_id='book-files' and name=new.storage_path)
   then raise exception 'Upload this book to its own private path first'; end if;
 end if;
 if new.cover_path is not null and (tg_op='INSERT' or new.cover_path is distinct from old.cover_path) then
   if new.cover_path !~ prefix or not exists(select from storage.objects where bucket_id='book-covers' and name=new.cover_path)
   then raise exception 'Invalid cover path'; end if;
 end if;
 return new;
end $$;
revoke all on function bv_finance.guard_book() from public,anon,authenticated;
create trigger bv_book_guard before insert or update or delete on public.books
for each row execute function bv_finance.guard_book();

create or replace function public.is_published_book_file(p_name text)
returns boolean language sql stable security definer set search_path='' as $$
 select auth.uid() is not null and exists(
   select from public.books b where b.storage_path=p_name and (
    (b.is_published and (not b.is_paid or public.bookvault_can_manage_tenant(b.tenant_id)))
    or exists(select from public.book_purchases p where p.book_id=b.id and p.buyer_id=auth.uid() and p.status='paid')))
$$;
create function public.bv_unlinked(p_name text,p_bucket text)
returns boolean language sql stable security definer set search_path='' as $$
 select public.bookvault_can_manage_storage_object(p_name,p_bucket) and not exists(
   select from public.books where (p_bucket='book-files' and storage_path=p_name)
      or (p_bucket='book-covers' and cover_path=p_name))
$$;
revoke all on function public.bv_unlinked(text,text) from public,anon;
grant execute on function public.bv_unlinked(text,text) to authenticated;
create policy "bv private read guard" on storage.objects as restrictive for select to authenticated
using (bucket_id<>'book-files' or public.is_published_book_file(name) or public.bookvault_can_manage_storage_object(name,bucket_id));
create policy "bv no anonymous files" on storage.objects as restrictive for select to anon using(bucket_id<>'book-files');
create policy "bv no anonymous insert" on storage.objects as restrictive for insert to anon with check(bucket_id not in ('book-files','book-covers'));
create policy "bv no anonymous delete" on storage.objects as restrictive for delete to anon using(bucket_id not in ('book-files','book-covers'));
create policy "bv no object replacement" on storage.objects as restrictive for update to anon,authenticated
using(bucket_id not in ('book-files','book-covers')) with check(bucket_id not in ('book-files','book-covers'));
create policy "bv scoped upload" on storage.objects as restrictive for insert to authenticated
with check(bucket_id not in ('book-files','book-covers') or public.bv_unlinked(name,bucket_id));
create policy "bv protect active files" on storage.objects as restrictive for delete to authenticated
using(bucket_id not in ('book-files','book-covers') or public.bv_unlinked(name,bucket_id));

create or replace function public.get_book_file_for_reading(p_book_id uuid)
returns table(storage_path text,file_format text)
language plpgsql security definer set search_path='' as $$
begin
 return query select b.storage_path,b.file_format from public.books b
 where b.id=p_book_id and public.is_published_book_file(b.storage_path);
 if not found then raise exception 'Sign in and check your access to this title'; end if;
end $$;
create or replace function public.request_book_download(p_book_id uuid,p_format text)
returns table(storage_path text,file_format text)
language plpgsql security definer set search_path='' as $$
begin
 return query select b.storage_path,b.file_format from public.books b
 where b.id=p_book_id and b.file_format=p_format and public.is_published_book_file(b.storage_path);
 if not found then raise exception 'Sign in and check your access to this format'; end if;
 insert into public.download_events(book_id,user_id,format) values(p_book_id,auth.uid(),p_format);
end $$;

create or replace view public.public_books with (security_invoker=false) as
select b.id,b.title,b.author,b.category,b.description,b.file_format,b.file_size,b.created_at,b.cover_path,
  array[b.file_format]::text[] as formats,
  (select count(*) from public.download_events d where d.book_id=b.id) as download_count,
  b.isbn,
  coalesce((select round(avg(r.rating)::numeric,1) from public.book_reviews r where r.book_id=b.id and r.is_approved=true),0)::numeric as rating_average,
  (select count(*) from public.book_reviews r where r.book_id=b.id and r.is_approved=true) as review_count,
  b.tenant_id,t.name as tenant_name,t.slug as tenant_slug,b.is_paid,b.price_ngn,
  (not b.is_paid or public.bookvault_can_manage_tenant(b.tenant_id) or exists(select 1 from public.book_purchases p where p.book_id=b.id and p.buyer_id=(select auth.uid()) and p.status='paid')) as can_access,
  b.is_published,
  exists(select 1 from public.book_purchases p where p.book_id=b.id and p.buyer_id=(select auth.uid()) and p.status='paid') as purchased
from public.books b join public.tenants t on t.id=b.tenant_id
where b.is_published=true or exists(select 1 from public.book_purchases p
  where p.book_id=b.id and p.buyer_id=(select auth.uid()) and p.status='paid');

create or replace view public.admin_books with (security_invoker=false,security_barrier=true) as
select b.id,b.title,b.author,b.category,b.description,b.storage_path,b.cover_path,b.file_format,
  b.file_size,b.is_published,b.created_at,b.updated_at,array[b.file_format]::text[] as formats,
  (select count(*) from public.download_events d where d.book_id=b.id) as download_count,
  (select count(distinct d.user_id) from public.download_events d where d.book_id=b.id) as unique_downloaders,
  b.isbn,b.tenant_id,t.name as tenant_name,t.slug as tenant_slug,b.is_paid,b.price_ngn
from public.books b join public.tenants t on t.id=b.tenant_id
where public.bookvault_can_manage_tenant(b.tenant_id);

notify pgrst, 'reload schema';
commit;
