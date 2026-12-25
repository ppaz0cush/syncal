-- Per-entry reminder settings, keyed by the Notion page id so renaming an entry never loses them.
-- page_id holds normalizePageId() output. mode: 'days' (with days) or 'disabled'. No row means the global default.
CREATE TABLE ner_overrides (
  automation_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  days INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (automation_id, page_id)
);
