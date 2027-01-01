-- A prompt that starts a session at set times, in a project or without one, on one or more machines. `rule` and `zone` say when, `next_at` is worked out from them.
create table schedules (
  id uuid primary key default gen_random_uuid(), owner uuid not null references users on delete cascade, project uuid references projects,
  name text not null, prompt text not null, rule jsonb not null, zone text not null, targets jsonb not null, permission text check (permission in ('ask','edits','all')),
  tidy boolean not null default true, enabled boolean not null default true, next_at timestamptz not null, created_at timestamptz not null default now());
create index on schedules (next_at) where enabled;
-- One row for each time and machine. Its id is the action id of the message, so a run never starts twice.
create table schedule_runs (
  id uuid primary key default gen_random_uuid(), schedule_id uuid not null references schedules on delete cascade, at timestamptz not null, machine_id uuid not null references machines,
  target jsonb not null, status text not null default 'pending' check (status in ('pending','started','failed')), thread_id uuid references threads on delete set null, error text, unique (schedule_id, at, machine_id));
create index on schedule_runs (thread_id);
create index on schedule_runs (at) where status='pending';
