-- Sessions run in a box of their own, or directly on the machine. Projects so far keep working in their folder.
-- A project for boxes has no folder: its checkout_id is 'box:' and its own id, and its path is empty.
alter table projects add column place text not null default 'machine' check (place in ('box','machine')), add column repos jsonb not null default '[]', add column image text, add column logins jsonb;
-- Running directly on a machine is everything its user may do there. Administrators with access always may. Others need this, and who had access before keeps it.
create table direct_runs (user_id uuid references users on delete cascade, machine_id uuid references machines on delete cascade, primary key (user_id, machine_id));
insert into direct_runs select distinct user_id, machine_id from machine_access on conflict do nothing;
