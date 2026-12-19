-- BookVault V3 foundations: multi-tenant storefronts and paid/free book access.
-- Additive migration for an existing BookVault V2 installation. Back up first.
-- Run in Supabase SQL Editor. Never put service-role credentials in browser code.

create extension if not exists pgcrypto;

create table if not exists public.tenants (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(trim(name)) between 2 and 100),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(slug) between 2 and 80),
  description text check (description is null or char_length(description) <= 1200),
  logo_url text,
  primary_color text not null default '#7566c6' check (primary_color ~ '^#[0-9A-Fa-f]{6}$'),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.tenant_members (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'admin' check (role in ('owner','admin','editor')),
  created_at timestamptz not null default now(),
  primary key (tenant_id, user_id)
);
create index if not exists tenant_members_user_idx on public.tenant_members(user_id, tenant_id);

-- Create a legacy storefront and attach existing books without changing their file paths.
insert into public.tenants(name,slug,description)
values ('BookVault Library','bookvault','Original BookVault library and migrated legacy catalogue.')
on conflict (slug) do nothing;

alter table public.books add column if not exists tenant_id uuid references public.tenants(id) on delete restrict;
alter table public.books add column if not exists is_paid boolean not null default false;
alter table public.books add column if not exists price_ngn numeric(12,2) not null default 0;
alter table public.books add column if not exists isbn text;

update public.books
set tenant_id = (select t.id from public.tenants t where t.slug='bookvault')
where tenant_id is null;
update public.books set is_paid=false, price_ngn=0 where is_paid is null or price_ngn is null;
alter table public.books alter column tenant_id set not null;

do $$
begin
  if not exists (select 1 from pg_constraint where conname='books_price_consistency_check' and conrelid='public.books'::regclass) then
    alter table public.books add constraint books_price_consistency_check
      check ((is_paid = true and price_ngn > 0) or (is_paid = false and price_ngn = 0));
  end if;
end $$;
create unique index if not exists books_id_tenant_unique on public.books(id,tenant_id);
create index if not exists books_tenant_published_created_idx on public.books(tenant_id,is_published,created_at desc);
create index if not exists books_isbn_idx on public.books(isbn) where isbn is not null;

-- Existing global admins remain platform administrators and are also members of the legacy tenant.
insert into public.tenant_members(tenant_id,user_id,role)
select t.id,p.id,'owner'
from public.profiles p cross join public.tenants t
where p.is_admin=true and t.slug='bookvault'
on conflict (tenant_id,user_id) do nothing;

create table if not exists public.book_purchases (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete restrict,
  book_id uuid not null references public.books(id) on delete restrict,
  buyer_id uuid not null references auth.users(id) on delete restrict,
  amount_ngn numeric(12,2) not null check (amount_ngn > 0),
  currency text not null default 'NGN' check (currency='NGN'),
  status text not null default 'pending' check (status in ('pending','paid','failed','refunded','cancelled')),
  provider text,
  provider_reference text,
  created_at timestamptz not null default now(),
  paid_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint book_purchases_book_tenant_fk foreign key (book_id,tenant_id) references public.books(id,tenant_id) on delete restrict
);
create unique index if not exists book_purchases_provider_ref_unique
  on public.book_purchases(provider,provider_reference) where provider is not null and provider_reference is not null;
create index if not exists book_purchases_buyer_status_idx on public.book_purchases(buyer_id,status,created_at desc);
create index if not exists book_purchases_book_status_idx on public.book_purchases(book_id,status);

-- Reserved for future verified server-side webhook idempotency. No browser access is granted.
create table if not exists public.payment_events (
  id bigint generated always as identity primary key,
  provider text not null,
  provider_event_id text not null,
  event_type text not null,
  purchase_id uuid references public.book_purchases(id) on delete set null,
  payload jsonb not null default '{}'::jsonb,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  unique(provider,provider_event_id)
);

create or replace function public.bookvault_can_access_tenant(p_tenant_id uuid)
returns boolean language sql stable security definer set search_path=''
as $$
  select exists(select 1 from public.profiles p where p.id=(select auth.uid()) and p.is_admin=true)
      or exists(select 1 from public.tenant_members m where m.tenant_id=p_tenant_id and m.user_id=(select auth.uid()));
$$;

create or replace function public.bookvault_can_manage_tenant(p_tenant_id uuid)
returns boolean language sql stable security definer set search_path=''
as $$
  select exists(select 1 from public.profiles p where p.id=(select auth.uid()) and p.is_admin=true)
      or exists(select 1 from public.tenant_members m where m.tenant_id=p_tenant_id and m.user_id=(select auth.uid()) and m.role in ('owner','admin'));
