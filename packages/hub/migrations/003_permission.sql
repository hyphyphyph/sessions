-- Belongs to the segment, so moving a session to another login or machine starts from that login's default. Null means that default.
alter table segments add column permission text check (permission in ('ask','edits','all'));
