-- The home page reads what the last turn of several sessions did.
create index events_run on events (run_id);
