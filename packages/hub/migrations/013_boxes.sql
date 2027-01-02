-- Sessions run in a box of their own, or directly on the machine. Projects so far keep working in their folder.
-- A project for boxes has no folder: its checkout_id is 'box:' and its own id, and its path is empty. `folder_key` is the key it had as a folder before, by which sessions from then find their repository.
alter table projects add column place text not null default 'machine' check (place in ('box','machine')), add column repos jsonb not null default '[]', add column image text, add column logins jsonb, add column folder_key text;
-- Running directly on a machine is everything its user may do there. Administrators with access always may. Others need this, and who had access before keeps it, also through a group that has to be confirmed again by signing in.
create table direct_runs (user_id uuid references users on delete cascade, machine_id uuid references machines on delete cascade, primary key (user_id, machine_id));
insert into direct_runs select user_id, machine_id from direct_grants union select ug.user_id, gg.machine_id from user_groups ug join group_grants gg using (group_name);
-- Who may do so now.
create view direct_access as
  select a.user_id, a.machine_id from machine_access a join users u on u.id=a.user_id where u.is_admin or exists (select 1 from direct_runs d where d.user_id=a.user_id and d.machine_id=a.machine_id);
