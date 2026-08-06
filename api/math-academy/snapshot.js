// ============================================================
// MATH ACADEMY — /api/math-academy/snapshot
//
// Proxies Math Academy's Beta 9 partner API into the orchestration
// dashboard contract. Read-only — uses just the Public-API-Key
// header. (HMAC is required only for writes; we don't need those.)
//
//   GET /api/math-academy/snapshot?student=<vpa-student-uuid>
//   →  {
//        studentId, date,
//        todayXp, weekXp, dailyGoalXp,
//        nextDrill: { label, path }
//      }
//
// Beta 9 migration (2026-08-05, at Math Academy's request — their
// beta5/beta6 endpoints are being retired and their servers were
// under load):
//   - Base URL beta5 → beta9. Student/schedule/league/currentCourse
//     field shapes are identical in the documented beta9 responses.
//   - Activity date range moves from Start-Date/End-Date HEADERS to
//     ?startDate=&endDate= QUERY PARAMS (documented beta9 change).
//   - Two MA calls instead of three: today's XP is derived from the
//     7-day window's per-task list (tasks[].completedLocal) instead
//     of a separate today-only call.
//   - 5-minute in-memory success cache per student + stale-on-error,
//     so repeat dashboard loads don't hit MA at all.
//
// The "studentId" query param is the VPA student UUID. The Math
// Academy student id is looked up server-side from
// student_app_accounts.external_id.
//
// When no math_academy row is linked for a student, we return a
// calm zero-state with `_notLinked: true` so the dashboard can
// render a "Connect Math Academy" card instead of erroring.
//
// CORS: Access-Control-Allow-Origin: *, OPTIONS short-circuit.
//
// Required Vercel env vars:
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY
//   MA_PUBLIC_API_KEY                (partner public key)
// ============================================================

import { createClient } from "@supabase/supabase-js";

const MA_BASE_URL = "https://mathacademy.com/api/beta9";

// ---- pacing: per-instance success cache (same pattern as
// knowledge.js). Serverless instances are recycled, so this is a
// best-effort cache — exactly what we want for pacing, not a
// source of truth.
const CACHE_TTL_MS = 5 * 60 * 1000;
const snapshotCache = new Map(); // vpa studentId → { at, payload }

function cacheGet(key) {
  const e = snapshotCache.get(key);
  return e && Date.now() - e.at < CACHE_TTL_MS ? e.payload : null;
}
function cacheSet(key, payload) {
  if (snapshotCache.size > 500) snapshotCache.clear();
  snapshotCache.set(key, { at: Date.now(), payload });
}
function cacheStale(key) {
  return snapshotCache.get(key)?.payload || null;
}

// Math Academy stores per-weekday daily goals on the student
// schedule. We pick today's goal using Denver-local day-of-week,
// matching the dashboard's "today" semantics.
const SCHEDULE_KEYS = [
  "sunGoal", "monGoal", "tueGoal", "wedGoal",
  "thuGoal", "friGoal", "satGoal",
];

// Students' own task page is /learn (fixed 2026-07-29; the numeric
// /students/<id>/activity route is supervisor-only).
function dailyTaskPath(_numericId) {
  return "/learn";
}

// Build the nextDrill object that the dashboard uses for the launch
// button label. Three cases, in priority order:
//   1. Rest day (dailyGoalXp === 0) → friendly "Rest day" copy.
//   2. Goal hit (todayXp >= goal && goal > 0) → bonus-practice copy.
//   3. Has a current course → "<Course> — N% complete".
//   4. Fallback → generic "Continue Math Academy".
// All variants deep-link to /learn — the student's own task page.
function buildNextDrill({ course, dailyGoalXp, todayXp, maNumericId }) {
  const path = dailyTaskPath(maNumericId);
  if (dailyGoalXp === 0) {
    return { label: "Rest day — bonus practice?", path };
  }
  if (todayXp >= dailyGoalXp && dailyGoalXp > 0) {
    return {
      label: course ? `${course.name} — goal complete` : "Daily goal complete",
      path,
    };
  }
  if (course) {
    return {
      label: `${course.name} — ${Math.round((course.progress ?? 0) * 100)}% complete`,
      path,
    };
  }
  return { label: "Continue Math Academy", path };
}

// Denver-local "today" as YYYY-MM-DD.
function denverDateISO() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Denver",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

