// ============================================================
// MATH ACADEMY — /api/math-academy/xp
//
// VPA Orchestration Contract v1.0 — multi-window XP rollups.
// Same shape as reading-academy/api/_handlers/xp.js and the in-house
// /api/xp endpoints.
//
// Beta 9 migration (2026-08-05, at Math Academy's request):
//   - Base URL beta5 → beta9; activity range moves from
//     Start-Date/End-Date headers to ?startDate=&endDate= params.
//   - TWO MA calls instead of six: Beta 9's activity response
//     includes the per-task list (tasks[].completedLocal +
//     xpAwarded), so today / yesterday / thisWeek / lastWeek /
//     thisMonth are all derived by bucketing ONE 30-day window's
//     tasks by local date. allTime still needs its own call.
//   - lastEarnedAt is now exact (latest task in the 30-day window)
//     instead of the old day-granularity approximation.
//   - 10-minute success cache per student + stale-on-error.
// ============================================================

const MA_BASE_URL = "https://mathacademy.com/api/beta9";
const CONTRACT_VERSION = "1.0";
const APP_SLUG = "math_academy";
const ALL_TIME_FLOOR = "2010-01-01"; // Math Academy launched 2014; safe floor.

import { createClient } from "@supabase/supabase-js";

const CACHE_TTL_MS = 10 * 60 * 1000;
const xpCache = new Map(); // vpa studentId → { at, payload }

function cacheGet(key) {
  const e = xpCache.get(key);
  return e && Date.now() - e.at < CACHE_TTL_MS ? e.payload : null;
}
function cacheSet(key, payload) {
  if (xpCache.size > 500) xpCache.clear();
  xpCache.set(key, { at: Date.now(), payload });
}
function cacheStale(key) {
  return xpCache.get(key)?.payload || null;
}

