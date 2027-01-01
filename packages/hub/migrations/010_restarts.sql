-- The turn was cut short with its machine or its process, and goes on by itself as soon as it can.
alter table runs add column resume boolean not null default false;
create index on runs (machine_id) where resume;
-- The last time a machine came back, and when it had been seen before that.
alter table machines add column gone_at timestamptz, add column back_at timestamptz;
