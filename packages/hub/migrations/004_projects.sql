-- A project belongs to one user. Its folder, login, model and permission are what new sessions in it start with; a session may use others.
-- `key` recognizes clones of one repository on several machines.
create table projects (
  id uuid primary key default gen_random_uuid(), owner uuid not null references users on delete cascade, name text not null, key text not null,
  machine_id uuid not null references machines, checkout_id text not null, path text not null, profile_id text, model text,
  permission text check (permission in ('ask','edits','all')), created_at timestamptz not null default now(), unique (owner, machine_id, checkout_id));
alter table threads add column parent uuid references projects;
-- Sessions so far are sorted by the folder they started in, or by repository if that was on another machine. The latest one sets the defaults.
do $$ declare t record; p uuid; begin
  for t in select th.id, th.owner, th.project, th.project_id, th.created_at, s.* from threads th
    join lateral (select machine_id, checkout_id, path, profile_id, model from segments where thread_id=th.id order by created_at limit 1) s on true order by th.updated_at desc loop
    select id into p from projects where owner=t.owner and machine_id=t.machine_id and checkout_id=t.checkout_id;
    if p is null then select id into p from projects where owner=t.owner and key=t.project_id and machine_id<>t.machine_id order by name=t.project desc, created_at limit 1; end if;
    if p is null then insert into projects(owner,name,key,machine_id,checkout_id,path,profile_id,model,created_at) values (t.owner,t.project,t.project_id,t.machine_id,t.checkout_id,t.path,t.profile_id,t.model,t.created_at) returning id into p; end if;
    update threads set parent=p where id=t.id;
  end loop;
end $$;
alter table threads alter column parent set not null, drop column project, drop column project_id;
create index on threads (parent);