function denverDateISO(daysAgo = 0) {
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Denver",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
  if (daysAgo === 0) return today;
  const [y, m, d] = today.split("-").map(Number);
  const utcMs = Date.UTC(y, m - 1, d, 6, 0, 0);
  const past = new Date(utcMs - daysAgo * 86400000);
  const yy = past.getUTCFullYear();
  const mm = String(past.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(past.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

async function maGet(path) {
  const publicKey = process.env.MA_PUBLIC_API_KEY;
  if (!publicKey) throw new Error("MA_PUBLIC_API_KEY env var not configured");
  const res = await fetch(`${MA_BASE_URL}${path}`, {
    headers: {
      "Accept": "application/json",
      "Content-Type": "application/json",
      "Public-API-Key": publicKey,
    },
  });
  if (!res.ok) {
    let body = "";
    try { body = (await res.text()).slice(0, 200); } catch {}
    const err = new Error(`MA ${path} → HTTP ${res.status}${body ? ` — ${body}` : ""}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// Task timestamp → Denver-local YYYY-MM-DD. The LIVE beta9 API
// returns completedLocal/startedLocal as null (unlike the doc's
// example) but always has epoch `completed`/`started` — observed
// in ms; tolerate seconds too per the doc's history note.
function taskDay(t) {
  const local = t?.completedLocal || t?.startedLocal;
  if (local && /^\d{4}-\d{2}-\d{2}/.test(String(local))) {
    return String(local).slice(0, 10);
  }
  const raw = Number(t?.completed ?? t?.started);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const ms = raw > 1e11 ? raw : raw * 1000;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Denver",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(ms));
}

// Beta 9 activity tasks → per-Denver-date XP buckets, plus the
// latest XP-earning task's epoch ms (for an exact lastEarnedAt).
function bucketTasks(tasks) {
  const byDay = new Map();
  let latestMs = null;
  for (const t of tasks || []) {
    const day = taskDay(t);
    if (!day) continue;
    const xp = Number(t?.xpAwarded) || 0;
    byDay.set(day, (byDay.get(day) || 0) + xp);
    const raw = Number(t?.completed ?? t?.started);
    if (xp > 0 && Number.isFinite(raw) && raw > 0) {
      const ms = raw > 1e11 ? raw : raw * 1000;
      if (!latestMs || ms > latestMs) latestMs = ms;
    }
  }
  return { byDay, latestMs };
}

function sumDaysBetween(byDay, startISO, endISO) {
  let sum = 0;
  for (const [day, xp] of byDay) {
    if (day >= startISO && day <= endISO) sum += xp;
  }
  return sum;
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("X-VPA-Contract-Version", CONTRACT_VERSION);
  res.setHeader("Cache-Control", "no-cache");
  if (req.method === "OPTIONS") return res.status(204).end();

  const studentId = req.query.student;
  if (!studentId) return res.status(400).json({ error: "missing ?student=<id>" });
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return res.status(500).json({ error: "supabase env not configured" });
  }

  const debug = req.query.debug === "1";

  const cached = cacheGet(studentId);
  if (cached && !debug) {
    return res.status(200).json({ ...cached, _cached: true });
  }

  try {
    const supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY,
    );

    const { data: link, error: linkErr } = await supabase
      .from("student_app_accounts")
      .select("external_id, learning_apps!inner(slug)")
      .eq("student_id", studentId)
      .eq("learning_apps.slug", APP_SLUG)
      .eq("enabled", true)
      .maybeSingle();
    if (linkErr) throw linkErr;

    if (!link?.external_id) {
      return res.status(200).json({
        studentId, appId: APP_SLUG,
        today: 0, yesterday: 0, thisWeek: 0, lastWeek: 0,
        thisMonth: 0, allTime: 0, lastEarnedAt: null,
        _notLinked: true,
      });
    }

    const maId = link.external_id;
    const today        = denverDateISO(0);
    const yesterday    = denverDateISO(1);
    const startThisWk  = denverDateISO(6);
    const startLastWk  = denverDateISO(13);
    const endLastWk    = denverDateISO(7);
    const startThisMo  = denverDateISO(29);

    // Two calls: one 30-day window (bucketed per day) + all-time totals.
    const [monthResp, allTimeResp] = await Promise.all([
      maGet(
        `/students/${encodeURIComponent(maId)}/activity` +
          `?startDate=${startThisMo}&endDate=${today}`
      ),
      maGet(
        `/students/${encodeURIComponent(maId)}/activity` +
          `?startDate=${ALL_TIME_FLOOR}&endDate=${today}`
      ),
    ]);

    const { byDay, latestMs } = bucketTasks(monthResp?.activity?.tasks);
    const thisMonthXp =
      Number(monthResp?.activity?.totals?.xpAwarded) ||
      sumDaysBetween(byDay, startThisMo, today);
    const allTimeXp = Number(allTimeResp?.activity?.totals?.xpAwarded) || 0;

    // lastEarnedAt: exact within the 30-day window. Older-than-30-days
    // earnings fall back to null, matching the old behavior's spirit.
    const lastEarnedAt = latestMs ? new Date(latestMs).toISOString() : null;

    const payload = {
      studentId, appId: APP_SLUG,
      today: byDay.get(today) || 0,
      yesterday: byDay.get(yesterday) || 0,
      thisWeek: sumDaysBetween(byDay, startThisWk, today),
      lastWeek: sumDaysBetween(byDay, startLastWk, endLastWk),
      thisMonth: thisMonthXp,
      allTime: allTimeXp,
      lastEarnedAt,
    };
    cacheSet(studentId, payload);
    if (debug) {
      // Shape-only diagnostics: how many tasks came back and what the
      // first one looks like (no student PII beyond ids/topic names).
      const tasks = monthResp?.activity?.tasks || [];
      return res.status(200).json({
        ...payload,
        _debug: {
          monthTaskCount: Array.isArray(tasks) ? tasks.length : null,
          monthActivityKeys: Object.keys(monthResp?.activity || {}),
          firstTaskSample: JSON.stringify(tasks[0] ?? null).slice(0, 600),
          monthTotalsRaw: monthResp?.activity?.totals ?? null,
        },
      });
    }
    return res.status(200).json(payload);
  } catch (err) {
    const stale = cacheStale(studentId);
    if (stale) {
      return res.status(200).json({ ...stale, _stale: true });
    }
    return res.status(500).json({ error: "xp fetch failed", details: err.message });
  }
}