$$;

revoke all on function public.bookvault_can_access_tenant(uuid) from public, anon;
revoke all on function public.bookvault_can_manage_tenant(uuid) from public, anon;
grant execute on function public.bookvault_can_access_tenant(uuid) to authenticated;
grant execute on function public.bookvault_can_manage_tenant(uuid) to authenticated,anon;

create or replace function public.create_bookvault_tenant(p_name text,p_slug text,p_description text default null)
returns table(id uuid,name text,slug text)
language plpgsql security definer set search_path=''
as $$
declare v_id uuid; v_slug text;
begin
  if (select auth.uid()) is null then raise exception 'Sign in to create a bookstore.'; end if;
  if p_name is null or char_length(trim(p_name)) < 2 or char_length(trim(p_name)) > 100 then raise exception 'Store name must be 2 to 100 characters.'; end if;
  v_slug := lower(trim(p_slug));
  if v_slug !~ '^[a-z0-9]+(-[a-z0-9]+)*$' or char_length(v_slug) not between 2 and 80 then raise exception 'Use a 2–80 character slug with lowercase letters, numbers and single hyphens.'; end if;
  insert into public.tenants(name,slug,description,created_by)
  values(trim(p_name),v_slug,nullif(trim(coalesce(p_description,'')),''),(select auth.uid()))
  returning tenants.id into v_id;
  insert into public.tenant_members(tenant_id,user_id,role) values(v_id,(select auth.uid()),'owner');
  return query select t.id,t.name,t.slug from public.tenants t where t.id=v_id;
end;
$$;
revoke all on function public.create_bookvault_tenant(text,text,text) from public, anon;
grant execute on function public.create_bookvault_tenant(text,text,text) to authenticated;

alter table public.tenants enable row level security;
alter table public.tenant_members enable row level security;
alter table public.books enable row level security;
alter table public.book_purchases enable row level security;
alter table public.payment_events enable row level security;

-- Replace the old global-admin-only books policy with tenant-aware policies.
drop policy if exists "admins update books" on public.books;
drop policy if exists "tenant members read their books" on public.books;
drop policy if exists "tenant admins insert books" on public.books;
drop policy if exists "tenant admins update books" on public.books;
drop policy if exists "tenant admins delete books" on public.books;
create policy "tenant members read their books" on public.books for select to authenticated
using (public.bookvault_can_access_tenant(tenant_id));
create policy "tenant admins insert books" on public.books for insert to authenticated
with check (public.bookvault_can_manage_tenant(tenant_id));
create policy "tenant admins update books" on public.books for update to authenticated
using (public.bookvault_can_manage_tenant(tenant_id)) with check (public.bookvault_can_manage_tenant(tenant_id));
create policy "tenant admins delete books" on public.books for delete to authenticated
using (public.bookvault_can_manage_tenant(tenant_id));

-- Tenant profile and membership reads. Membership cannot be self-assigned through table writes.
drop policy if exists "tenant members read accessible tenants" on public.tenants;
create policy "tenant members read accessible tenants" on public.tenants for select to authenticated
using (public.bookvault_can_access_tenant(id));
drop policy if exists "tenant admins update tenant profile" on public.tenants;
create policy "tenant admins update tenant profile" on public.tenants for update to authenticated
using (public.bookvault_can_manage_tenant(id)) with check (public.bookvault_can_manage_tenant(id));
drop policy if exists "read own tenant memberships" on public.tenant_members;
create policy "read own tenant memberships" on public.tenant_members for select to authenticated
using (user_id=(select auth.uid()) or exists(select 1 from public.profiles p where p.id=(select auth.uid()) and p.is_admin=true));

-- Purchase records are readable by their buyer and the tenant's admins. Browser users cannot mark a purchase paid.
drop policy if exists "buyers and tenant admins read purchases" on public.book_purchases;
create policy "buyers and tenant admins read purchases" on public.book_purchases for select to authenticated
using (buyer_id=(select auth.uid()) or public.bookvault_can_manage_tenant(tenant_id));
revoke all on public.book_purchases from anon, authenticated;
grant select on public.book_purchases to authenticated;
revoke all on public.payment_events from anon, authenticated;

-- Storage helpers support both legacy paths and new tenant-scoped paths: tenant-id/book-id/file.
create or replace function public.bookvault_can_manage_storage_object(p_name text,p_bucket text)
returns boolean language plpgsql stable security definer set search_path=''
as $$
declare v_tenant uuid;
begin
  select b.tenant_id into v_tenant from public.books b
  where (p_bucket='book-files' and b.storage_path=p_name) or (p_bucket='book-covers' and b.cover_path=p_name)
  limit 1;
  if v_tenant is not null then return public.bookvault_can_manage_tenant(v_tenant); end if;
  begin v_tenant := split_part(p_name,'/',1)::uuid;
  exception when others then return false;
  end;
  return public.bookvault_can_manage_tenant(v_tenant);
