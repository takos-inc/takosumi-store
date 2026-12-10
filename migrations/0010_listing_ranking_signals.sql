-- Additive privacy-preserving daily engagement signals for algorithmic
-- discovery (`sort=recommended`). Stores only aggregated daily counts and
-- short-lived salted deduplication / fixed-window rate-limit keys (never raw
-- IP addresses, User-Agent strings, or account PII).

CREATE TABLE listing_signal_daily (
  listing_id     TEXT NOT NULL,
  day_utc        TEXT NOT NULL,
  views          INTEGER NOT NULL DEFAULT 0 CHECK (views >= 0),
  install_starts INTEGER NOT NULL DEFAULT 0 CHECK (install_starts >= 0),
  CONSTRAINT listing_signal_daily_pk PRIMARY KEY (listing_id, day_utc)
);

CREATE INDEX listing_signal_daily_day_idx
  ON listing_signal_daily (day_utc, listing_id);

CREATE TABLE listing_signal_dedup (
  dedup_key TEXT PRIMARY KEY,
  day_utc   TEXT NOT NULL
);

CREATE INDEX listing_signal_dedup_day_idx
  ON listing_signal_dedup (day_utc);

CREATE TABLE listing_signal_rate_limits (
  viewer_hash  TEXT NOT NULL,
  bucket_start TEXT NOT NULL,
  count        INTEGER NOT NULL CHECK (count > 0),
  CONSTRAINT listing_signal_rate_limits_pk PRIMARY KEY (viewer_hash, bucket_start)
);

CREATE INDEX listing_signal_rate_limits_bucket_idx
  ON listing_signal_rate_limits (bucket_start);
