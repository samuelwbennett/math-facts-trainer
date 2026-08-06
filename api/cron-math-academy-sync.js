// ============================================================
// CRON — /api/cron-math-academy-sync
//
// Pulls each MA-linked student's per-day XP from the Math Academy
// partner API and writes it into our `daily_progress.per_app
// .math_academy.xp`. Without this, MA activity is invisible to the
// attendance economy + cross-app XP rollup (because MA sessions
// happen on mathacademy.com, not in our app — they never touch
// daily_progress directly the way Math Facts / Reading Facts /
// Reading Academy do).
//
// Schedule: see math-facts-trainer-react/vercel.json `crons`.
// Vercel hits this endpoint with no body, no auth — it relies on
// the cron infrastructure being the only caller. We add a header
// check (CRON_SECRET) for defense in depth.
//
// What gets written per student:
//   - A rolling window of the last BACKFILL_DAYS days (default 7).
//     Re-syncing several trailing days makes the job self-healing: a
//     missed run (or a multi-day outage) is recovered next time, so an
//     MA-active weekday can't silently lose its attendance credit. A
//     manual run may pass ?days=N for a one-time deeper backfill.
//
// Idempotent: SET pattern on per_app.math_academy, recomputes
// total_xp from per_app sum. Safe to re-run as often as needed.
// ============================================================

import { createClient } from "@supabase/supabase-js";

// Beta 9 (2026-08-05, at Math Academy's request — beta5/beta6 being
// retired, and they asked us to pace our call volume). One windowed
// activity call per student now covers the whole backfill window;
// per-day XP is derived by bucketing tasks[].completedLocal. That
// cuts this job from BACKFILL_DAYS calls per student to ONE.
const MA_BASE_URL = "https://mathacademy.com/api/beta9";
const APP_SLUG = "math_academy";

// How many trailing days each run re-syncs. Was effectively 2 (today +
// yesterday), which permanently dropped attendance credit whenever the
// cron missed more than one day — MA-active weekdays then never landed
// in daily_progress, so the attendance economy under-paid MA students.
// A rolling window makes the sync self-healing: any outage shorter than
// the window is recovered on the next successful run. Override per-run
// with ?days=N (capped) for a one-time deeper backfill.
const BACKFILL_DAYS = Number(process.env.MA_SYNC_BACKFILL_DAYS) || 7;
const MAX_BACKFILL_DAYS = 60; // safety cap for the ?days= override

// Sync allowlist (2026-08-05, per Samuel — easing load on Math
// Academy's servers at their request): only these VPA student ids
// are synced by the daily job. Every other MA-linked student is
// SKIPPED (their MA XP will not flow into daily_progress /
// attendance credit while this is in place).
//
// Override without a code change via the MA_SYNC_STUDENT_IDS env
// var: a comma-separated list of VPA student UUIDs, or "all" to
// restore syncing for everyone.
const DEFAULT_SYNC_STUDENT_IDS = [
  "c189d7ad-99bc-4ed3-a386-40ff720ced86", // Jackson L.
];

function allowedStudentIds() {
  const raw = (process.env.MA_SYNC_STUDENT_IDS || "").trim();
  if (!raw) return new Set(DEFAULT_SYNC_STUDENT_IDS);
  if (raw.toLowerCase() === "all") return null; // null → no filter
  return new Set(raw.split(",").map((s) => s.trim()).filter(Boolean));
}

