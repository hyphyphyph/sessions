-- How boxes reach Git repositories: the same on every machine. Everything secret is sealed with SESSION_SECRET.
-- An SSH key for each user, and one for a project that has its own. `sealed` is PKCS#8 in base64.
create table ssh_keys (id uuid primary key default gen_random_uuid(), owner uuid not null references users on delete cascade, project_id uuid references projects on delete cascade, public_key text not null, sealed text not null, created_at timestamptz not null default now());
create unique index ssh_keys_user on ssh_keys(owner) where project_id is null;
create unique index ssh_keys_project on ssh_keys(project_id) where project_id is not null;
-- JibJarb as an app at GitHub, which an administrator registers once. `url` is its page there, `sealed` is JSON with the private key and the client secret.
create table github_app (one boolean primary key default true check (one), app_id text not null, client_id text not null, slug text not null, url text not null, sealed text not null, created_at timestamptz not null default now());
-- A user who has connected GitHub. `sealed` is JSON with the access and the refresh token.
create table github_users (user_id uuid primary key references users on delete cascade, github_id text not null, login text not null, sealed text not null, problem text, updated_at timestamptz not null default now());
-- Somebody who was sent to GitHub and has to come back with the same signed-in session, once: `app` to register it, `user` to connect. `id` is a hash, `verifier` (PKCE) is sealed.
create table github_states (id text primary key, session text not null references web_sessions on delete cascade, kind text not null check (kind in ('app','user')), verifier text, expires_at timestamptz not null);
-- A box on its way to another machine. What is in it is never stored: it only passes through. A row stays until the copy that is not needed any more is deleted, also after its session.
create table moves (id uuid primary key, thread_id uuid not null, source uuid not null references machines on delete cascade, target uuid not null references machines on delete cascade, created_at timestamptz not null default now(), done_at timestamptz);
