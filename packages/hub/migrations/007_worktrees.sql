-- Sessions can work in a worktree of their own. The project says whether new ones do, and how a new worktree is made ready.
-- `setup` is a command, `copy` the ignored files to bring along, one on each line.
alter table projects add column worktree boolean not null default false, add column setup text not null default '', add column copy text not null default '';
alter table segments add column worktree boolean not null default false;
update segments set worktree=true where path like '%/sessions/worktrees/%';
