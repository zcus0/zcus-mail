-- Jalankan via: wrangler d1 execute tempmail-db --file=./schema.emails.sql --remote
-- Tabel inbox email + indeks untuk query cepat (mengurangi rows read D1).

CREATE TABLE IF NOT EXISTS emails (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recipient TEXT NOT NULL,
  sender TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  body_text TEXT NOT NULL DEFAULT '',
  body_html TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Index untuk mempercepat query inbox dan listing admin.
CREATE INDEX IF NOT EXISTS idx_emails_created_at ON emails(created_at DESC);
