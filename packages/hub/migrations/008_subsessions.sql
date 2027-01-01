-- Tasks a session has handed to other sessions, which work in parallel in worktrees of their own.
-- Deleting the parent leaves the others as ordinary sessions. `seen` is the last turn of the sub-session that was looked at,
-- `told` whether the parent knows the result, `asked` whether it waits for one, `head` the last commit that was merged,
-- and `clean` whether worktree and branch are deleted.
create table subs (
  id uuid primary key default gen_random_uuid(),
  position bigserial,
  parent_id uuid not null references threads(id) on delete cascade,
  thread_id uuid unique references threads(id) on delete set null,
  name text not null,
  prompt text not null,
  effort text,
  status text not null default 'queued' check (status in ('queued','running','finished','merged','empty','conflict','left','failed','stopped')),
  note text,
  branch text,
  head text,
  files int not null default 0,
  conflicts jsonb not null default '[]',
  seen int not null default 0,
  told boolean not null default false,
  asked boolean not null default true,
  clean boolean not null default false,
  created_at timestamptz not null default now()
);
create index subs_parent on subs(parent_id);
alter table projects add column parallel int not null default 4 check (parallel between 1 and 20);