function denverDateISO(daysAgo = 0) {
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Denver",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
  if (daysAgo === 0) return today;
  const [y, m, d] = today.split("-").map(Number);
  const ms = Date.UTC(y, m - 1, d, 6, 0, 0) - daysAgo * 86400000;
  const dt = new Date(ms);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

// ONE call per student: the whole window's activity, with the
// per-task list. Beta 9 takes the date range as query params (the
// old Start-Date/End-Date headers are no longer read).
async function maActivityByDay(maId, startDate, endDate) {
  const publicKey = process.env.MA_PUBLIC_API_KEY;
  if (!publicKey) throw new Error("MA_PUBLIC_API_KEY env var not configured");
  const res = await fetch(
    `${MA_BASE_URL}/students/${encodeURIComponent(maId)}/activity` +
      `?startDate=${startDate}&endDate=${endDate}`,
    {
      headers: {
        "Accept": "application/json",
        "Content-Type": "application/json",
        "Public-API-Key": publicKey,
      },
    },
  );
  if (!res.ok) return new Map(); // tolerate one student's failure
  const json = await res.json();
  const byDay = new Map();
  for (const t of json?.activity?.tasks || []) {
    // LIVE beta9 returns completedLocal/startedLocal as null (doc's
    // example notwithstanding) — bucket on the epoch `completed`/
    // `started` fields, Denver-local. Observed ms; tolerate seconds.
    let day = null;
    const local = t?.completedLocal || t?.startedLocal;
    if (local && /^\d{4}-\d{2}-\d{2}/.test(String(local))) {
      day = String(local).slice(0, 10);
    } else {
      const raw = Number(t?.completed ?? t?.started);
      if (Number.isFinite(raw) && raw > 0) {
        const ms = raw > 1e11 ? raw : raw * 1000;
        day = new Intl.DateTimeFormat("en-CA", {
          timeZone: "America/Denver",
          year: "numeric", month: "2-digit", day: "2-digit",
        }).format(new Date(ms));
      }
    }
    if (!day) continue;
    byDay.set(day, (byDay.get(day) || 0) + (Number(t?.xpAwarded) || 0));
  }
  return byDay;
}

/**
 * Upsert one day's MA XP into daily_progress.per_app.math_academy.xp
 * for one student. Same read-modify-write pattern as the in-app
 * dailyProgress writers; idempotent. The xp value comes from the
 * per-student windowed activity call (no MA call here).
 */
async function syncStudentDay(supabase, studentId, day, xp) {
  if (xp <= 0) return { studentId, day, xp: 0, skipped: true };

  const { data: existing } = await supabase
    .from("daily_progress")
    .select("total_active_seconds, per_app")
    .eq("student_id", studentId)
    .eq("day", day)
    .maybeSingle();

  const perApp = existing?.per_app || {};
  perApp[APP_SLUG] = {
    ...(perApp[APP_SLUG] || {}),
    xp,
  };

  let total_xp = 0;
  for (const v of Object.values(perApp)) {
    total_xp += Number(v?.xp) || 0;
  }
  total_xp = Math.round(total_xp * 100) / 100;

  const { error } = await supabase
    .from("daily_progress")
    .upsert(
      {
        student_id: studentId,
        day,
        total_xp,
        total_active_seconds: existing?.total_active_seconds || 0,
        per_app: perApp,
      },
      { onConflict: "student_id,day" },
    );
  if (error) return { studentId, day, xp, error: error.message };
  return { studentId, day, xp };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  // Defense-in-depth header check (Vercel Crons doesn't set a unique
  // header by default; this is a manual shared-secret check). If
  // CRON_SECRET isn't set in env, the check is a no-op.
  const expected = process.env.CRON_SECRET;
  if (expected) {
    const got = req.headers?.["x-cron-secret"] || req.query?.secret;
    if (got !== expected) {
      return res.status(401).json({ error: "bad cron secret" });
    }
  }

  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return res.status(500).json({ error: "supabase env not configured" });
  }
  if (!process.env.MA_PUBLIC_API_KEY) {
    return res.status(500).json({ error: "MA_PUBLIC_API_KEY not configured" });
  }

  try {
    const supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY,
    );

    // 1. Resolve the math_academy app id.
    const { data: app, error: appErr } = await supabase
      .from("learning_apps")
      .select("id")
      .eq("slug", APP_SLUG)
      .maybeSingle();
    if (appErr) throw appErr;
    if (!app?.id) {
      return res.status(200).json({
        ok: true,
        message: "math_academy app row missing from learning_apps; nothing to sync",
      });
    }

    // 2. List every MA-linked student.
    const { data: links, error: linksErr } = await supabase
      .from("student_app_accounts")
      .select("student_id, external_id")
      .eq("app_id", app.id)
      .eq("enabled", true)
      .not("external_id", "is", null);
    if (linksErr) throw linksErr;

    // Apply the sync allowlist — see DEFAULT_SYNC_STUDENT_IDS above.
    const allowed = allowedStudentIds();
    const allLinksUnfiltered = links || [];
    const allLinks = allowed
      ? allLinksUnfiltered.filter((l) => allowed.has(l.student_id))
      : allLinksUnfiltered;
    const skipped = allLinksUnfiltered.length - allLinks.length;

    if (allLinks.length === 0) {
      return res.status(200).json({ ok: true, synced: 0, students: 0 });
    }

    // 3. For each student, sync a rolling window of the last N days.
    //    Serialize across students (gentle on the partner API — no
    //    published rate limit); fan out the window's days in parallel
    //    per student. N defaults to BACKFILL_DAYS; a manual run can
    //    pass ?days=N for a one-time deeper backfill (e.g. since program
    //    start), capped at MAX_BACKFILL_DAYS.
    const requestedDays = Number(req.query?.days);
    const windowDays = Math.min(
      MAX_BACKFILL_DAYS,
      Number.isFinite(requestedDays) && requestedDays > 0
        ? requestedDays
        : BACKFILL_DAYS,
    );
    const days = Array.from({ length: windowDays }, (_, i) => denverDateISO(i));

    const windowStart = days[days.length - 1]; // oldest day in window
    const windowEnd = days[0]; // today

    const results = [];
    for (const link of allLinks) {
      try {
        // One MA call per student for the whole window, then write
        // each day's bucket to Supabase (no further MA calls).
        const byDay = await maActivityByDay(
          link.external_id, windowStart, windowEnd,
        );
        const dayResults = await Promise.all(
          days.map((day) =>
            syncStudentDay(
              supabase, link.student_id, day, byDay.get(day) || 0,
            ),
          ),
        );
        results.push(...dayResults);
      } catch (err) {
        results.push({
          studentId: link.student_id,
          maId: link.external_id,
          error: err?.message || String(err),
        });
      }
    }

    const synced = results.filter((r) => !r.skipped && !r.error).length;
    const failed = results.filter((r) => r.error).length;
    return res.status(200).json({
      ok: true,
      students: allLinks.length,
      studentsSkippedByAllowlist: skipped,
      results_count: results.length,
      synced,
      failed,
      sample: results.slice(0, 10),
    });
  } catch (err) {
    return res.status(500).json({
      error: "cron-math-academy-sync failed",
      details: err?.message || String(err),
    });
  }
}