// Denver-local date N days ago, formatted YYYY-MM-DD.
function denverDateNDaysAgo(days) {
  const today = denverDateISO();
  const [y, m, d] = today.split("-").map(Number);
  const utcMidnightDenver = Date.UTC(y, m - 1, d, 6, 0, 0);
  const past = new Date(utcMidnightDenver - days * 86400000);
  const yy = past.getUTCFullYear();
  const mm = String(past.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(past.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

// Day-of-week 0..6 (Sun..Sat) in America/Denver.
function denverDayOfWeek() {
  const w = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Denver",
    weekday: "short",
  }).format(new Date());
  const map = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return map[w] ?? 0;
}

// Math Academy's schedule sub-object → today's XP goal (number).
function pickTodayGoal(schedule) {
  if (!schedule) return 0;
  const key = SCHEDULE_KEYS[denverDayOfWeek()];
  return Number(schedule[key]) || 0;
}

// Beta 9 activity tasks → { "YYYY-MM-DD": xpAwarded } buckets, keyed
// on the task's Denver-local completion date (falls back to start).
// NOTE: the LIVE beta9 API returns completedLocal/startedLocal as
// null (unlike the doc's example) — the epoch `completed`/`started`
// fields are authoritative. Observed in ms; tolerate seconds too.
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

function xpByDay(tasks) {
  const byDay = new Map();
  for (const t of tasks || []) {
    const day = taskDay(t);
    if (!day) continue;
    byDay.set(day, (byDay.get(day) || 0) + (Number(t?.xpAwarded) || 0));
  }
  return byDay;
}

// Wrap fetch with the MA partner-API headers. Throws on non-2xx
// with the response body included so failures surface usefully.
async function maGet(path) {
  const publicKey = process.env.MA_PUBLIC_API_KEY;
  if (!publicKey) {
    throw new Error("MA_PUBLIC_API_KEY env var not configured");
  }
  const res = await fetch(`${MA_BASE_URL}${path}`, {
    headers: {
      "Accept": "application/json",
      "Content-Type": "application/json",
      "Public-API-Key": publicKey,
    },
  });
  if (!res.ok) {
    const body = await safeText(res);
    throw new Error(
      `MA ${path} → HTTP ${res.status} ${res.statusText}${body ? ` — ${body}` : ""}`
    );
  }
  return res.json();
}

async function safeText(res) {
  try {
    const t = await res.text();
    return t.length > 200 ? t.slice(0, 200) + "…" : t;
  } catch {
    return "";
  }
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(204).end();

  const studentId = req.query.student;
  if (!studentId) {
    return res.status(400).json({ error: "missing ?student=<id>" });
  }

  // Serve from cache when fresh — zero MA (and Supabase) calls on
  // repeat loads within the TTL.
  const cachedEarly = cacheGet(studentId);
  if (cachedEarly && cachedEarly.date === denverDateISO()) {
    return res.status(200).json({ ...cachedEarly, _cached: true });
  }

  try {
    const supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY
    );

    // 1. Look up the Math Academy student id linked to this VPA student.
    const { data: link, error: linkErr } = await supabase
      .from("student_app_accounts")
      .select("external_id, learning_apps!inner(slug)")
      .eq("student_id", studentId)
      .eq("learning_apps.slug", "math_academy")
      .eq("enabled", true)
      .maybeSingle();

    if (linkErr) throw linkErr;

    if (!link?.external_id) {
      // No link yet — render-friendly empty state.
      return res.status(200).json({
        studentId,
        date: denverDateISO(),
        todayXp: 0,
        weekXp: 0,
        dailyGoalXp: 0,
        nextDrill: {
          label: "Connect Math Academy account",
          path: "/",
        },
        league: null,
        _notLinked: true,
      });
    }

    const maId = link.external_id;
    const today = denverDateISO();
    const weekStart = denverDateNDaysAgo(6); // 7-day inclusive window

    // 2. Two parallel reads against the partner API (was three on
    //    beta5 — today's XP now comes from the week window's tasks).
    const [studentResp, weekResp] = await Promise.all([
      maGet(`/students/${encodeURIComponent(maId)}`),
      maGet(
        `/students/${encodeURIComponent(maId)}/activity` +
          `?startDate=${weekStart}&endDate=${today}`
      ),
    ]);

    const studentObj = studentResp?.student || {};
    const weekXp = Number(weekResp?.activity?.totals?.xpAwarded) || 0;
    const todayXp = xpByDay(weekResp?.activity?.tasks).get(today) || 0;
    const dailyGoalXp = pickTodayGoal(studentObj.schedule);

    const course = studentObj.currentCourse || null;
    const maNumericId = studentObj.id ?? null;
    const nextDrill = buildNextDrill({ course, dailyGoalXp, todayXp, maNumericId });

    // League is null on the MA student object when the student isn't
    // currently enrolled in one — pass through verbatim, including null.
    const league = studentObj.league || null;

    const payload = {
      studentId,
      date: today,
      todayXp,
      weekXp,
      dailyGoalXp,
      nextDrill,
      league,
    };
    cacheSet(studentId, payload);
    return res.status(200).json(payload);
  } catch (err) {
    // Stale-on-error: a recently-good snapshot beats an error card,
    // and avoids retry storms against MA while it's struggling.
    const stale = cacheStale(studentId);
    if (stale) {
      return res.status(200).json({ ...stale, _stale: true });
    }
    return res.status(500).json({
      error: "snapshot fetch failed",
      details: err.message,
    });
  }
}

// Exported for unit testing — not part of the HTTP surface.
export const __test__ = {
  denverDateISO,
  denverDateNDaysAgo,
  denverDayOfWeek,
  pickTodayGoal,
  buildNextDrill,
  dailyTaskPath,
  xpByDay,
  SCHEDULE_KEYS,
  MA_BASE_URL,
};
