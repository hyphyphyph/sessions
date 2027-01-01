-- The agent has answered and only waits for what it left running: the names of those tasks. Null while it works.
alter table runs add column background jsonb;
