create table users (
  id uuid primary key default gen_random_uuid(), issuer text not null, subject text not null, email text, name text,
  is_admin boolean not null default false, created_at timestamptz not null default now(), unique (issuer, subject));
create table login_attempts (id text primary key, state text not null, nonce text not null, verifier text not null, expires_at timestamptz not null);
create table web_sessions (
  id_hash text primary key, user_id uuid not null references users on delete cascade, csrf text not null, oidc_sid text,
  refresh_token text, claims_at timestamptz not null default now(), expires_at timestamptz not null);
create table machines (
  id uuid primary key default gen_random_uuid(), name text not null, fingerprint text not null, credential_hash text not null unique,
  inventory jsonb, last_seen timestamptz, revoked_at timestamptz, created_at timestamptz not null default now());
create table enrollments (
  code_hash text primary key, poll_hash text not null unique, name text not null, fingerprint text not null, credential_hash text not null,
  expires_at timestamptz not null, machine_id uuid references machines, approved_by uuid references users);

create table direct_grants (user_id uuid references users on delete cascade, machine_id uuid references machines on delete cascade, primary key (user_id, machine_id));
create table group_grants (group_name text, machine_id uuid references machines on delete cascade, primary key (group_name, machine_id));
create table user_groups (user_id uuid references users on delete cascade, group_name text, expires_at timestamptz not null, primary key (user_id, group_name));
create view machine_access as
  select user_id, machine_id from direct_grants
  union select ug.user_id, gg.machine_id from user_groups ug join group_grants gg using (group_name) where ug.expires_at > now();

create table threads (
  id uuid primary key default gen_random_uuid(), owner uuid not null references users on delete cascade, title text not null,
  project text not null, project_id text not null, pinned boolean not null default false, archived boolean not null default false,
  seq integer not null default 0, generation integer not null default 0, segment_id uuid,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now());
create index on threads (owner, updated_at desc);
create table thread_machines (thread_id uuid references threads on delete cascade, machine_id uuid references machines, primary key (thread_id, machine_id));
create table segments (
  id uuid primary key default gen_random_uuid(), thread_id uuid not null references threads on delete cascade, machine_id uuid not null references machines,
  checkout_id text not null, path text not null, branch text, adapter text not null, profile_id text not null, profile_label text not null,
  simulated boolean not null default false, model text, native_id text, pending_context text, created_at timestamptz not null default now());
alter table threads add foreign key (segment_id) references segments;
create table runs (
  id uuid primary key default gen_random_uuid(), thread_id uuid not null references threads on delete cascade, segment_id uuid not null references segments,
  machine_id uuid not null references machines, checkout_id text not null, owner uuid not null references users, generation integer not null,
  client_action_id text not null, status text not null, cancel_requested boolean not null default false,
  started_at timestamptz not null default now(), finished_at timestamptz, unique (owner, client_action_id));
-- The database, not application code, guarantees a single writer per thread and per checkout.
create unique index one_writer_per_thread on runs (thread_id) where status in ('dispatching','running','unknown');
create unique index one_writer_per_checkout on runs (machine_id, checkout_id) where status in ('dispatching','running','unknown');
create table events (
  thread_id uuid not null references threads on delete cascade, seq integer not null, id text not null unique, run_id uuid references runs,
  at timestamptz not null, body jsonb not null, primary key (thread_id, seq));
create table approvals (
  id text primary key, run_id uuid not null references runs on delete cascade, thread_id uuid not null references threads on delete cascade,
  generation integer not null, status text not null default 'pending', expires_at timestamptz not null, decided_by uuid references users);
create index on approvals (thread_id) where status = 'pending';
create table handoffs (
  id uuid primary key default gen_random_uuid(), thread_id uuid not null references threads on delete cascade, owner uuid not null references users,
  segment_id uuid not null references segments, generation integer not null, target jsonb not null, mode text not null, preview jsonb not null,
  status text not null, new_segment_id uuid references segments, error text, created_at timestamptz not null default now());
create table audit (id bigserial primary key, at timestamptz not null default now(), actor uuid, action text not null, target text not null, detail jsonb);
