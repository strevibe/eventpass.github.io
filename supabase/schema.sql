create table if not exists public.events (
  id text primary key,
  name text not null,
  venue text not null default '',
  starts_at text not null,
  capacity integer not null default 0,
  status text not null default 'published',
  created_at text not null,
  deleted_at text,
  flyer_path text,
  finalized_at text
);

create table if not exists public.promoters (
  id text primary key,
  event_id text not null references public.events(id) on delete cascade,
  name text not null,
  code text not null unique,
  created_at text not null
);
create index if not exists promoters_event_idx on public.promoters (event_id, name);

create table if not exists public.tickets (
  id text primary key,
  event_id text not null references public.events(id),
  attendee text not null,
  phone text not null default '',
  category text not null default 'General',
  price_minor integer not null default 0,
  ticket_kind text not null default 'sale' check (ticket_kind in ('sale','courtesy')),
  promoter text not null default '',
  promoter_code text not null default '',
  token text not null unique,
  token_cipher text,
  status text not null default 'valid',
  created_at text not null,
  used_at text,
  used_by text,
  void_reason text
);

create table if not exists public.scans (
  id text primary key,
  ticket_id text not null references public.tickets(id),
  result text not null,
  scanned_at text not null,
  device text not null default 'Este equipo'
);

create table if not exists public.audit (
  id text primary key,
  action text not null,
  entity_id text,
  details text not null default '',
  created_at text not null
);

create table if not exists public.contacts (
  id text primary key,
  name text not null,
  phone text not null,
  phone_normalized text not null unique,
  source_event_id text,
  source_event_name text not null,
  created_at text not null
);

create table if not exists public.users (
  id text primary key,
  username text not null,
  display_name text not null,
  password_hash text not null,
  password_salt text not null,
  role text not null check (role in ('admin','organizer','ticket_manager','box_office')),
  active smallint not null default 1 check (active in (0,1)),
  created_at text not null
);
create unique index if not exists users_username_ci on public.users (lower(username));

create table if not exists public.sessions (
  token_hash text primary key,
  user_id text not null references public.users(id) on delete cascade,
  expires_at bigint not null,
  admin_origin text
);

create index if not exists events_starts_at_idx on public.events (starts_at desc);
create index if not exists tickets_event_created_idx on public.tickets (event_id, created_at desc);
create index if not exists tickets_event_status_idx on public.tickets (event_id, status);
create index if not exists scans_ticket_idx on public.scans (ticket_id);
create index if not exists audit_created_idx on public.audit (created_at desc);

alter table public.events enable row level security;
alter table public.promoters enable row level security;
alter table public.tickets enable row level security;
alter table public.scans enable row level security;
alter table public.audit enable row level security;
alter table public.contacts enable row level security;
alter table public.users enable row level security;
alter table public.sessions enable row level security;
revoke all on public.events, public.promoters, public.tickets, public.scans, public.audit, public.contacts, public.users, public.sessions from anon, authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('event-flyers', 'event-flyers', true, 5242880, array['image/jpeg','image/png','image/webp'])
on conflict (id) do update set public = excluded.public, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;
