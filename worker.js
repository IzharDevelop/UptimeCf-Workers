// ============================================================================
// UptimeCF - Single-File Cloudflare Worker + D1 Uptime Monitor
// Public Status Page: /
// Hidden Admin Panel: /pages-admin
// ============================================================================

const WORKER_CONFIG = {
  D1_BINDING: 'DB',
  D1_DATABASE_NAME: 'uptime-db',
  D1_DATABASE_ID: 'ISI DENGAN ID DB KAMU',
  CRON_SCHEDULE: '*/5 * * * *',
};

function getDb(env) {
  return env ? env[WORKER_CONFIG.D1_BINDING] : null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function isValidHttpUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function verifyAdmin(request, env) {
  const secret = String(env.ADMIN_SECRET || '').trim();
  if (!secret) {
    return { ok: false, status: 503, error: 'ADMIN_SECRET belum diatur di Worker Settings -> Variables and Secrets.' };
  }
  const authHeader = request.headers.get('Authorization') || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!token || token !== secret) {
    return { ok: false, status: 401, error: 'Unauthorized: Admin Token salah atau belum diisi.' };
  }
  return { ok: true };
}

function escapeMarkdown(str) {
  return String(str).replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&');
}

// ============================================================================
// Error Filtering & Sanitization (No Raw Stack Traces / Internal Leaks)
// ============================================================================

function filterCheckError(err, statusCode = null, expectedStatus = 200) {
  if (statusCode !== null) {
    if (statusCode >= 500) return `Server Error (HTTP ${statusCode})`;
    if (statusCode === 404) return 'Endpoint Not Found (HTTP 404)';
    if (statusCode === 403 || statusCode === 401) return `Access Denied (HTTP ${statusCode})`;
    if (statusCode === 429) return 'Rate Limited (HTTP 429)';
    return `Unexpected Status HTTP ${statusCode} (Expected ${expectedStatus})`;
  }

  const raw = err instanceof Error ? err.message : String(err || '');
  const lower = raw.toLowerCase();

  if (lower.includes('timeout') || lower.includes('timed out') || lower.includes('aborted')) {
    return 'Request Timeout';
  }
  if (lower.includes('dns') || lower.includes('enotfound') || lower.includes('name resolution')) {
    return 'DNS Resolution Failed';
  }
  if (lower.includes('ssl') || lower.includes('tls') || lower.includes('certificate')) {
    return 'SSL/TLS Handshake Error';
  }
  if (lower.includes('refused') || lower.includes('reset') || lower.includes('unreachable')) {
    return 'Connection Refused / Unreachable';
  }
  if (lower.includes('redirect')) {
    return 'Too Many Redirects';
  }
  return 'Network Unreachable';
}

function filterApiError(err) {
  const raw = err instanceof Error ? err.message : String(err || '');
  const lower = raw.toLowerCase();

  if (lower.includes('no such table')) {
    return 'Database schema is initializing. Please refresh in a moment.';
  }
  if (lower.includes('d1') || lower.includes('sqlite') || lower.includes('database')) {
    return 'Database service temporarily unavailable.';
  }
  if (lower.includes('json')) {
    return 'Invalid request format.';
  }
  return 'Internal service error. Please try again.';
}

// ============================================================================
// Auto Schema Initialization Fallback
// ============================================================================

let schemaReady = false;

async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare(`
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
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS heartbeats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        monitor_id INTEGER NOT NULL,
        status TEXT NOT NULL,
        status_code INTEGER,
        latency_ms INTEGER,
        error_message TEXT,
        checked_at INTEGER NOT NULL,
        FOREIGN KEY (monitor_id) REFERENCES monitors(id) ON DELETE CASCADE
      )
    `),
    db.prepare(`
      CREATE INDEX IF NOT EXISTS idx_heartbeats_monitor_time
      ON heartbeats(monitor_id, checked_at DESC)
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS incidents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        monitor_id INTEGER NOT NULL,
        cause TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        resolved_at INTEGER,
        FOREIGN KEY (monitor_id) REFERENCES monitors(id) ON DELETE CASCADE
      )
    `),
    db.prepare(`
      CREATE INDEX IF NOT EXISTS idx_incidents_monitor_time
      ON incidents(monitor_id, started_at DESC)
    `),
  ]);
  schemaReady = true;
}

// ============================================================================
// Monitoring Engine (Parallel HTTP Ping + D1 Batch + Telegram Alert)
// ============================================================================

async function pingMonitor(monitor) {
  const checkedAt = Date.now();
  const start = performance.now();

  try {
    const response = await fetch(monitor.url, {
      method: monitor.method || 'GET',
      headers: {
        'User-Agent': 'UptimeMonitor-CF/1.0',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(monitor.timeout_ms || 8000),
    });

    const latencyMs = Math.max(1, Math.round(performance.now() - start));
    await response.body?.cancel();

    const isUp = response.status === monitor.expected_status;
    return {
      monitor,
      status: isUp ? 'UP' : 'DOWN',
      statusCode: response.status,
      latencyMs,
      errorMessage: isUp
        ? null
        : filterCheckError(null, response.status, monitor.expected_status),
      checkedAt,
    };
  } catch (err) {
    const latencyMs = Math.max(1, Math.round(performance.now() - start));
    return {
      monitor,
      status: 'DOWN',
      statusCode: null,
      latencyMs,
      errorMessage: filterCheckError(err),
      checkedAt,
    };
  }
}

async function sendTelegramAlert(env, outcome) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;

  const isDown = outcome.status === 'DOWN';
  const emoji = isDown ? '🔴' : '🟢';
  const stateLabel = isDown ? 'DOWN' : 'RECOVERED (UP)';
  const detail = isDown
    ? `Cause: ${outcome.errorMessage ?? 'Service Unreachable'}`
    : `Latency: ${outcome.latencyMs} ms`;

  const text = [
    `${emoji} *Monitor ${stateLabel}*`,
    `Name: *${escapeMarkdown(outcome.monitor.name)}*`,
    `URL: ${outcome.monitor.url}`,
    detail,
    `Time: ${new Date(outcome.checkedAt).toISOString()}`,
  ].join('\n');

  try {
    await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: env.TELEGRAM_CHAT_ID,
          text,
          parse_mode: 'Markdown',
          disable_web_page_preview: true,
        }),
      }
    );
  } catch {
    // Abaikan error Telegram agar tidak menggagalkan eksekusi cron
  }
}

