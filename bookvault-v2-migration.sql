-- BookVault V2 additive migration
-- Run in Supabase SQL Editor AFTER the current BookVault setup/fixes.
-- This migration preserves existing books, uploads, users, download analytics, and Storage policies.

create extension if not exists pgcrypto;

alter table public.books add column if not exists isbn text;
create index if not exists books_isbn_idx on public.books (isbn) where isbn is not null;

create table if not exists public.book_favorites (
  user_id uuid not null references auth.users(id) on delete cascade,
  book_id uuid not null references public.books(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, book_id)
);

create table if not exists public.reading_progress (
  user_id uuid not null references auth.users(id) on delete cascade,
  book_id uuid not null references public.books(id) on delete cascade,
  file_format text not null check (file_format in ('PDF','EPUB')),
  current_page integer not null default 1 check (current_page >= 1),
  total_pages integer check (total_pages is null or total_pages >= 1),
  progress_percent numeric(5,2) not null default 0 check (progress_percent between 0 and 100),
  epub_cfi text,
  updated_at timestamptz not null default now(),
  primary key (user_id, book_id)
);
create index if not exists reading_progress_user_updated_idx on public.reading_progress(user_id, updated_at desc);

create table if not exists public.book_reviews (
  id uuid primary key default gen_random_uuid(),
  book_id uuid not null references public.books(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  reviewer_name text not null default 'Reader' check (char_length(reviewer_name) between 1 and 80),
  rating integer not null check (rating between 1 and 5),
  review_text text not null default '' check (char_length(review_text) <= 2000),
  is_approved boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (book_id, user_id)
);
create index if not exists book_reviews_public_idx on public.book_reviews(book_id, is_approved, created_at desc);

alter table public.book_favorites enable row level security;
alter table public.reading_progress enable row level security;
alter table public.book_reviews enable row level security;

-- SECURITY DEFINER helper avoids reader RLS recursion when checking publication state.
create or replace function public.bookvault_is_published(p_book_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.books b where b.id = p_book_id and b.is_published = true);
$$;
revoke all on function public.bookvault_is_published(uuid) from public;
grant execute on function public.bookvault_is_published(uuid) to anon, authenticated;

-- Reader-owned favourites.
drop policy if exists "read own book favorites" on public.book_favorites;
create policy "read own book favorites" on public.book_favorites
for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists "add own book favorites" on public.book_favorites;
create policy "add own book favorites" on public.book_favorites
for insert to authenticated with check (
  user_id = (select auth.uid()) and public.bookvault_is_published(book_id)
);
drop policy if exists "update own book favorites" on public.book_favorites;
create policy "update own book favorites" on public.book_favorites
for update to authenticated using (user_id = (select auth.uid()))
with check (user_id = (select auth.uid()));
drop policy if exists "remove own book favorites" on public.book_favorites;
create policy "remove own book favorites" on public.book_favorites
for delete to authenticated using (user_id = (select auth.uid()));

-- Reader-owned progress; a reader cannot write another account's progress.
drop policy if exists "read own reading progress" on public.reading_progress;
create policy "read own reading progress" on public.reading_progress
for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists "insert own reading progress" on public.reading_progress;
create policy "insert own reading progress" on public.reading_progress
for insert to authenticated with check (
  user_id = (select auth.uid()) and public.bookvault_is_published(book_id)
);
drop policy if exists "update own reading progress" on public.reading_progress;
create policy "update own reading progress" on public.reading_progress
for update to authenticated using (user_id = (select auth.uid()))
with check (user_id = (select auth.uid()));
drop policy if exists "delete own reading progress" on public.reading_progress;
create policy "delete own reading progress" on public.reading_progress
for delete to authenticated using (user_id = (select auth.uid()));

-- Public may read approved reviews for published books. Signed-in users can manage only their own review.
drop policy if exists "read approved book reviews" on public.book_reviews;
create policy "read approved book reviews" on public.book_reviews
for select to anon, authenticated using (
  is_approved = true and public.bookvault_is_published(book_id)
  or user_id = (select auth.uid())
);
drop policy if exists "insert own book review" on public.book_reviews;
create policy "insert own book review" on public.book_reviews
for insert to authenticated with check (
  user_id = (select auth.uid()) and public.bookvault_is_published(book_id)
);
drop policy if exists "update own book review" on public.book_reviews;
create policy "update own book review" on public.book_reviews
for update to authenticated using (user_id = (select auth.uid()))
with check (user_id = (select auth.uid()));
drop policy if exists "delete own book review" on public.book_reviews;
create policy "delete own book review" on public.book_reviews
for delete to authenticated using (user_id = (select auth.uid()));

-- Keep the public catalogue metadata-only. New columns are appended so the view remains replaceable.
create or replace view public.public_books
with (security_invoker = false)
as
select
  b.id, b.title, b.author, b.category, b.description, b.file_format,
  b.file_size, b.created_at, b.cover_path,
  array[b.file_format]::text[] as formats,
  (select count(*) from public.download_events d where d.book_id = b.id) as download_count,
  b.isbn,
  coalesce((select round(avg(r.rating)::numeric, 1) from public.book_reviews r where r.book_id = b.id and r.is_approved = true), 0)::numeric as rating_average,
  (select count(*) from public.book_reviews r where r.book_id = b.id and r.is_approved = true) as review_count
from public.books b
where b.is_published = true;

-- Append ISBN to the existing admin view while preserving its current columns.
create or replace view public.admin_books
with (security_invoker = true)
as
select b.id,b.title,b.author,b.category,b.description,b.storage_path,b.cover_path,b.file_format,
 b.file_size,b.is_published,b.created_at,b.updated_at,
 array[b.file_format]::text[] as formats,
 (select count(*) from public.download_events d where d.book_id=b.id) as download_count,
 (select count(distinct d.user_id) from public.download_events d where d.book_id=b.id) as unique_downloaders,
 b.isbn
from public.books b
where exists (select 1 from public.profiles p where p.id=(select auth.uid()) and p.is_admin=true);

-- Reading RPC exposes a published file path only to a signed-in user. It does not log a download.
create or replace function public.get_book_file_for_reading(p_book_id uuid)
returns table(storage_path text, file_format text)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then raise exception 'Sign in to read this book.'; end if;
  return query
    select b.storage_path, b.file_format
    from public.books b
    where b.id = p_book_id and b.is_published = true;
  if not found then raise exception 'This book is not available.'; end if;
end;
$$;

revoke all on function public.get_book_file_for_reading(uuid) from public, anon;
grant execute on function public.get_book_file_for_reading(uuid) to authenticated;

grant select, insert, update, delete on public.book_favorites to authenticated;
grant select, insert, update, delete on public.reading_progress to authenticated;
grant select on public.book_reviews to anon, authenticated;
grant insert, update, delete on public.book_reviews to authenticated;
grant select on public.public_books to anon, authenticated;
grant select on public.admin_books to authenticated;
grant select on public.download_events to authenticated;

-- NOTE: Do not make book-files public. Keep the existing secure Storage policies and signed-URL flow.
