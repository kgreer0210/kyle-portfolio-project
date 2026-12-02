-- Client setup: mobile numbers for each client contact.
--
-- A text to the Business number is matched to a client by the sender's
-- number, so every number is stored in E.164 and is unique across all
-- clients. Admins manage the numbers; members of an organization can read
-- their own organization's numbers and nobody else's.

create table if not exists public.contact_phone_numbers (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  contact_name text not null check (char_length(btrim(contact_name)) between 1 and 200),
  phone_e164 text not null check (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  constraint contact_phone_numbers_phone_e164_key unique (phone_e164)
);

create index if not exists contact_phone_numbers_organization_id_idx
  on public.contact_phone_numbers (organization_id);

drop trigger if exists set_contact_phone_numbers_updated_at on public.contact_phone_numbers;
create trigger set_contact_phone_numbers_updated_at
before update on public.contact_phone_numbers
for each row execute function public.set_updated_at();

alter table public.contact_phone_numbers enable row level security;

drop policy if exists "contact_phone_numbers_admin_manage" on public.contact_phone_numbers;
create policy "contact_phone_numbers_admin_manage"
on public.contact_phone_numbers for all to authenticated
using (public.is_admin()) with check (public.is_admin());

drop policy if exists "contact_phone_numbers_member_select" on public.contact_phone_numbers;
create policy "contact_phone_numbers_member_select"
on public.contact_phone_numbers for select to authenticated
using (public.is_organization_member(organization_id));

-- The signed-in connection reads this table (the admin client page, the
-- quick-add screen); RLS above decides which rows. Writes go through the
-- service role (replace_contact_phones). Grant explicitly: new tables don't
-- get default grants on every project.
revoke all on table public.contact_phone_numbers from anon, authenticated;
grant select on table public.contact_phone_numbers to authenticated;
