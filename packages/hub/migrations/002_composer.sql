create table attachments (
  id uuid primary key default gen_random_uuid(), owner uuid not null references users on delete cascade, thread_id uuid references threads on delete cascade,
  name text not null, mime text not null, size integer not null, data bytea not null, created_at timestamptz not null default now());
create index on attachments (owner) where thread_id is null;
create index on attachments (thread_id);
-- One follow-up per thread, sent by the hub when the running turn completes.
create table queued (
  thread_id uuid primary key references threads on delete cascade, owner uuid not null references users on delete cascade, segment_id uuid not null references segments,
  message jsonb not null, paused text, created_at timestamptz not null default now());
