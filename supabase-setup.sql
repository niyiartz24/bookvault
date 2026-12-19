-- BookVault Supabase setup
-- Run this entire script in Supabase Dashboard -> SQL Editor.
-- IMPORTANT: create a separate administrator account in Auth first.
-- Do not expose the service_role key in browser code.

create extension if not exists pgcrypto;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text,
  is_admin boolean not null default false,
  created_at timestamptz not null default now()
);

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, display_name)
  values (new.id, coalesce(new.raw_user_meta_data ->> 'display_name', ''))
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_new_user();

create table if not exists public.books (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(title) between 1 and 180),
  author text check (author is null or char_length(author) <= 160),
  category text check (category is null or char_length(category) <= 80),
  description text check (description is null or char_length(description) <= 3000),
  storage_path text not null,
  cover_path text,
  file_format text not null check (file_format in ('PDF','EPUB')),
  file_size bigint not null default 0 check (file_size >= 0),
  is_published boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.download_events (
  id bigint generated always as identity primary key,
  book_id uuid not null references public.books(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  format text not null check (format in ('PDF','EPUB')),
  requested_at timestamptz not null default now()
);

create index if not exists books_published_created_idx on public.books (is_published, created_at desc);
create index if not exists download_events_book_idx on public.download_events (book_id, requested_at desc);
create index if not exists download_events_user_idx on public.download_events (user_id);

-- Reader accounts can only read their own profile. Admin status is never user-editable.
alter table public.profiles enable row level security;
alter table public.books enable row level security;
alter table public.download_events enable row level security;

drop policy if exists "profiles read own or admin" on public.profiles;
drop policy if exists "profiles read own profile" on public.profiles;
-- A user (including an admin) only needs to read their own profile row to learn
-- their is_admin flag. Avoid querying profiles from its own RLS policy, which
-- causes PostgreSQL's infinite-recursion error.
create policy "profiles read own profile" on public.profiles
for select to authenticated
using (id = (select auth.uid()));

drop policy if exists "admins update books" on public.books;
create policy "admins update books" on public.books
for all to authenticated
using (exists (select 1 from public.profiles p where p.id = (select auth.uid()) and p.is_admin = true))
with check (exists (select 1 from public.profiles p where p.id = (select auth.uid()) and p.is_admin = true));

drop policy if exists "users read own download events" on public.download_events;
create policy "users read own download events" on public.download_events
for select to authenticated
using (user_id = (select auth.uid()));

-- Public view contains published metadata, aggregate counts, and signed cover URLs.
-- Cover URLs are generated below as short-lived URLs by a database view? No: the app
-- uses the private cover bucket only through admin uploads. To display covers publicly,
-- use the public book-covers bucket, with no upload permissions for ordinary users.
create or replace view public.public_books
with (security_invoker = false)
as
select
  b.id, b.title, b.author, b.category, b.description, b.file_format,
  b.file_size, b.created_at,
  b.cover_path,
  coalesce((select array_agg(distinct x.format order by x.format)
    from (select b.file_format as format) x), array[]::text[]) as formats,
  (select count(*) from public.download_events d where d.book_id = b.id) as download_count
from public.books b
where b.is_published = true;

-- The client builds public cover URLs from cover_path using Supabase Storage getPublicUrl().

-- Admin-only book view and aggregate stats.
create or replace view public.admin_books
with (security_invoker = true)
as
select b.id,b.title,b.author,b.category,b.description,b.storage_path,b.cover_path,b.file_format,
 b.file_size,b.is_published,b.created_at,b.updated_at,
 array[b.file_format]::text[] as formats,
 (select count(*) from public.download_events d where d.book_id=b.id) as download_count,
 (select count(distinct d.user_id) from public.download_events d where d.book_id=b.id) as unique_downloaders
from public.books b
where exists (select 1 from public.profiles p where p.id=(select auth.uid()) and p.is_admin=true);

-- Counted download request. The caller cannot choose a storage path; it is looked up by book ID.
create or replace function public.request_book_download(p_book_id uuid, p_format text)
returns table(storage_path text, file_format text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_path text;
  v_format text;
begin
  if auth.uid() is null then
    raise exception 'Sign in to download books.';
  end if;
  if p_format not in ('PDF','EPUB') then
    raise exception 'Unsupported book format.';
  end if;

  select b.storage_path, b.file_format
    into v_path, v_format
  from public.books b
  where b.id = p_book_id
    and b.is_published = true
    and b.file_format = p_format;

  if v_path is null then
    raise exception 'This book format is not available.';
  end if;

  insert into public.download_events (book_id,user_id,format)
  values (p_book_id, auth.uid(), p_format);

  return query select v_path, v_format;
end;
$$;

create or replace function public.admin_book_stats()
returns table(published_books bigint,total_downloads bigint,unique_readers bigint)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.profiles p where p.id = auth.uid() and p.is_admin = true) then
    raise exception 'Administrator access required.';
  end if;
  return query
  select
    (select count(*) from public.books b where b.is_published = true),
    (select count(*) from public.download_events),
    (select count(distinct d.user_id) from public.download_events d);
end;
$$;

create or replace function public.admin_delete_book(p_book_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.profiles p where p.id = auth.uid() and p.is_admin = true) then
    raise exception 'Administrator access required.';
  end if;
  delete from public.books where id = p_book_id;
end;
$$;

revoke all on function public.request_book_download(uuid,text) from public, anon;
grant execute on function public.request_book_download(uuid,text) to authenticated;
revoke all on function public.admin_book_stats() from public, anon;
grant execute on function public.admin_book_stats() to authenticated;
revoke all on function public.admin_delete_book(uuid) from public, anon;
grant execute on function public.admin_delete_book(uuid) to authenticated;

grant select on public.public_books to anon, authenticated;
grant select on public.admin_books to authenticated;
grant select on public.profiles to authenticated;
grant select on public.download_events to authenticated;
grant select, insert, update, delete on public.books to authenticated;

-- Storage buckets. The book-files bucket is PRIVATE; browser downloads use short-lived signed URLs.
insert into storage.buckets (id,name,public,file_size_limit,allowed_mime_types)
values ('book-files','book-files',false,41943040,array['application/pdf','application/epub+zip'])
on conflict (id) do update set public=false,file_size_limit=41943040,allowed_mime_types=array['application/pdf','application/epub+zip'];

-- Cover bucket is public so covers can be displayed without exposing book files.
insert into storage.buckets (id,name,public,file_size_limit,allowed_mime_types)
values ('book-covers','book-covers',true,3145728,array['image/jpeg','image/png','image/webp'])
on conflict (id) do update set public=true,file_size_limit=3145728,allowed_mime_types=array['image/jpeg','image/png','image/webp'];

drop policy if exists "admins upload book files" on storage.objects;
create policy "admins upload book files" on storage.objects
for insert to authenticated
with check (bucket_id = 'book-files' and exists (
  select 1 from public.profiles p where p.id = (select auth.uid()) and p.is_admin = true
));
-- SECURITY DEFINER helper lets reader Storage policies check publication without
-- requiring ordinary readers to query the admin-protected public.books table.
create or replace function public.is_published_book_file(p_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.books b where b.storage_path = p_name and b.is_published = true);
$$;
revoke all on function public.is_published_book_file(text) from public, anon;
grant execute on function public.is_published_book_file(text) to authenticated;

-- Signed URLs work for published files without making book-files public.
drop policy if exists "read published book files" on storage.objects;
create policy "read published book files" on storage.objects
for select to authenticated
using (
  bucket_id = 'book-files'
  and (
    exists (select 1 from public.profiles p where p.id = (select auth.uid()) and p.is_admin = true)
    or public.is_published_book_file(name)
  )
);

drop policy if exists "admins update book files" on storage.objects;
create policy "admins update book files" on storage.objects
for update to authenticated
using (bucket_id = 'book-files' and exists (select 1 from public.profiles p where p.id=(select auth.uid()) and p.is_admin=true))
with check (bucket_id = 'book-files' and exists (select 1 from public.profiles p where p.id=(select auth.uid()) and p.is_admin=true));
drop policy if exists "admins delete book files" on storage.objects;
create policy "admins delete book files" on storage.objects
for delete to authenticated
using (bucket_id = 'book-files' and exists (select 1 from public.profiles p where p.id=(select auth.uid()) and p.is_admin=true));

drop policy if exists "admins upload covers" on storage.objects;
create policy "admins upload covers" on storage.objects
for insert to authenticated
with check (bucket_id = 'book-covers' and exists (select 1 from public.profiles p where p.id=(select auth.uid()) and p.is_admin=true));
drop policy if exists "admins update covers" on storage.objects;
create policy "admins update covers" on storage.objects
for update to authenticated
using (bucket_id = 'book-covers' and exists (select 1 from public.profiles p where p.id=(select auth.uid()) and p.is_admin=true))
with check (bucket_id = 'book-covers' and exists (select 1 from public.profiles p where p.id=(select auth.uid()) and p.is_admin=true));
drop policy if exists "admins delete covers" on storage.objects;
create policy "admins delete covers" on storage.objects
for delete to authenticated
using (bucket_id = 'book-covers' and exists (select 1 from public.profiles p where p.id=(select auth.uid()) and p.is_admin=true));

-- Public read is only for the cover bucket; no public read policy for book-files.
drop policy if exists "public read book covers" on storage.objects;
create policy "public read book covers" on storage.objects
for select to anon, authenticated using (bucket_id = 'book-covers');

-- ADMIN BOOTSTRAP (do this manually AFTER creating your account):
-- 1. Sign up through BookVault or Supabase Authentication.
-- 2. Find your user's UUID in Authentication -> Users.
-- 3. Replace YOUR_USER_UUID and run:
-- update public.profiles set is_admin = true where id = 'YOUR_USER_UUID';
-- Never let the public signup form set is_admin.
