// Sends yesterday's min/max per sensor (plus outdoor, and how complete the
// data was) to Telegram once a day. "Yesterday" is the calendar day in
// SUMMARY_TIMEZONE, so the numbers match what the dashboard shows.
//
// Usage: node scripts/daily-summary.mjs
//        DRY_RUN=1 node scripts/daily-summary.mjs   (prints, doesn't send)
// Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
//                    TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (not for DRY_RUN)
// Optional: SUMMARY_TIMEZONE (default Europe/Paris), DASHBOARD_URL (adds the
//           outdoor line, from the dashboard's own Open-Meteo endpoint, and a link)

const TIME_ZONE = process.env.SUMMARY_TIMEZONE || "Europe/Paris";
const PAGE_SIZE = 1000; // PostgREST's default max rows per request on Supabase
// A gap shorter than this is just normal jitter around the ~60 s post interval.
const NOTABLE_GAP_MS = 5 * 60 * 1000;

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}

// --- time zone helpers ------------------------------------------------------

function zonedParts(ms, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ms));
  const map = {};
  for (const p of parts) if (p.type !== "literal") map[p.type] = Number(p.value);
  if (map.hour === 24) map.hour = 0;
  return map;
}

// UTC ms of local midnight starting the given calendar day in `timeZone`.
// Two passes so a DST change between the guess and the answer is handled.
export function zonedMidnight(year, month, day, timeZone) {
  const target = Date.UTC(year, month - 1, day);
  let ms = target;
  for (let i = 0; i < 2; i++) {
    const p = zonedParts(ms, timeZone);
    const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    ms += target - wall;
  }
  return ms;
}

// [start, end) of the calendar day before the one containing `nowMs`.
export function yesterdayWindow(nowMs, timeZone) {
  const today = zonedParts(nowMs, timeZone);
  const end = zonedMidnight(today.year, today.month, today.day, timeZone);
  const y = new Date(Date.UTC(today.year, today.month - 1, today.day - 1));
  const start = zonedMidnight(y.getUTCFullYear(), y.getUTCMonth() + 1, y.getUTCDate(), timeZone);
  return { start, end };
}

function hhmm(ms, timeZone) {
  return new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit" }).format(ms);
}

function dayLabel(ms, timeZone) {
  return new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", day: "numeric", month: "short" }).format(ms);
}

// --- summarising --------------------------------------------------------------

// Same rule as dashboard-web/lib/devices.ts: the DHT22 posts under the
// board's MAC, which is unreadable on a phone.
const MAC = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/i;
export function deviceLabel(deviceId) {
  if (MAC.test(deviceId)) return `DHT22 (${deviceId.slice(-5).replace(":", "")})`;
  return deviceId;
}

function extremes(points, key) {
  let min = null;
  let max = null;
  for (const p of points) {
    if (min === null || p[key] < min[key]) min = p;
    if (max === null || p[key] > max[key]) max = p;
  }
  return { min, max };
}

// rows: [{ device_id, temperature, humidity, ms }] sorted by ms, all in [start, end).
export function summariseDevices(rows, start, end) {
  const byDevice = new Map();
  for (const row of rows) {
    if (!byDevice.has(row.device_id)) byDevice.set(row.device_id, []);
    byDevice.get(row.device_id).push(row);
  }

  const expectedMinutes = Math.round((end - start) / 60_000); // 1380/1440/1500 with DST
  const summaries = [];
  for (const [deviceId, points] of byDevice) {
    const minutes = new Set(points.map((p) => Math.floor(p.ms / 60_000)));

    // Longest stretch without a reading, counting the edges of the day so a
    // sensor that died at 20:00 shows a 4-hour gap rather than none.
    let gap = { ms: 0, from: start };
    let prev = start;
    for (const p of [...points, { ms: end }]) {
      if (p.ms - prev > gap.ms) gap = { ms: p.ms - prev, from: prev };
      prev = p.ms;
    }

    summaries.push({
      deviceId,
      label: deviceLabel(deviceId),
      count: points.length,
      coverage: Math.min(1, minutes.size / expectedMinutes),
      temperature: extremes(points, "temperature"),
      humidity: extremes(points, "humidity"),
      longestGap: gap.ms >= NOTABLE_GAP_MS ? gap : null,
    });
  }
  summaries.sort((a, b) => a.label.localeCompare(b.label));
  return summaries;
}

