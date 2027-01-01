-- Several follow-ups per thread. `given` is the run whose agent has it and will read it at its next step. It stays here until then, so that it is not lost if that run ends first.
alter table queued drop constraint queued_pkey;
alter table queued add column id bigint generated always as identity primary key, add column given uuid;
create unique index queued_once on queued (thread_id, (message->>'actionId'));