async function persistOutcomes(env, outcomes) {
  if (outcomes.length === 0) return;
  const db = getDb(env);

  const statements = [];
  const notifications = [];
  const cutoff = Date.now() - SEVEN_DAYS_MS;

  for (const out of outcomes) {
    const { monitor, status, statusCode, latencyMs, errorMessage, checkedAt } =
      out;

    statements.push(
      db.prepare(
        `INSERT INTO heartbeats (monitor_id, status, status_code, latency_ms, error_message, checked_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(
        monitor.id,
        status,
        statusCode,
        latencyMs,
        errorMessage,
        checkedAt
      )
    );

    statements.push(
      db.prepare(
        `UPDATE monitors
         SET current_status = ?, last_checked_at = ?, last_latency_ms = ?
         WHERE id = ?`
      ).bind(status, checkedAt, latencyMs, monitor.id)
    );

    const prevStatus = monitor.current_status;
    if ((prevStatus === 'UP' || prevStatus === 'PENDING') && status === 'DOWN') {
      statements.push(
        db.prepare(
          `INSERT INTO incidents (monitor_id, cause, started_at)
           VALUES (?, ?, ?)`
        ).bind(monitor.id, errorMessage ?? 'Service Unreachable', checkedAt)
      );
      notifications.push(out);
    } else if (prevStatus === 'DOWN' && status === 'UP') {
      statements.push(
        db.prepare(
          `UPDATE incidents
           SET resolved_at = ?
           WHERE monitor_id = ? AND resolved_at IS NULL`
        ).bind(checkedAt, monitor.id)
      );
      notifications.push(out);
    }
  }

  statements.push(
    db.prepare('DELETE FROM heartbeats WHERE checked_at < ?').bind(cutoff)
  );

  await db.batch(statements);

  if (notifications.length > 0) {
    await Promise.allSettled(
      notifications.map((out) => sendTelegramAlert(env, out))
    );
  }
}

async function runChecks(env) {
  const db = getDb(env);
  if (!db) return 0;
  await ensureSchema(db);
  const { results: monitors } = await db.prepare(
    'SELECT * FROM monitors WHERE is_paused = 0 ORDER BY id ASC'
  ).all();

  if (!monitors || monitors.length === 0) return 0;

  const settled = await Promise.allSettled(monitors.map((m) => pingMonitor(m)));
  const outcomes = [];
  for (const res of settled) {
    if (res.status === 'fulfilled') outcomes.push(res.value);
  }

  await persistOutcomes(env, outcomes);
  return outcomes.length;
}

async function checkSingleMonitor(env, monitor) {
  const outcome = await pingMonitor(monitor);
  await persistOutcomes(env, [outcome]);
  return outcome;
}

// ============================================================================
// Database Queries
// ============================================================================

async function getDashboardData(db) {
  await ensureSchema(db);
  const since24h = Date.now() - DAY_MS;

  const [monitorsRes, heartbeatsRes, stats24hRes, incidentsCountRes] =
    await db.batch([
      db.prepare('SELECT * FROM monitors ORDER BY created_at DESC'),
      db.prepare(`
        SELECT id, monitor_id, status, status_code, latency_ms, error_message, checked_at
        FROM (
          SELECT
            id, monitor_id, status, status_code, latency_ms, error_message, checked_at,
            ROW_NUMBER() OVER (PARTITION BY monitor_id ORDER BY checked_at DESC) AS rn
          FROM heartbeats
        )
        WHERE rn <= 60
        ORDER BY checked_at ASC
      `),
      db
        .prepare(`
          SELECT
            monitor_id,
            COUNT(*) AS total_checks,
            SUM(CASE WHEN status = 'UP' THEN 1 ELSE 0 END) AS up_checks,
            AVG(CASE WHEN status = 'UP' THEN latency_ms END) AS avg_latency
          FROM heartbeats
          WHERE checked_at >= ?
          GROUP BY monitor_id
        `)
        .bind(since24h),
      db
        .prepare('SELECT COUNT(*) AS total FROM incidents WHERE started_at >= ?')
        .bind(since24h),
    ]);

  const monitors = monitorsRes.results ?? [];
  const recentHeartbeats = heartbeatsRes.results ?? [];
  const statsRows = stats24hRes.results ?? [];
  const incidents24hRow = incidentsCountRes.results?.[0] ?? { total: 0 };

  const hbMap = new Map();
  for (const hb of recentHeartbeats) {
    const list = hbMap.get(hb.monitor_id);
    if (list) list.push(hb);
    else hbMap.set(hb.monitor_id, [hb]);
  }

  const statsMap = new Map();
  let globalTotalChecks = 0;
  let globalUpChecks = 0;
  let latencySum = 0;
  let latencyCount = 0;

  for (const row of statsRows) {
    statsMap.set(row.monitor_id, {
      total: row.total_checks,
      up: row.up_checks,
      avgLatency: row.avg_latency !== null ? Math.round(row.avg_latency) : null,
    });
    globalTotalChecks += row.total_checks;
    globalUpChecks += row.up_checks;
    if (row.avg_latency !== null && row.up_checks > 0) {
      latencySum += row.avg_latency * row.up_checks;
      latencyCount += row.up_checks;
    }
  }

  let upCount = 0;
  let downCount = 0;
  let pausedCount = 0;
  let pendingCount = 0;

  const monitorsWithStats = monitors.map((m) => {
    if (m.is_paused === 1) pausedCount++;
    else if (m.current_status === 'UP') upCount++;
    else if (m.current_status === 'DOWN') downCount++;
    else pendingCount++;

    const st = statsMap.get(m.id);
    const uptime24h =
      st && st.total > 0
        ? Number(((st.up / st.total) * 100).toFixed(2))
        : null;

    return {
      ...m,
      uptime_24h: uptime24h,
      avg_latency_24h: st ? st.avgLatency : null,
      heartbeats: hbMap.get(m.id) ?? [],
    };
  });

  return {
    summary: {
      upCount,
      downCount,
      pausedCount,
      pendingCount,
      overallUptime24h:
        globalTotalChecks > 0
          ? Number(((globalUpChecks / globalTotalChecks) * 100).toFixed(2))
          : null,
      avgLatency24h:
        latencyCount > 0 ? Math.round(latencySum / latencyCount) : null,
      incidents24h: incidents24hRow.total ?? 0,
    },
    monitors: monitorsWithStats,
  };
}

async function getMonitorDetails(db, monitorId) {
  await ensureSchema(db);
  const since24h = Date.now() - DAY_MS;

  const [monitorRes, heartbeatsRes, incidentsRes] = await db.batch([
    db.prepare('SELECT * FROM monitors WHERE id = ?').bind(monitorId),
    db
      .prepare(
        `SELECT id, monitor_id, status, status_code, latency_ms, error_message, checked_at
         FROM heartbeats
         WHERE monitor_id = ? AND checked_at >= ?
         ORDER BY checked_at ASC`
      )
      .bind(monitorId, since24h),
    db
      .prepare(
        `SELECT id, monitor_id, cause, started_at, resolved_at
         FROM incidents
         WHERE monitor_id = ?
         ORDER BY started_at DESC
         LIMIT 25`
      )
      .bind(monitorId),
  ]);

  const monitor = monitorRes.results?.[0] ?? null;
  if (!monitor) return null;

  const heartbeats = heartbeatsRes.results ?? [];
  const incidents = incidentsRes.results ?? [];

  let upCount = 0;
  let latencySum = 0;
  let latencyCount = 0;
  for (const hb of heartbeats) {
    if (hb.status === 'UP') {
      upCount++;
      if (hb.latency_ms !== null) {
        latencySum += hb.latency_ms;
        latencyCount++;
      }
    }
  }

  return {
    monitor,
    uptime24h:
      heartbeats.length > 0
        ? Number(((upCount / heartbeats.length) * 100).toFixed(2))
        : null,
    avgLatency24h:
      latencyCount > 0 ? Math.round(latencySum / latencyCount) : null,
    heartbeats,
    incidents,
  };
}

// ============================================================================
// HTML Generator (Public Mode vs Hidden Admin Mode `/pages-admin`)
// ============================================================================

function renderHtml(isAdmin) {
  const title = isAdmin ? 'UptimeCF — Admin Console' : 'UptimeCF — Service Status';
  return `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet" />
  <script src="https://cdn.tailwindcss.com"></script>
  <script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.6/dist/chart.umd.min.js"></script>
  <script>
    tailwind.config = {
      darkMode: 'class',
      theme: {
        extend: {
          fontFamily: {
            sans: ['Inter', 'system-ui', 'sans-serif'],
            mono: ['JetBrains Mono', 'monospace'],
          },
          colors: {
            bgMain: '#131A26',
            bgSidebar: '#101622',
            bgCard: '#1C2536',
            bgCardHover: '#222D42',
            borderDark: '#283347',
            statusUp: '#3BD671',
            statusDown: '#DF484A',
            statusPaused: '#F5A623',
            statusPending: '#6B7280',
          },
        },
      },
    };
  </script>
  <style>
    body { background-color: #131A26; color: #F3F4F6; font-family: 'Inter', system-ui, sans-serif; }
    @keyframes pulse-ring {
      0% { transform: scale(0.9); opacity: 0.85; }
      75% { transform: scale(2.1); opacity: 0; }
      100% { transform: scale(2.1); opacity: 0; }
    }
    .pulse-dot { position: relative; display: inline-block; width: 10px; height: 10px; border-radius: 50%; flex-shrink: 0; }
    .pulse-dot::after { content: ''; position: absolute; inset: 0; border-radius: 50%; background-color: inherit; animation: pulse-ring 2s cubic-bezier(0.2, 0.6, 0.35, 1) infinite; }
    .pulse-dot.static-dot::after { display: none; }
    .hb-bar { width: 4px; height: 24px; border-radius: 2px; transition: transform 0.12s ease; }
    .hb-bar:hover { transform: scaleY(1.22); }
  </style>
</head>
<body class="min-h-screen flex bg-bgMain text-[#F3F4F6] antialiased">
  <div id="sidebar-backdrop" class="fixed inset-0 bg-black/60 z-30 hidden lg:hidden"></div>

  <aside id="sidebar" class="fixed lg:static inset-y-0 left-0 z-40 w-[240px] bg-bgSidebar border-r border-borderDark flex flex-col justify-between -translate-x-full lg:translate-x-0 transition-transform duration-200 shrink-0">
    <div class="p-5">
      <div class="flex items-center justify-between mb-6">
        <div class="flex items-center gap-2.5">
          <div class="w-8 h-8 rounded-lg bg-statusUp/15 border border-statusUp/30 flex items-center justify-center">
            <span class="pulse-dot bg-statusUp"></span>
          </div>
          <div>
            <div class="font-bold text-base leading-none">UptimeCF</div>
            <div class="text-[11px] text-[#9CA3AF] mt-1 font-mono">${isAdmin ? 'Admin Console' : 'Status Page'}</div>
          </div>
        </div>
        <button id="close-sidebar-btn" class="lg:hidden text-[#9CA3AF] hover:text-white text-lg px-2">✕</button>
      </div>

      ${isAdmin ? `
      <button id="open-new-monitor-btn" class="w-full py-2.5 px-4 rounded-lg bg-statusUp hover:bg-[#32be62] text-[#0D131D] font-semibold text-sm transition cursor-pointer mb-6">
        + New Monitor
      </button>` : ''}

      <nav class="space-y-1.5">
        <button data-view="monitors" class="nav-btn w-full text-left px-3 py-2.5 rounded-lg text-sm font-medium bg-bgCard text-white border border-borderDark cursor-pointer">
          ● Monitors
        </button>
        <button data-view="incidents" class="nav-btn w-full text-left px-3 py-2.5 rounded-lg text-sm font-medium text-[#9CA3AF] hover:text-white hover:bg-bgCard/50 border border-transparent cursor-pointer">
          ▲ Incidents
        </button>
      </nav>
    </div>

    ${isAdmin ? `
    <div class="p-4 border-t border-borderDark space-y-2">
      <button id="open-token-modal-btn" class="w-full flex items-center justify-between px-3 py-2.5 rounded-lg bg-bgCard hover:bg-bgCardHover border border-borderDark text-xs font-medium text-[#9CA3AF] hover:text-white transition cursor-pointer">
        <span>Admin Token</span>
        <span id="token-status-badge" class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-[#283347] text-[#9CA3AF]">Unset</span>
      </button>
      <a href="/" class="block text-center text-[11px] text-[#9CA3AF] hover:text-statusUp transition">View Public Status Page →</a>
    </div>` : `
    <div class="p-4 border-t border-borderDark text-[11px] text-[#9CA3AF] font-mono">
      Live Service Uptime
    </div>`}
  </aside>

  <div class="flex-1 flex flex-col min-w-0">
    <header class="sticky top-0 z-20 bg-bgMain/95 backdrop-blur border-b border-borderDark px-4 sm:px-6 py-3.5 flex flex-wrap items-center justify-between gap-3">
      <div class="flex items-center gap-3">
        <button id="open-sidebar-btn" class="lg:hidden px-2.5 py-1.5 rounded-lg bg-bgCard border border-borderDark text-sm">☰</button>
        <h1 id="page-title" class="text-xl font-bold tracking-tight">Monitors</h1>
      </div>

      <div class="flex flex-wrap items-center gap-2.5 justify-end">
        <div id="monitor-controls" class="flex items-center gap-2.5 flex-wrap">
          <input id="search-input" type="text" placeholder="Search by name or URL..." class="bg-bgCard border border-borderDark rounded-lg px-3 py-1.5 text-sm text-white placeholder-[#9CA3AF] focus:outline-none focus:border-statusUp w-48 sm:w-64" />
          <select id="status-filter" class="bg-bgCard border border-borderDark rounded-lg px-3 py-1.5 text-sm text-white focus:outline-none focus:border-statusUp cursor-pointer">
            <option value="ALL">All</option>
            <option value="UP">Up</option>
            <option value="DOWN">Down</option>
            <option value="PAUSED">Paused</option>
          </select>
        </div>

        <div class="flex items-center gap-2 bg-bgCard border border-borderDark rounded-lg px-3 py-1.5 text-xs text-[#9CA3AF]">
          <span class="font-mono">Refresh in <span id="countdown-sec" class="text-white font-semibold">60</span>s</span>
          <button id="manual-refresh-btn" class="text-statusUp hover:underline font-semibold cursor-pointer">↻</button>
        </div>
      </div>
    </header>

    <main class="p-4 sm:p-6 flex-1">
      <section id="view-monitors" class="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <div id="monitors-list" class="xl:col-span-8 space-y-3">
          <div class="bg-bgCard border border-borderDark rounded-xl p-8 text-center text-[#9CA3AF] text-sm">
            Loading monitors...
          </div>
        </div>

        <aside class="xl:col-span-4 space-y-4">
          <div class="bg-bgCard border border-borderDark rounded-xl p-5">
            <h2 class="text-xs font-semibold uppercase tracking-wider text-[#9CA3AF] mb-4">Current Status</h2>
            <div class="grid grid-cols-3 gap-3 text-center">
              <div class="bg-bgMain/70 border border-borderDark rounded-lg p-3">
                <div id="summary-up" class="text-2xl font-bold text-statusUp font-mono">0</div>
                <div class="text-xs text-[#9CA3AF] mt-1">Up</div>
              </div>
              <div class="bg-bgMain/70 border border-borderDark rounded-lg p-3">
                <div id="summary-down" class="text-2xl font-bold text-statusDown font-mono">0</div>
                <div class="text-xs text-[#9CA3AF] mt-1">Down</div>
              </div>
              <div class="bg-bgMain/70 border border-borderDark rounded-lg p-3">
                <div id="summary-paused" class="text-2xl font-bold text-statusPaused font-mono">0</div>
                <div class="text-xs text-[#9CA3AF] mt-1">Paused</div>
              </div>
            </div>
          </div>

          <div class="bg-bgCard border border-borderDark rounded-xl p-5 space-y-4">
            <h2 class="text-xs font-semibold uppercase tracking-wider text-[#9CA3AF]">Last 24 Hours</h2>
            <div class="flex items-center justify-between border-b border-borderDark pb-3">
              <span class="text-sm text-[#9CA3AF]">Overall Uptime</span>
              <span id="summary-uptime" class="text-base font-bold font-mono text-statusUp">—</span>
            </div>
            <div class="flex items-center justify-between border-b border-borderDark pb-3">
              <span class="text-sm text-[#9CA3AF]">Incidents</span>
              <span id="summary-incidents" class="text-base font-bold font-mono text-white">0</span>
            </div>
            <div class="flex items-center justify-between">
              <span class="text-sm text-[#9CA3AF]">Avg Response Time</span>
              <span id="summary-latency" class="text-base font-bold font-mono text-white">—</span>
            </div>
          </div>
        </aside>
      </section>

      <section id="view-incidents" class="hidden">
        <div class="bg-bgCard border border-borderDark rounded-xl overflow-hidden">
          <div class="overflow-x-auto">
            <table class="w-full text-left text-sm">
              <thead class="bg-bgSidebar border-b border-borderDark text-xs uppercase text-[#9CA3AF]">
                <tr>
                  <th class="px-4 py-3">Status</th>
                  <th class="px-4 py-3">Monitor</th>
                  <th class="px-4 py-3">Root Cause</th>
                  <th class="px-4 py-3">Started</th>
                  <th class="px-4 py-3">Duration</th>
                </tr>
              </thead>
              <tbody id="global-incidents-body" class="divide-y divide-borderDark"></tbody>
            </table>
          </div>
        </div>
      </section>
    </main>
  </div>

  <div id="hb-tooltip" class="fixed z-50 hidden pointer-events-none bg-[#0D131D] border border-borderDark rounded-lg px-3 py-2 text-xs shadow-xl"></div>
  <div id="toast" class="fixed bottom-5 right-5 z-50 hidden px-4 py-2.5 rounded-lg text-sm font-medium shadow-xl border"></div>

  ${isAdmin ? `
  <div id="monitor-modal" class="fixed inset-0 z-50 hidden bg-black/70 flex items-center justify-center p-4">
    <div class="bg-bgCard border border-borderDark rounded-xl w-full max-w-md p-6 shadow-2xl">
      <div class="flex items-center justify-between mb-4">
        <h3 id="monitor-modal-title" class="text-lg font-bold">New Monitor</h3>
        <button id="close-monitor-modal" class="text-[#9CA3AF] hover:text-white cursor-pointer">✕</button>
      </div>
      <form id="monitor-form" class="space-y-4">
        <input type="hidden" id="form-monitor-id" />
        <div>
          <label class="block text-xs font-medium text-[#9CA3AF] mb-1">Friendly Name</label>
          <input id="form-name" type="text" required placeholder="e.g. Production API" class="w-full bg-bgMain border border-borderDark rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-statusUp" />
        </div>
        <div>
          <label class="block text-xs font-medium text-[#9CA3AF] mb-1">URL (HTTP/HTTPS)</label>
          <input id="form-url" type="url" required placeholder="https://api.example.com/health" class="w-full bg-bgMain border border-borderDark rounded-lg px-3 py-2 text-sm text-white font-mono focus:outline-none focus:border-statusUp" />
        </div>
        <div class="grid grid-cols-3 gap-3">
          <div>
            <label class="block text-xs font-medium text-[#9CA3AF] mb-1">Method</label>
            <select id="form-method" class="w-full bg-bgMain border border-borderDark rounded-lg px-2.5 py-2 text-sm text-white focus:outline-none focus:border-statusUp">
              <option value="GET">GET</option>
              <option value="HEAD">HEAD</option>
              <option value="POST">POST</option>
            </select>
          </div>
          <div>
            <label class="block text-xs font-medium text-[#9CA3AF] mb-1">Expected HTTP</label>
            <input id="form-status" type="number" value="200" min="100" max="599" required class="w-full bg-bgMain border border-borderDark rounded-lg px-2.5 py-2 text-sm text-white font-mono focus:outline-none focus:border-statusUp" />
          </div>
          <div>
            <label class="block text-xs font-medium text-[#9CA3AF] mb-1">Timeout (ms)</label>
            <input id="form-timeout" type="number" value="8000" min="1000" max="25000" step="500" required class="w-full bg-bgMain border border-borderDark rounded-lg px-2.5 py-2 text-sm text-white font-mono focus:outline-none focus:border-statusUp" />
          </div>
        </div>
        <div class="flex justify-end gap-2 pt-2">
          <button type="button" id="cancel-monitor-modal" class="px-4 py-2 rounded-lg border border-borderDark text-sm text-[#9CA3AF] hover:text-white cursor-pointer">Cancel</button>
          <button type="submit" class="px-4 py-2 rounded-lg bg-statusUp hover:bg-[#32be62] text-[#0D131D] font-semibold text-sm cursor-pointer">Save Monitor</button>
        </div>
      </form>
    </div>
  </div>

  <div id="token-modal" class="fixed inset-0 z-50 hidden bg-black/70 flex items-center justify-center p-4">
    <div class="bg-bgCard border border-borderDark rounded-xl w-full max-w-sm p-6 shadow-2xl">
      <div class="flex items-center justify-between mb-3">
        <h3 class="text-lg font-bold">Admin Token</h3>
        <button id="close-token-modal" class="text-[#9CA3AF] hover:text-white cursor-pointer">✕</button>
      </div>
      <p class="text-xs text-[#9CA3AF] mb-4">Enter your <code class="font-mono text-white">ADMIN_SECRET</code> to create, pause, ping, or delete monitors.</p>
      <form id="token-form" class="space-y-4">
        <input id="form-admin-token" type="password" placeholder="Enter ADMIN_SECRET..." class="w-full bg-bgMain border border-borderDark rounded-lg px-3 py-2 text-sm text-white font-mono focus:outline-none focus:border-statusUp" />
        <div class="flex justify-between items-center">
          <button type="button" id="clear-token-btn" class="text-xs text-statusDown hover:underline cursor-pointer">Clear Token</button>
          <div class="flex gap-2">
            <button type="button" id="cancel-token-modal" class="px-3 py-1.5 rounded-lg border border-borderDark text-sm text-[#9CA3AF] hover:text-white cursor-pointer">Cancel</button>
            <button type="submit" class="px-4 py-1.5 rounded-lg bg-statusUp text-[#0D131D] font-semibold text-sm cursor-pointer">Save</button>
          </div>
        </div>
      </form>
    </div>
  </div>` : ''}

  <div id="details-drawer" class="fixed inset-0 z-50 hidden bg-black/65 flex justify-end">
    <div class="bg-bgSidebar border-l border-borderDark w-full max-w-2xl h-full overflow-y-auto p-6 space-y-6">
      <div class="flex flex-wrap items-start justify-between gap-4 border-b border-borderDark pb-4">
        <div>
          <div class="flex items-center gap-2.5">
            <span id="detail-dot" class="pulse-dot bg-statusUp"></span>
            <h2 id="detail-name" class="text-xl font-bold">Monitor Name</h2>
          </div>
          <a id="detail-url" href="#" target="_blank" rel="noopener noreferrer" class="text-xs font-mono text-[#9CA3AF] hover:text-statusUp mt-1 inline-block break-all"></a>
        </div>
        <div class="flex items-center gap-2">
          ${isAdmin ? `
          <button id="detail-ping-btn" class="px-3 py-1.5 rounded-lg bg-bgCard hover:bg-bgCardHover border border-borderDark text-xs font-medium cursor-pointer">Test Now</button>
          <button id="detail-toggle-btn" class="px-3 py-1.5 rounded-lg bg-bgCard hover:bg-bgCardHover border border-borderDark text-xs font-medium cursor-pointer">Pause</button>
          <button id="detail-delete-btn" class="px-3 py-1.5 rounded-lg bg-statusDown/15 hover:bg-statusDown/25 border border-statusDown/40 text-statusDown text-xs font-medium cursor-pointer">Delete</button>` : ''}
          <button id="close-details-drawer" class="ml-2 text-[#9CA3AF] hover:text-white text-lg px-1 cursor-pointer">✕</button>
        </div>
      </div>

      <div class="grid grid-cols-3 gap-3">
        <div class="bg-bgCard border border-borderDark rounded-xl p-4">
          <div class="text-xs text-[#9CA3AF]">Current Status</div>
          <div id="detail-status" class="text-lg font-bold font-mono mt-1">—</div>
        </div>
        <div class="bg-bgCard border border-borderDark rounded-xl p-4">
          <div class="text-xs text-[#9CA3AF]">24h Uptime</div>
          <div id="detail-uptime" class="text-lg font-bold font-mono text-statusUp mt-1">—</div>
        </div>
        <div class="bg-bgCard border border-borderDark rounded-xl p-4">
          <div class="text-xs text-[#9CA3AF]">Avg Response</div>
          <div id="detail-latency" class="text-lg font-bold font-mono mt-1">—</div>
        </div>
      </div>

      <div class="bg-bgCard border border-borderDark rounded-xl p-4">
        <h3 class="text-xs font-semibold uppercase tracking-wider text-[#9CA3AF] mb-3">Response Time (Last 24 Hours)</h3>
        <div class="h-56">
          <canvas id="latency-chart"></canvas>
        </div>
      </div>

      <div class="bg-bgCard border border-borderDark rounded-xl overflow-hidden">
        <div class="px-4 py-3 border-b border-borderDark">
          <h3 class="text-xs font-semibold uppercase tracking-wider text-[#9CA3AF]">Latest Incidents</h3>
        </div>
        <div class="overflow-x-auto">
          <table class="w-full text-left text-xs">
            <thead class="bg-bgMain/60 text-[#9CA3AF] uppercase border-b border-borderDark">
              <tr>
                <th class="px-4 py-2.5">Status</th>
                <th class="px-4 py-2.5">Root Cause</th>
                <th class="px-4 py-2.5">Started</th>
                <th class="px-4 py-2.5">Duration</th>
              </tr>
            </thead>
            <tbody id="detail-incidents-body" class="divide-y divide-borderDark"></tbody>
          </table>
        </div>
      </div>
    </div>
  </div>

  <script>
    const IS_ADMIN = ${isAdmin ? 'true' : 'false'};
    const TOKEN_KEY = 'uptime_admin_token';
    const state = {
      view: 'monitors',
      monitors: [],
      summary: null,
      search: '',
      filter: 'ALL',
      countdown: 60,
      activeDetailId: null,
      chart: null,
    };

    function getToken() { return localStorage.getItem(TOKEN_KEY) || ''; }
    function updateTokenBadge() {
      const badge = document.getElementById('token-status-badge');
      if (!badge) return;
      const hasToken = Boolean(getToken());
      badge.textContent = hasToken ? 'Saved' : 'Unset';
      badge.className = hasToken
        ? 'px-1.5 py-0.5 rounded text-[10px] font-mono bg-statusUp/20 text-statusUp'
        : 'px-1.5 py-0.5 rounded text-[10px] font-mono bg-[#283347] text-[#9CA3AF]';
    }

    function showToast(message, isError = false) {
      const toast = document.getElementById('toast');
      toast.textContent = message;
      toast.className = 'fixed bottom-5 right-5 z-50 px-4 py-2.5 rounded-lg text-sm font-medium shadow-xl border ' +
        (isError ? 'bg-[#2a1518] border-statusDown text-statusDown' : 'bg-[#12291e] border-statusUp text-statusUp');
      toast.classList.remove('hidden');
      clearTimeout(toast._timer);
      toast._timer = setTimeout(() => toast.classList.add('hidden'), 3200);
    }

    async function apiFetch(path, options = {}) {
      const headers = new Headers(options.headers || {});
      if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
      if (IS_ADMIN) {
        const token = getToken();
        if (token) headers.set('Authorization', 'Bearer ' + token);
      }
      const res = await fetch(path, { ...options, headers });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 401 && IS_ADMIN) {
          const tm = document.getElementById('token-modal');
          if (tm) tm.classList.remove('hidden');
        }
        throw new Error(data.error || 'Request failed (' + res.status + ')');
      }
      return data;
    }

    function formatDateTime(ts) {
      if (!ts) return '—';
      return new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }

    function formatDuration(startedAt, resolvedAt) {
      const end = resolvedAt || Date.now();
      const diffSec = Math.max(0, Math.floor((end - startedAt) / 1000));
      const h = Math.floor(diffSec / 3600);
      const m = Math.floor((diffSec % 3600) / 60);
      const s = diffSec % 60;
      if (h > 0) return h + 'h ' + m + 'm';
      if (m > 0) return m + 'm ' + s + 's';
      return s + 's';
    }

    function escapeHtml(str) {
      return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function getEffectiveStatus(m) {
      return m.is_paused === 1 ? 'PAUSED' : (m.current_status || 'PENDING');
    }

    function statusDotClass(st) {
      if (st === 'UP') return 'pulse-dot bg-statusUp';
      if (st === 'DOWN') return 'pulse-dot bg-statusDown';
      if (st === 'PAUSED') return 'pulse-dot static-dot bg-statusPaused';
      return 'pulse-dot static-dot bg-statusPending';
    }

    function renderSummary(summary) {
      if (!summary) return;
      document.getElementById('summary-up').textContent = summary.upCount;
      document.getElementById('summary-down').textContent = summary.downCount;
      document.getElementById('summary-paused').textContent = summary.pausedCount;
      document.getElementById('summary-uptime').textContent = summary.overallUptime24h !== null ? summary.overallUptime24h + '%' : '—';
      document.getElementById('summary-incidents').textContent = summary.incidents24h;
      document.getElementById('summary-latency').textContent = summary.avgLatency24h !== null ? summary.avgLatency24h + ' ms' : '—';
    }

    function renderHeartbeatBars(heartbeats) {
      const totalSlots = 60;
      const emptyCount = Math.max(0, totalSlots - heartbeats.length);
      const bars = [];
      for (let i = 0; i < emptyCount; i++) bars.push('<span class="hb-bar bg-[#283347]/60"></span>');
      for (const hb of heartbeats) {
        const color = hb.status === 'UP' ? 'bg-statusUp' : 'bg-statusDown';
        const meta = encodeURIComponent(JSON.stringify({ status: hb.status, code: hb.status_code, latency: hb.latency_ms, time: hb.checked_at, error: hb.error_message }));
        bars.push('<span class="hb-bar ' + color + '" data-hb="' + meta + '"></span>');
      }
      return bars.join('');
    }

    function renderMonitors() {
      const container = document.getElementById('monitors-list');
      const query = state.search.toLowerCase();
      const filtered = state.monitors.filter((m) => {
        const st = getEffectiveStatus(m);
        if (state.filter !== 'ALL' && st !== state.filter) return false;
        if (query && !m.name.toLowerCase().includes(query) && !m.url.toLowerCase().includes(query)) return false;
        return true;
      });

      if (filtered.length === 0) {
        container.innerHTML = '<div class="bg-bgCard border border-borderDark rounded-xl p-10 text-center text-[#9CA3AF] text-sm">' +
          (IS_ADMIN ? 'No monitors found. Click <strong class="text-white">+ New Monitor</strong> to add one.' : 'No monitors available right now.') +
          '</div>';
        return;
      }

      container.innerHTML = filtered.map((m) => {
        const st = getEffectiveStatus(m);
        const uptimeText = m.uptime_24h !== null ? m.uptime_24h + '%' : '—';
        const uptimeColor = m.uptime_24h === null ? 'text-[#9CA3AF]' : m.uptime_24h >= 99 ? 'text-statusUp' : m.uptime_24h >= 95 ? 'text-statusPaused' : 'text-statusDown';
        const adminMenu = IS_ADMIN
          ? '<div class="relative" onclick="event.stopPropagation()">' +
              '<button class="menu-trigger px-2 py-1 rounded hover:bg-bgMain text-[#9CA3AF] hover:text-white text-base cursor-pointer" data-id="' + m.id + '">⋮</button>' +
              '<div class="action-menu hidden absolute right-0 mt-1 w-40 bg-bgSidebar border border-borderDark rounded-lg shadow-xl z-30 py-1 text-xs">' +
                '<button class="act-ping w-full text-left px-3 py-2 hover:bg-bgCard cursor-pointer" data-id="' + m.id + '">Test Ping Now</button>' +
                '<button class="act-toggle w-full text-left px-3 py-2 hover:bg-bgCard cursor-pointer" data-id="' + m.id + '">' + (m.is_paused === 1 ? 'Resume' : 'Pause') + '</button>' +
                '<button class="act-edit w-full text-left px-3 py-2 hover:bg-bgCard cursor-pointer" data-id="' + m.id + '">Edit</button>' +
                '<button class="act-delete w-full text-left px-3 py-2 hover:bg-bgCard text-statusDown cursor-pointer" data-id="' + m.id + '">Delete</button>' +
              '</div>' +
            '</div>'
          : '';

        return '<div class="monitor-card bg-bgCard hover:bg-bgCardHover border border-borderDark rounded-xl p-4 transition flex flex-col sm:flex-row sm:items-center justify-between gap-4 cursor-pointer" data-id="' + m.id + '">' +
          '<div class="flex items-start gap-3 min-w-0 flex-1">' +
            '<span class="' + statusDotClass(st) + ' mt-1.5"></span>' +
            '<div class="min-w-0">' +
              '<div class="flex items-center gap-2 flex-wrap">' +
                '<span class="font-semibold text-sm text-white truncate">' + escapeHtml(m.name) + '</span>' +
                '<span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-bgMain border border-borderDark text-[#9CA3AF]">HTTP(s)</span>' +
                (st === 'PAUSED' ? '<span class="px-1.5 py-0.5 rounded text-[10px] font-mono bg-statusPaused/15 text-statusPaused">PAUSED</span>' : '') +
              '</div>' +
              '<div class="text-xs font-mono text-[#9CA3AF] truncate mt-0.5">' + escapeHtml(m.url) + '</div>' +
            '</div>' +
          '</div>' +
          '<div class="flex items-center justify-between sm:justify-end gap-4 shrink-0">' +
            '<div class="hidden md:flex items-center gap-[3px]" onclick="event.stopPropagation()">' + renderHeartbeatBars(m.heartbeats || []) + '</div>' +
            '<div class="text-right min-w-[64px]">' +
              '<div class="text-sm font-bold font-mono ' + uptimeColor + '">' + uptimeText + '</div>' +
              '<div class="text-[11px] font-mono text-[#9CA3AF]">' + (m.last_latency_ms !== null ? m.last_latency_ms + ' ms' : '—') + '</div>' +
            '</div>' +
            adminMenu +
          '</div>' +
        '</div>';
      }).join('');
    }

    async function loadDashboard() {
      try {
        const data = await apiFetch('/api/dashboard');
        state.summary = data.summary;
        state.monitors = data.monitors;
        renderSummary(data.summary);
        renderMonitors();
      } catch (err) {
        showToast(err.message, true);
      }
    }

    async function loadGlobalIncidents() {
      const tbody = document.getElementById('global-incidents-body');
      tbody.innerHTML = '<tr><td colspan="5" class="px-4 py-8 text-center text-[#9CA3AF]">Loading incidents...</td></tr>';
      try {
        const { incidents } = await apiFetch('/api/incidents');
        if (incidents.length === 0) {
          tbody.innerHTML = '<tr><td colspan="5" class="px-4 py-8 text-center text-[#9CA3AF]">No incidents recorded yet.</td></tr>';
          return;
        }
        tbody.innerHTML = incidents.map((inc) => {
          const ongoing = !inc.resolved_at;
          return '<tr class="hover:bg-bgCardHover/50">' +
            '<td class="px-4 py-3"><span class="px-2 py-0.5 rounded text-[11px] font-mono ' + (ongoing ? 'bg-statusDown/20 text-statusDown' : 'bg-statusUp/15 text-statusUp') + '">' + (ongoing ? 'Ongoing' : 'Resolved') + '</span></td>' +
            '<td class="px-4 py-3"><div class="font-medium text-white">' + escapeHtml(inc.monitor_name) + '</div><div class="text-xs font-mono text-[#9CA3AF]">' + escapeHtml(inc.monitor_url) + '</div></td>' +
            '<td class="px-4 py-3 text-xs font-mono text-[#F3F4F6]">' + escapeHtml(inc.cause) + '</td>' +
            '<td class="px-4 py-3 text-xs text-[#9CA3AF]">' + formatDateTime(inc.started_at) + '</td>' +
            '<td class="px-4 py-3 text-xs font-mono">' + formatDuration(inc.started_at, inc.resolved_at) + '</td>' +
          '</tr>';
        }).join('');
      } catch (err) {
        showToast(err.message, true);
      }
    }

    async function openMonitorDetails(id) {
      state.activeDetailId = id;
      document.getElementById('details-drawer').classList.remove('hidden');
      try {
        const data = await apiFetch('/api/monitors/' + id + '/details');
        const { monitor, uptime24h, avgLatency24h, heartbeats, incidents } = data;
        const st = getEffectiveStatus(monitor);
        document.getElementById('detail-dot').className = statusDotClass(st);
        document.getElementById('detail-name').textContent = monitor.name;
        const urlEl = document.getElementById('detail-url');
        urlEl.textContent = monitor.url;
        urlEl.href = monitor.url;
        const statusEl = document.getElementById('detail-status');
        statusEl.textContent = st;
        statusEl.className = 'text-lg font-bold font-mono mt-1 ' + (st === 'UP' ? 'text-statusUp' : st === 'DOWN' ? 'text-statusDown' : 'text-statusPaused');
        document.getElementById('detail-uptime').textContent = uptime24h !== null ? uptime24h + '%' : '—';
        document.getElementById('detail-latency').textContent = avgLatency24h !== null ? avgLatency24h + ' ms' : '—';
        const toggleBtn = document.getElementById('detail-toggle-btn');
        if (toggleBtn) toggleBtn.textContent = monitor.is_paused === 1 ? 'Resume' : 'Pause';
        renderDetailChart(heartbeats);
        renderDetailIncidents(incidents);
      } catch (err) {
        showToast(err.message, true);
      }
    }

    function renderDetailChart(heartbeats) {
      const ctx = document.getElementById('latency-chart').getContext('2d');
      if (state.chart) state.chart.destroy();
      const labels = heartbeats.map((hb) => new Date(hb.checked_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
      const values = heartbeats.map((hb) => hb.latency_ms ?? 0);
      const gradient = ctx.createLinearGradient(0, 0, 0, 220);
      gradient.addColorStop(0, 'rgba(59, 214, 113, 0.35)');
      gradient.addColorStop(1, 'rgba(59, 214, 113, 0.0)');
      state.chart = new Chart(ctx, {
        type: 'line',
        data: { labels, datasets: [{ label: 'Latency (ms)', data: values, borderColor: '#3BD671', backgroundColor: gradient, borderWidth: 2, fill: true, tension: 0.35, pointRadius: 0, pointHitRadius: 10 }] },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: { legend: { display: false } },
          scales: {
            x: { ticks: { color: '#9CA3AF', maxTicksLimit: 8 }, grid: { color: 'rgba(40, 51, 71, 0.4)' } },
            y: { beginAtZero: true, ticks: { color: '#9CA3AF', callback: (v) => v + ' ms' }, grid: { color: 'rgba(40, 51, 71, 0.4)' } },
          },
        },
      });
    }

    function renderDetailIncidents(incidents) {
      const tbody = document.getElementById('detail-incidents-body');
      if (incidents.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" class="px-4 py-6 text-center text-[#9CA3AF]">No incidents for this monitor.</td></tr>';
        return;
      }
      tbody.innerHTML = incidents.map((inc) => {
        const ongoing = !inc.resolved_at;
        return '<tr>' +
          '<td class="px-4 py-2.5"><span class="px-2 py-0.5 rounded text-[11px] font-mono ' + (ongoing ? 'bg-statusDown/20 text-statusDown' : 'bg-statusUp/15 text-statusUp') + '">' + (ongoing ? 'Ongoing' : 'Resolved') + '</span></td>' +
          '<td class="px-4 py-2.5 font-mono text-[#F3F4F6]">' + escapeHtml(inc.cause) + '</td>' +
          '<td class="px-4 py-2.5 text-[#9CA3AF]">' + formatDateTime(inc.started_at) + '</td>' +
          '<td class="px-4 py-2.5 font-mono">' + formatDuration(inc.started_at, inc.resolved_at) + '</td>' +
        '</tr>';
      }).join('');
    }

    async function pingMonitorById(id) {
      try {
        showToast('Running check...');
        const res = await apiFetch('/api/monitors/' + id + '/ping', { method: 'POST' });
        showToast('Status: ' + res.status + ' (' + res.latency_ms + ' ms)', res.status === 'DOWN');
        await loadDashboard();
        if (state.activeDetailId === id) await openMonitorDetails(id);
      } catch (err) { showToast(err.message, true); }
    }

    async function toggleMonitorById(id) {
      try {
        const res = await apiFetch('/api/monitors/' + id + '/toggle', { method: 'PATCH' });
        showToast(res.is_paused === 1 ? 'Monitor paused' : 'Monitor resumed');
        await loadDashboard();
        if (state.activeDetailId === id) await openMonitorDetails(id);
      } catch (err) { showToast(err.message, true); }
    }

    async function deleteMonitorById(id) {
      if (!confirm('Delete this monitor and all its history?')) return;
      try {
        await apiFetch('/api/monitors/' + id, { method: 'DELETE' });
        showToast('Monitor deleted');
        if (state.activeDetailId === id) {
          document.getElementById('details-drawer').classList.add('hidden');
          state.activeDetailId = null;
        }
        await loadDashboard();
      } catch (err) { showToast(err.message, true); }
    }

    function openMonitorModal(monitor = null) {
      if (!IS_ADMIN) return;
      document.getElementById('monitor-modal-title').textContent = monitor ? 'Edit Monitor' : 'New Monitor';
      document.getElementById('form-monitor-id').value = monitor ? monitor.id : '';
      document.getElementById('form-name').value = monitor ? monitor.name : '';
      document.getElementById('form-url').value = monitor ? monitor.url : '';
      document.getElementById('form-method').value = monitor ? monitor.method : 'GET';
      document.getElementById('form-status').value = monitor ? monitor.expected_status : 200;
      document.getElementById('form-timeout').value = monitor ? monitor.timeout_ms : 8000;
      document.getElementById('monitor-modal').classList.remove('hidden');
    }

    function closeAllMenus() {
      document.querySelectorAll('.action-menu').forEach((el) => el.classList.add('hidden'));
    }

    document.addEventListener('DOMContentLoaded', () => {
      updateTokenBadge();
      loadDashboard();

      setInterval(() => {
        state.countdown -= 1;
        if (state.countdown <= 0) {
          state.countdown = 60;
          if (state.view === 'monitors') loadDashboard();
          else loadGlobalIncidents();
        }
        document.getElementById('countdown-sec').textContent = state.countdown;
      }, 1000);

      document.getElementById('manual-refresh-btn').addEventListener('click', () => {
        state.countdown = 60;
        document.getElementById('countdown-sec').textContent = '60';
        if (state.view === 'monitors') loadDashboard();
        else loadGlobalIncidents();
      });

      document.querySelectorAll('.nav-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const view = btn.dataset.view;
          state.view = view;
          document.getElementById('page-title').textContent = view === 'monitors' ? 'Monitors' : 'Incidents';
          document.getElementById('view-monitors').classList.toggle('hidden', view !== 'monitors');
          document.getElementById('view-incidents').classList.toggle('hidden', view !== 'incidents');
          document.getElementById('monitor-controls').classList.toggle('hidden', view !== 'monitors');
          document.querySelectorAll('.nav-btn').forEach((b) => {
            const active = b.dataset.view === view;
            b.className = active
              ? 'nav-btn w-full text-left px-3 py-2.5 rounded-lg text-sm font-medium bg-bgCard text-white border border-borderDark cursor-pointer'
              : 'nav-btn w-full text-left px-3 py-2.5 rounded-lg text-sm font-medium text-[#9CA3AF] hover:text-white hover:bg-bgCard/50 border border-transparent cursor-pointer';
          });
          if (view === 'incidents') loadGlobalIncidents();
          else loadDashboard();
          document.getElementById('sidebar').classList.add('-translate-x-full');
          document.getElementById('sidebar-backdrop').classList.add('hidden');
        });
      });

      document.getElementById('open-sidebar-btn').addEventListener('click', () => {
        document.getElementById('sidebar').classList.remove('-translate-x-full');
        document.getElementById('sidebar-backdrop').classList.remove('hidden');
      });
      const hideSidebar = () => {
        document.getElementById('sidebar').classList.add('-translate-x-full');
        document.getElementById('sidebar-backdrop').classList.add('hidden');
      };
      document.getElementById('close-sidebar-btn').addEventListener('click', hideSidebar);
      document.getElementById('sidebar-backdrop').addEventListener('click', hideSidebar);

      document.getElementById('search-input').addEventListener('input', (e) => { state.search = e.target.value; renderMonitors(); });
      document.getElementById('status-filter').addEventListener('change', (e) => { state.filter = e.target.value; renderMonitors(); });

      if (IS_ADMIN) {
        document.getElementById('open-new-monitor-btn').addEventListener('click', () => openMonitorModal());
        document.getElementById('close-monitor-modal').addEventListener('click', () => document.getElementById('monitor-modal').classList.add('hidden'));
        document.getElementById('cancel-monitor-modal').addEventListener('click', () => document.getElementById('monitor-modal').classList.add('hidden'));

        document.getElementById('monitor-form').addEventListener('submit', async (e) => {
          e.preventDefault();
          const id = document.getElementById('form-monitor-id').value;
          const payload = {
            name: document.getElementById('form-name').value.trim(),
            url: document.getElementById('form-url').value.trim(),
            method: document.getElementById('form-method').value,
            expected_status: Number(document.getElementById('form-status').value),
            timeout_ms: Number(document.getElementById('form-timeout').value),
          };
          try {
            if (id) {
              await apiFetch('/api/monitors/' + id, { method: 'PATCH', body: JSON.stringify(payload) });
              showToast('Monitor updated');
            } else {
              await apiFetch('/api/monitors', { method: 'POST', body: JSON.stringify(payload) });
              showToast('Monitor created & checked');
            }
            document.getElementById('monitor-modal').classList.add('hidden');
            await loadDashboard();
          } catch (err) { showToast(err.message, true); }
        });

        document.getElementById('open-token-modal-btn').addEventListener('click', () => {
          document.getElementById('form-admin-token').value = getToken();
          document.getElementById('token-modal').classList.remove('hidden');
        });
        document.getElementById('close-token-modal').addEventListener('click', () => document.getElementById('token-modal').classList.add('hidden'));
        document.getElementById('cancel-token-modal').addEventListener('click', () => document.getElementById('token-modal').classList.add('hidden'));
        document.getElementById('clear-token-btn').addEventListener('click', () => {
          localStorage.removeItem(TOKEN_KEY);
          updateTokenBadge();
          document.getElementById('token-modal').classList.add('hidden');
          showToast('Admin token cleared');
        });
        document.getElementById('token-form').addEventListener('submit', (e) => {
          e.preventDefault();
          const val = document.getElementById('form-admin-token').value.trim();
          if (val) localStorage.setItem(TOKEN_KEY, val);
          else localStorage.removeItem(TOKEN_KEY);
          updateTokenBadge();
          document.getElementById('token-modal').classList.add('hidden');
          showToast('Admin token saved');
        });

        document.getElementById('detail-ping-btn').addEventListener('click', () => { if (state.activeDetailId) pingMonitorById(state.activeDetailId); });
        document.getElementById('detail-toggle-btn').addEventListener('click', () => { if (state.activeDetailId) toggleMonitorById(state.activeDetailId); });
        document.getElementById('detail-delete-btn').addEventListener('click', () => { if (state.activeDetailId) deleteMonitorById(state.activeDetailId); });
      }

      document.getElementById('monitors-list').addEventListener('click', (e) => {
        if (IS_ADMIN) {
          const menuTrigger = e.target.closest('.menu-trigger');
          if (menuTrigger) {
            const menu = menuTrigger.nextElementSibling;
            const wasHidden = menu.classList.contains('hidden');
            closeAllMenus();
            if (wasHidden) menu.classList.remove('hidden');
            return;
          }
          const pingBtn = e.target.closest('.act-ping');
          if (pingBtn) { closeAllMenus(); pingMonitorById(Number(pingBtn.dataset.id)); return; }
          const toggleBtn = e.target.closest('.act-toggle');
          if (toggleBtn) { closeAllMenus(); toggleMonitorById(Number(toggleBtn.dataset.id)); return; }
          const editBtn = e.target.closest('.act-edit');
          if (editBtn) {
            closeAllMenus();
            const mon = state.monitors.find((m) => m.id === Number(editBtn.dataset.id));
            if (mon) openMonitorModal(mon);
            return;
          }
          const deleteBtn = e.target.closest('.act-delete');
          if (deleteBtn) { closeAllMenus(); deleteMonitorById(Number(deleteBtn.dataset.id)); return; }
        }
        const card = e.target.closest('.monitor-card');
        if (card) openMonitorDetails(Number(card.dataset.id));
      });

      document.addEventListener('click', (e) => {
        if (!e.target.closest('.menu-trigger') && !e.target.closest('.action-menu')) closeAllMenus();
      });

      const tooltip = document.getElementById('hb-tooltip');
      document.getElementById('monitors-list').addEventListener('mouseover', (e) => {
        const bar = e.target.closest('.hb-bar[data-hb]');
        if (!bar) return;
        const info = JSON.parse(decodeURIComponent(bar.dataset.hb));
        tooltip.innerHTML =
          '<div class="font-semibold ' + (info.status === 'UP' ? 'text-statusUp' : 'text-statusDown') + '">' +
          info.status + (info.code ? ' (HTTP ' + info.code + ')' : '') + '</div>' +
          '<div class="font-mono text-white">' + (info.latency ?? '—') + ' ms</div>' +
          '<div class="text-[#9CA3AF]">' + formatDateTime(info.time) + '</div>' +
          (info.error ? '<div class="text-statusDown mt-0.5 max-w-[200px] break-words">' + escapeHtml(info.error) + '</div>' : '');
        const rect = bar.getBoundingClientRect();
        tooltip.style.left = Math.min(rect.left, window.innerWidth - 220) + 'px';
        tooltip.style.top = Math.max(8, rect.top - 76) + 'px';
        tooltip.classList.remove('hidden');
      });

      document.getElementById('monitors-list').addEventListener('mouseout', (e) => {
        if (e.target.closest('.hb-bar[data-hb]')) tooltip.classList.add('hidden');
      });

      document.getElementById('close-details-drawer').addEventListener('click', () => {
        document.getElementById('details-drawer').classList.add('hidden');
        state.activeDetailId = null;
      });
    });
  </script>
</body>
</html>`;
}

// ============================================================================
// HTTP Fetch Router & Scheduled Cron Export
// ============================================================================

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;

    try {
      // Favicon (avoid 404 console error)
      if (method === 'GET' && pathname === '/favicon.ico') {
        return new Response(null, { status: 204 });
      }

      // Public Status Page (Read-Only)
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        return new Response(renderHtml(false), {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }

      // Hidden Admin Console
      if (method === 'GET' && (pathname === '/pages-admin' || pathname === '/pages-admin/')) {
        return new Response(renderHtml(true), {
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'X-Robots-Tag': 'noindex, nofollow',
          },
        });
      }

      const db = getDb(env);
      if (!db) {
        return jsonResponse(
          { error: 'Database connection is not configured on this deployment.' },
          503
        );
      }

      // GET /api/dashboard
      if (method === 'GET' && pathname === '/api/dashboard') {
        const data = await getDashboardData(db);
        return jsonResponse(data);
      }

      // GET /api/incidents
      if (method === 'GET' && pathname === '/api/incidents') {
        await ensureSchema(db);
        const { results } = await db.prepare(`
          SELECT
            i.id, i.monitor_id, i.cause, i.started_at, i.resolved_at,
            m.name AS monitor_name, m.url AS monitor_url
          FROM incidents i
          INNER JOIN monitors m ON m.id = i.monitor_id
          ORDER BY i.started_at DESC
          LIMIT 100
        `).all();
        return jsonResponse({ incidents: results ?? [] });
      }

      // GET /api/monitors/:id/details
      const detailsMatch = pathname.match(/^\/api\/monitors\/(\d+)\/details$/);
      if (method === 'GET' && detailsMatch) {
        const id = Number(detailsMatch[1]);
        const details = await getMonitorDetails(db, id);
        if (!details) return jsonResponse({ error: 'Monitor not found' }, 404);
        return jsonResponse(details);
      }

      // POST /api/monitors (Admin Only)
      if (method === 'POST' && pathname === '/api/monitors') {
        const auth = verifyAdmin(request, env);
        if (!auth.ok) {
          return jsonResponse({ error: auth.error }, auth.status);
        }
        await ensureSchema(db);

        let body;
        try {
          body = await request.json();
        } catch {
          return jsonResponse({ error: 'Invalid JSON payload' }, 400);
        }

        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const targetUrl = typeof body.url === 'string' ? body.url.trim() : '';
        const reqMethod =
          typeof body.method === 'string' &&
          ['GET', 'HEAD', 'POST'].includes(body.method.toUpperCase())
            ? body.method.toUpperCase()
            : 'GET';
        const expectedStatus = Number(body.expected_status ?? 200);
        const timeoutMs = Math.min(Math.max(Number(body.timeout_ms ?? 8000), 1000), 25000);
        const intervalMin = Math.max(Number(body.interval_min ?? 5), 1);

        if (!name) return jsonResponse({ error: 'Monitor name is required' }, 400);
        if (!isValidHttpUrl(targetUrl)) {
          return jsonResponse({ error: 'Valid http:// or https:// URL is required' }, 400);
        }
        if (!Number.isInteger(expectedStatus) || expectedStatus < 100 || expectedStatus > 599) {
          return jsonResponse({ error: 'Expected status must be 100-599' }, 400);
        }

        const createdAt = Date.now();
        const insertRes = await db.prepare(
          `INSERT INTO monitors (name, url, method, expected_status, timeout_ms, interval_min, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(name, targetUrl, reqMethod, expectedStatus, timeoutMs, intervalMin, createdAt)
          .run();

        const newId = Number(insertRes.meta.last_row_id);
        const createdMonitor = await db.prepare('SELECT * FROM monitors WHERE id = ?')
          .bind(newId)
          .first();

        if (createdMonitor) {
          await checkSingleMonitor(env, createdMonitor);
        }

        const updated = await db.prepare('SELECT * FROM monitors WHERE id = ?')
          .bind(newId)
          .first();
        return jsonResponse({ monitor: updated }, 201);
      }

      // PATCH /api/monitors/:id/toggle (Admin Only)
      const toggleMatch = pathname.match(/^\/api\/monitors\/(\d+)\/toggle$/);
      if (method === 'PATCH' && toggleMatch) {
        const auth = verifyAdmin(request, env);
        if (!auth.ok) {
          return jsonResponse({ error: auth.error }, auth.status);
        }
        await ensureSchema(db);
        const id = Number(toggleMatch[1]);
        const existing = await db.prepare('SELECT * FROM monitors WHERE id = ?')
          .bind(id)
          .first();
        if (!existing) return jsonResponse({ error: 'Monitor not found' }, 404);

        const nextPaused = existing.is_paused === 1 ? 0 : 1;
        await db.prepare('UPDATE monitors SET is_paused = ? WHERE id = ?')
          .bind(nextPaused, id)
          .run();
        return jsonResponse({ id, is_paused: nextPaused });
      }

      // POST /api/monitors/:id/ping (Admin Only)
      const pingMatch = pathname.match(/^\/api\/monitors\/(\d+)\/ping$/);
      if (method === 'POST' && pingMatch) {
        const auth = verifyAdmin(request, env);
        if (!auth.ok) {
          return jsonResponse({ error: auth.error }, auth.status);
        }
        await ensureSchema(db);
        const id = Number(pingMatch[1]);
        const monitor = await db.prepare('SELECT * FROM monitors WHERE id = ?')
          .bind(id)
          .first();
        if (!monitor) return jsonResponse({ error: 'Monitor not found' }, 404);

        const outcome = await checkSingleMonitor(env, monitor);
        return jsonResponse({
          status: outcome.status,
          status_code: outcome.statusCode,
          latency_ms: outcome.latencyMs,
          error_message: outcome.errorMessage,
          checked_at: outcome.checkedAt,
        });
      }

      // PATCH or DELETE /api/monitors/:id (Admin Only)
      const idMatch = pathname.match(/^\/api\/monitors\/(\d+)$/);
      if (idMatch && (method === 'PATCH' || method === 'DELETE')) {
        const auth = verifyAdmin(request, env);
        if (!auth.ok) {
          return jsonResponse({ error: auth.error }, auth.status);
        }
        await ensureSchema(db);
        const id = Number(idMatch[1]);

        if (method === 'DELETE') {
          const res = await db.prepare('DELETE FROM monitors WHERE id = ?')
            .bind(id)
            .run();
          if ((res.meta.changes ?? 0) === 0) {
            return jsonResponse({ error: 'Monitor not found' }, 404);
          }
          return jsonResponse({ deleted: true, id });
        }

        const existing = await db.prepare('SELECT * FROM monitors WHERE id = ?')
          .bind(id)
          .first();
        if (!existing) return jsonResponse({ error: 'Monitor not found' }, 404);

        let body;
        try {
          body = await request.json();
        } catch {
          return jsonResponse({ error: 'Invalid JSON payload' }, 400);
        }

        const name =
          typeof body.name === 'string' && body.name.trim()
            ? body.name.trim()
            : existing.name;
        const targetUrl =
          typeof body.url === 'string' && body.url.trim()
            ? body.url.trim()
            : existing.url;
        const reqMethod =
          typeof body.method === 'string' &&
          ['GET', 'HEAD', 'POST'].includes(body.method.toUpperCase())
            ? body.method.toUpperCase()
            : existing.method;
        const expectedStatus = Number(
          body.expected_status ?? existing.expected_status
        );
        const timeoutMs = Math.min(
          Math.max(Number(body.timeout_ms ?? existing.timeout_ms), 1000),
          25000
        );

        if (!isValidHttpUrl(targetUrl)) {
          return jsonResponse({ error: 'Valid http:// or https:// URL is required' }, 400);
        }

        await db.prepare(
          `UPDATE monitors
           SET name = ?, url = ?, method = ?, expected_status = ?, timeout_ms = ?
           WHERE id = ?`
        )
          .bind(name, targetUrl, reqMethod, expectedStatus, timeoutMs, id)
          .run();

        const updated = await db.prepare('SELECT * FROM monitors WHERE id = ?')
          .bind(id)
          .first();
        return jsonResponse({ monitor: updated });
      }

      return jsonResponse({ error: 'Not Found' }, 404);
    } catch (err) {
      return jsonResponse({ error: filterApiError(err) }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runChecks(env));
  },
};