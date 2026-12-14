create table if not exists public.pastel_data (
  user_id uuid primary key references auth.users (id) on delete cascade,
  payload jsonb not null default '{"customers":[],"movements":[]}'::jsonb,
  revision bigint not null default 1,
  updated_at timestamptz not null default now()
);

alter table public.pastel_data enable row level security;
revoke all on public.pastel_data from anon;
grant select, insert, update, delete on public.pastel_data to authenticated;

drop policy if exists "Users can read their own pastel data" on public.pastel_data;
drop policy if exists "Users can create their own pastel data" on public.pastel_data;
drop policy if exists "Users can update their own pastel data" on public.pastel_data;
drop policy if exists "Users can delete their own pastel data" on public.pastel_data;

create policy "Users can read their own pastel data"
  on public.pastel_data for select to authenticated
  using (auth.uid() = user_id);
create policy "Users can create their own pastel data"
  on public.pastel_data for insert to authenticated
  with check (auth.uid() = user_id);
create policy "Users can update their own pastel data"
  on public.pastel_data for update to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "Users can delete their own pastel data"
  on public.pastel_data for delete to authenticated
  using (auth.uid() = user_id);

