-- The logins a user chose, the last one first, by id. A new session starts with the first of them that its machine has.
alter table users add column logins text[] not null default '{}';
update users u set logins = coalesce((select array_agg(x.profile_id order by x.at desc) from (
  select s.profile_id, max(s.created_at) as at from segments s join threads t on t.id=s.thread_id where t.owner=u.id
    and not exists (select 1 from subs where subs.thread_id=t.id) and not exists (select 1 from schedule_runs r where r.thread_id=t.id)
  group by s.profile_id order by at desc limit 20) x), '{}');
-- Projects took the login of their first session without being asked to. These follow the last choice from now on.
-- One with permissions of its own keeps its login, as those were given for that login.
update projects p set profile_id=null where p.permission is null and (p.place='machine' or p.folder_key is not null) and exists (
  select 1 from (select th.id, th.created_at, row_number() over (order by th.created_at) as n from threads th where th.parent=p.id) t
    cross join lateral (select profile_id from segments where thread_id=t.id order by created_at limit 1) s
  where (t.n=1 or t.created_at=p.created_at) and s.profile_id=p.profile_id);
