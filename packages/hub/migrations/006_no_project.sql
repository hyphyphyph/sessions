-- A session without a project works in the home directory of its machine, where others may work at the same time.
alter table threads alter column parent drop not null;
drop index one_writer_per_checkout;
create unique index one_writer_per_checkout on runs (machine_id, checkout_id) where status in ('dispatching','running','unknown') and checkout_id <> 'home';
