-- The subagents that work at the moment, as the agent reports them.
alter table runs add column agents jsonb;