function escapeHtml(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function durationLabel(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

export function formatMessage({ start, timeZone, devices, outdoor, dashboardUrl }) {
  const t = (ms) => hhmm(ms, timeZone);
  const lines = [`<b>📊 ${escapeHtml(dayLabel(start, timeZone))}</b>`];

  if (devices.length === 0) {
    lines.push("", "No readings at all yesterday.");
  }
  for (const d of devices) {
    const { min: tMin, max: tMax } = d.temperature;
    const { min: hMin, max: hMax } = d.humidity;
    lines.push(
      "",
      `<b>${escapeHtml(d.label)}</b>`,
      `🌡 ${tMin.temperature.toFixed(1)} °C <i>(${t(tMin.ms)})</i> → ${tMax.temperature.toFixed(1)} °C <i>(${t(tMax.ms)})</i>`,
      `💧 ${Math.round(hMin.humidity)} % → ${Math.round(hMax.humidity)} %`,
    );
    const coverage = Math.floor(d.coverage * 100);
    if (d.longestGap) {
      lines.push(`⚠️ ${coverage}% of minutes logged; longest gap ${durationLabel(d.longestGap.ms)} from ${t(d.longestGap.from)}`);
    } else if (coverage < 95) {
      lines.push(`⚠️ ${coverage}% of minutes logged`);
    }
  }

  if (outdoor && outdoor.length > 0) {
    const { min: tMin, max: tMax } = extremes(outdoor, "temperature");
    const { min: hMin, max: hMax } = extremes(outdoor, "humidity");
    lines.push(
      "",
      "<b>Outdoor</b>",
      `🌡 ${tMin.temperature.toFixed(1)} °C <i>(${t(tMin.ms)})</i> → ${tMax.temperature.toFixed(1)} °C <i>(${t(tMax.ms)})</i>`,
      `💧 ${Math.round(hMin.humidity)} % → ${Math.round(hMax.humidity)} %`,
    );
  }

  if (dashboardUrl) lines.push("", `<a href="${escapeHtml(dashboardUrl)}">Open dashboard</a>`);
  return lines.join("\n");
}

// --- I/O ------------------------------------------------------------------------

async function fetchReadings(supabaseUrl, key, start, end) {
  const rows = [];
  // Ordered by the primary key so pages can't shift or overlap.
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const params = new URLSearchParams({
      select: "device_id,temperature,humidity,received_at",
      order: "id.asc",
    });
    params.append("received_at", `gte.${new Date(start).toISOString()}`);
    params.append("received_at", `lt.${new Date(end).toISOString()}`);
    const res = await fetch(`${supabaseUrl}/rest/v1/readings?${params}`, {
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        Range: `${offset}-${offset + PAGE_SIZE - 1}`,
      },
    });
    if (!res.ok) {
      throw new Error(`Supabase request failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    }
    const page = await res.json();
    for (const r of page) {
      rows.push({ device_id: r.device_id, temperature: r.temperature, humidity: r.humidity, ms: Date.parse(r.received_at) });
    }
    if (page.length < PAGE_SIZE) break;
  }
  return rows.sort((a, b) => a.ms - b.ms);
}

// Outdoor comes from the dashboard's own endpoint, which already knows the
// station's coordinates; this keeps them out of the GitHub secrets. Best
// effort: a failure just drops the outdoor line.
async function fetchOutdoor(dashboardUrl, start, end) {
  if (!dashboardUrl) return null;
  try {
    const res = await fetch(`${dashboardUrl.replace(/\/$/, "")}/api/weather/history?range_hours=48`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    if (!body.ok) throw new Error(body.error);
    return body.points
      .map((p) => ({ temperature: p.temperature, humidity: p.humidity, ms: Date.parse(p.observedAt) }))
      .filter((p) => p.ms >= start && p.ms < end);
  } catch (error) {
    console.warn("outdoor weather skipped:", error.message);
    return null;
  }
}

async function sendTelegramMessage(botToken, chatId, text) {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true }),
  });
  if (!res.ok) {
    throw new Error(`Telegram sendMessage failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  }
}

async function main() {
  const dryRun = Boolean(process.env.DRY_RUN);
  const supabaseUrl = requireEnv("SUPABASE_URL");
  const supabaseKey = requireEnv("SUPABASE_SERVICE_ROLE_KEY");
  const dashboardUrl = process.env.DASHBOARD_URL || null;

  const { start, end } = yesterdayWindow(Date.now(), TIME_ZONE);
  const [rows, outdoor] = await Promise.all([
    fetchReadings(supabaseUrl, supabaseKey, start, end),
    fetchOutdoor(dashboardUrl, start, end),
  ]);
  const devices = summariseDevices(rows, start, end);
  const message = formatMessage({ start, timeZone: TIME_ZONE, devices, outdoor, dashboardUrl });

  console.log(`window ${new Date(start).toISOString()} .. ${new Date(end).toISOString()}, ${rows.length} rows`);
  if (dryRun) {
    console.log(message);
    return;
  }
  await sendTelegramMessage(requireEnv("TELEGRAM_BOT_TOKEN"), requireEnv("TELEGRAM_CHAT_ID"), message);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error("daily-summary failed:", error.message);
    process.exit(1);
  });
}
