-- Run this SQL once in your Supabase Dashboard -> SQL Editor

-- 1. Expenses table (one row per logged expense, scoped to each user)
create table if not exists public.expenses (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  item text not null,
  price numeric not null check (price >= 0),
  category text not null check (
    category in ('Housing', 'Groceries', 'Transport', 'Health', 'Loans', 'others')
  ),
  expense_date date not null default current_date,
  notes text,
  source text not null default 'web' check (source in ('web', 'csv', 'telegram')),
  confidence numeric not null default 1,
  dedupe_hash text,
  created_at timestamptz not null default now()
);

create index if not exists expenses_user_date_idx
  on public.expenses (user_id, expense_date desc);

create unique index if not exists expenses_user_dedupe_idx
  on public.expenses (user_id, dedupe_hash)
  where dedupe_hash is not null;

alter table public.expenses enable row level security;

create policy "Users can view their own expenses"
  on public.expenses for select
  using (auth.uid() = user_id);

create policy "Users can insert their own expenses"
  on public.expenses for insert
  with check (auth.uid() = user_id);

create policy "Users can update their own expenses"
  on public.expenses for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "Users can delete their own expenses"
  on public.expenses for delete
  using (auth.uid() = user_id);


-- 2. Merchant rules table (learns when a user fixes a category)
create table if not exists public.merchant_rules (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  keyword text not null,
  category text not null check (
    category in ('Housing', 'Groceries', 'Transport', 'Health', 'Loans', 'others')
  ),
  created_at timestamptz not null default now(),
  unique (user_id, keyword)
);

alter table public.merchant_rules enable row level security;

create policy "Users can view their own merchant rules"
  on public.merchant_rules for select
  using (auth.uid() = user_id);

create policy "Users can insert their own merchant rules"
  on public.merchant_rules for insert
  with check (auth.uid() = user_id);

create policy "Users can update their own merchant rules"
  on public.merchant_rules for update
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create policy "Users can delete their own merchant rules"
  on public.merchant_rules for delete
  using (auth.uid() = user_id);


-- 3. Telegram account linking tables (used in Step 3)
create table if not exists public.telegram_links (
  telegram_chat_id bigint primary key,
  user_id uuid not null unique references auth.users(id) on delete cascade,
  telegram_username text,
  linked_at timestamptz not null default now()
);

alter table public.telegram_links enable row level security;

create policy "Users can view their own telegram link"
  on public.telegram_links for select
  using (auth.uid() = user_id);

create policy "Users can delete their own telegram link"
  on public.telegram_links for delete
  using (auth.uid() = user_id);


create table if not exists public.telegram_link_codes (
  code text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  expires_at timestamptz not null
);

alter table public.telegram_link_codes enable row level security;

create policy "Users can manage their own telegram link codes"
  on public.telegram_link_codes for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);
