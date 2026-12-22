-- Account-wide opt-out of disclosing read markers to other members. The marker
-- itself is still stored, since it drives the user's own unread badges.
ALTER TABLE users ADD COLUMN share_read_receipts INTEGER NOT NULL DEFAULT 1;
