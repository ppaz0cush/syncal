-- Changes whenever the credentials of a connection are replaced. The new ones can belong to another account, in which
-- an unclear operation of the old account cannot be looked up.
ALTER TABLE connections ADD COLUMN credentials_set_at INTEGER NOT NULL DEFAULT 0;