end;
$$;
revoke all on function public.bookvault_can_manage_storage_object(text,text) from public,anon;
grant execute on function public.bookvault_can_manage_storage_object(text,text) to authenticated;

create or replace function public.is_published_book_file(p_name text)
returns boolean language sql stable security definer set search_path=''
as $$
  select exists (
    select 1 from public.books b
    where b.storage_path=p_name and b.is_published=true
      and (b.is_paid=false or public.bookvault_can_manage_tenant(b.tenant_id) or exists (
        select 1 from public.book_purchases p where p.book_id=b.id and p.buyer_id=(select auth.uid()) and p.status='paid'
      ))
  );
$$;
revoke all on function public.is_published_book_file(text) from public,anon;
grant execute on function public.is_published_book_file(text) to authenticated;

drop policy if exists "admins upload book files" on storage.objects;
drop policy if exists "read published book files" on storage.objects;
drop policy if exists "admins update book files" on storage.objects;
drop policy if exists "admins delete book files" on storage.objects;
drop policy if exists "admins upload covers" on storage.objects;
drop policy if exists "admins update covers" on storage.objects;
drop policy if exists "admins delete covers" on storage.objects;
create policy "tenant admins upload book files" on storage.objects for insert to authenticated
with check (bucket_id='book-files' and public.bookvault_can_manage_storage_object(name,bucket_id));
create policy "read accessible published book files" on storage.objects for select to authenticated
using (bucket_id='book-files' and (
  public.bookvault_can_manage_storage_object(name,bucket_id) or public.is_published_book_file(name)
));
create policy "tenant admins update book files" on storage.objects for update to authenticated
using (bucket_id='book-files' and public.bookvault_can_manage_storage_object(name,bucket_id))
with check (bucket_id='book-files' and public.bookvault_can_manage_storage_object(name,bucket_id));
create policy "tenant admins delete book files" on storage.objects for delete to authenticated
using (bucket_id='book-files' and public.bookvault_can_manage_storage_object(name,bucket_id));
create policy "tenant admins upload covers" on storage.objects for insert to authenticated
with check (bucket_id='book-covers' and public.bookvault_can_manage_storage_object(name,bucket_id));
create policy "tenant admins update covers" on storage.objects for update to authenticated
using (bucket_id='book-covers' and public.bookvault_can_manage_storage_object(name,bucket_id))
with check (bucket_id='book-covers' and public.bookvault_can_manage_storage_object(name,bucket_id));
create policy "tenant admins delete covers" on storage.objects for delete to authenticated
using (bucket_id='book-covers' and public.bookvault_can_manage_storage_object(name,bucket_id));
-- Preserve the existing public cover bucket; book-files stays PRIVATE.

-- Public catalogue remains metadata-only and is shared across all tenant storefronts.
create or replace view public.public_books with (security_invoker=false) as
select b.id,b.title,b.author,b.category,b.description,b.file_format,b.file_size,b.created_at,b.cover_path,
  array[b.file_format]::text[] as formats,
  (select count(*) from public.download_events d where d.book_id=b.id) as download_count,
  b.isbn,
  coalesce((select round(avg(r.rating)::numeric,1) from public.book_reviews r where r.book_id=b.id and r.is_approved=true),0)::numeric as rating_average,
  (select count(*) from public.book_reviews r where r.book_id=b.id and r.is_approved=true) as review_count,
  b.tenant_id,t.name as tenant_name,t.slug as tenant_slug,b.is_paid,b.price_ngn,
  (not b.is_paid or public.bookvault_can_manage_tenant(b.tenant_id) or exists(select 1 from public.book_purchases p where p.book_id=b.id and p.buyer_id=(select auth.uid()) and p.status='paid')) as can_access
from public.books b join public.tenants t on t.id=b.tenant_id
where b.is_published=true;

create or replace view public.admin_books with (security_invoker=true) as
select b.id,b.title,b.author,b.category,b.description,b.storage_path,b.cover_path,b.file_format,
  b.file_size,b.is_published,b.created_at,b.updated_at,array[b.file_format]::text[] as formats,
  (select count(*) from public.download_events d where d.book_id=b.id) as download_count,
  (select count(distinct d.user_id) from public.download_events d where d.book_id=b.id) as unique_downloaders,
  b.isbn,b.tenant_id,t.name as tenant_name,t.slug as tenant_slug,b.is_paid,b.price_ngn
