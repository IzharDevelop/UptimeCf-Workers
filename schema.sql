-- Tabel daftar target yang dipantau
CREATE TABLE IF NOT EXISTS monitors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  method TEXT NOT NULL DEFAULT 'GET',
  expected_status INTEGER NOT NULL DEFAULT 200,
  timeout_ms INTEGER NOT NULL DEFAULT 8000,
  interval_min INTEGER NOT NULL DEFAULT 5,
  is_paused INTEGER NOT NULL DEFAULT 0,
  current_status TEXT NOT NULL DEFAULT 'PENDING',
  last_checked_at INTEGER,
  last_latency_ms INTEGER,
  created_at INTEGER NOT NULL
);

-- Tabel riwayat pengecekan (disimpan 7 hari terakhir)
CREATE TABLE IF NOT EXISTS heartbeats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  monitor_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  status_code INTEGER,
  latency_ms INTEGER,
  error_message TEXT,
  checked_at INTEGER NOT NULL,
  FOREIGN KEY (monitor_id) REFERENCES monitors(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_heartbeats_monitor_time
ON heartbeats(monitor_id, checked_at DESC);

-- Tabel log insiden (otomatis saat status berubah UP <-> DOWN)
CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  monitor_id INTEGER NOT NULL,
  cause TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  resolved_at INTEGER,
  FOREIGN KEY (monitor_id) REFERENCES monitors(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_incidents_monitor_time
ON incidents(monitor_id, started_at DESC);