from public.books b join public.tenants t on t.id=b.tenant_id
where public.bookvault_can_access_tenant(b.tenant_id);

grant select on public.public_books to anon,authenticated;
grant select on public.admin_books to authenticated;
grant select,insert,update,delete on public.books to authenticated;
grant select,update on public.tenants to authenticated;
grant select on public.tenant_members to authenticated;

-- Remove the legacy zero-argument global stats RPC so tenant admins cannot call a cross-tenant aggregate.
drop function if exists public.admin_book_stats();

-- Download and browser-reader RPCs now enforce paid/free access before exposing a private path.
create or replace function public.request_book_download(p_book_id uuid,p_format text)
returns table(storage_path text,file_format text)
language plpgsql security definer set search_path=''
as $$
declare v_path text; v_format text; v_paid boolean;
begin
  if (select auth.uid()) is null then raise exception 'Sign in to download books.'; end if;
  if p_format not in ('PDF','EPUB') then raise exception 'Unsupported book format.'; end if;
  select b.storage_path,b.file_format,b.is_paid into v_path,v_format,v_paid
  from public.books b where b.id=p_book_id and b.is_published=true and b.file_format=p_format;
  if v_path is null then raise exception 'This book format is not available.'; end if;
  if v_paid and not public.bookvault_can_manage_tenant((select b.tenant_id from public.books b where b.id=p_book_id))
     and not exists(select 1 from public.book_purchases p where p.book_id=p_book_id and p.buyer_id=(select auth.uid()) and p.status='paid') then
    raise exception 'This is a paid book. A verified purchase is required. Checkout is not enabled yet.';
  end if;
  insert into public.download_events(book_id,user_id,format) values(p_book_id,(select auth.uid()),p_format);
  return query select v_path,v_format;
end;
$$;

create or replace function public.get_book_file_for_reading(p_book_id uuid)
returns table(storage_path text,file_format text)
language plpgsql security definer set search_path=''
as $$
declare v_path text; v_format text; v_paid boolean;
begin
  if (select auth.uid()) is null then raise exception 'Sign in to read this book.'; end if;
  select b.storage_path,b.file_format,b.is_paid into v_path,v_format,v_paid
  from public.books b where b.id=p_book_id and b.is_published=true;
  if v_path is null then raise exception 'This book is not available.'; end if;
  if v_paid and not public.bookvault_can_manage_tenant((select b.tenant_id from public.books b where b.id=p_book_id))
     and not exists(select 1 from public.book_purchases p where p.book_id=p_book_id and p.buyer_id=(select auth.uid()) and p.status='paid') then
    raise exception 'This is a paid book. A verified purchase is required. Checkout is not enabled yet.';
  end if;
  return query select v_path,v_format;
end;
$$;

create or replace function public.admin_book_stats(p_tenant_id uuid)
returns table(published_books bigint,total_downloads bigint,unique_readers bigint)
language plpgsql security definer set search_path=''
as $$
begin
  if not public.bookvault_can_manage_tenant(p_tenant_id) then raise exception 'Administrator access to this bookstore is required.'; end if;
  return query select
    (select count(*) from public.books b where b.tenant_id=p_tenant_id and b.is_published=true),
    (select count(*) from public.download_events d join public.books b on b.id=d.book_id where b.tenant_id=p_tenant_id),
    (select count(distinct d.user_id) from public.download_events d join public.books b on b.id=d.book_id where b.tenant_id=p_tenant_id);
end;
$$;

create or replace function public.admin_delete_book(p_book_id uuid)
returns void language plpgsql security definer set search_path=''
as $$
declare v_tenant uuid;
begin
  select b.tenant_id into v_tenant from public.books b where b.id=p_book_id;
  if v_tenant is null then raise exception 'Book not found.'; end if;
  if not public.bookvault_can_manage_tenant(v_tenant) then raise exception 'Administrator access to this book is required.'; end if;
  delete from public.books where id=p_book_id;
end;
$$;

revoke all on function public.request_book_download(uuid,text) from public,anon;
grant execute on function public.request_book_download(uuid,text) to authenticated;
revoke all on function public.get_book_file_for_reading(uuid) from public,anon;
grant execute on function public.get_book_file_for_reading(uuid) to authenticated;
revoke all on function public.admin_book_stats(uuid) from public,anon;
grant execute on function public.admin_book_stats(uuid) to authenticated;
revoke all on function public.admin_delete_book(uuid) from public,anon;
grant execute on function public.admin_delete_book(uuid) to authenticated;

-- Important: payment status must only be changed by trusted server-side payment verification.
-- No frontend insert/update policies are granted for book_purchases or payment_events.
