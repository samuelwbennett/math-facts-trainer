// ============================================================
// ASU PREP (Canvas LMS) — /api/asu-prep/progress
//
// Per-course completion + pacing for the dashboard's ASU Courses
// section. Single-student like snapshot.js (the token is the
// identity); ?student= is echoed for contract symmetry.
//
//   GET /api/asu-prep/progress?student=<vpa-student-uuid>
//   →  {
//        studentId, asOf,
//        courses: [{
//          id, name, htmlUrl,
//          completionPct,        // 0..100 from module requirements,
//                                //   null when the course has none
//          requirementCount, requirementCompleted,
//          currentScore,         // current grade %, null if hidden
//          currentGrade,         // letter, null if hidden
//          startAt, endAt,       // ISO or null
//          expectedPct,          // where he SHOULD be today, from
//                                //   course dates; null without dates
//          paceDeltaPct          // completionPct - expectedPct
//                                //   (+ahead / -behind); null if
//                                //   either side is unknown
//        }]
//      }
//
// completionPct comes from Canvas course_progress (module
// requirements completed / total) — ASU Prep Digital courses are
// module-structured, so this is the real "34% through the course"
// number. expectedPct is linear elapsed-time between the course's
// start and end dates, the same way ASU's own pacing guides work.
//
// Required Vercel env vars: CANVAS_BASE_URL, CANVAS_API_TOKEN.
// Unconfigured → 503 ASU_PREP_UNAVAILABLE (dashboard shows nothing
// rather than fabricating progress).
//
// 10-minute cache + stale-on-error (progress moves slower than the
// snapshot numbers).
// ============================================================

const CACHE_TTL_MS = 10 * 60 * 1000;
const cache = new Map();

function cacheGet(key) {
  const e = cache.get(key);
  return e && Date.now() - e.at < CACHE_TTL_MS ? e.payload : null;
}
function cacheSet(key, payload) {
  if (cache.size > 50) cache.clear();
  cache.set(key, { at: Date.now(), payload });
}
function cacheStale(key) {
  return cache.get(key)?.payload || null;
}

async function canvasGet(path) {
  const base = process.env.CANVAS_BASE_URL;
  const token = process.env.CANVAS_API_TOKEN;
  if (!base || !token) {
    const e = new Error("CANVAS env vars not configured");
    e.unconfigured = true;
    throw e;
  }
  const res = await fetch(`${base.replace(/\/$/, "")}${path}`, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    },
  });
  if (!res.ok) {
    const body = await safeText(res);
    throw new Error(
      `Canvas ${path} → HTTP ${res.status} ${res.statusText}${body ? ` — ${body}` : ""}`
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

function round1(n) {
  return Math.round(n * 10) / 10;
}

// Linear expected completion between start and end, clamped 0..100.
// Returns null when either date is missing or the window is invalid.
function expectedPctFor(startAt, endAt, nowMs = Date.now()) {
  const start = startAt ? Date.parse(startAt) : NaN;
  const end = endAt ? Date.parse(endAt) : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return null;
  }
  const pct = ((nowMs - start) / (end - start)) * 100;
  return round1(Math.max(0, Math.min(100, pct)));
}

function shapeCourse(c, baseUrl) {
  const prog = c.course_progress || null;
  const reqCount = Number(prog?.requirement_count) || 0;
  const reqDone = Number(prog?.requirement_completed_count) || 0;
  const completionPct =
    reqCount > 0 ? round1((reqDone / reqCount) * 100) : null;

  // Student enrollment carries the grade fields when the course
  // allows students to see them.
  const enr = Array.isArray(c.enrollments)
    ? c.enrollments.find((e) => e.type === "student") || c.enrollments[0]
    : null;

  const startAt = c.start_at || c.term?.start_at || null;
  const endAt = c.end_at || c.term?.end_at || null;
  const expectedPct = expectedPctFor(startAt, endAt);

  return {
    id: c.id,
    name: c.name || c.course_code || `Course ${c.id}`,
    htmlUrl: `${baseUrl.replace(/\/$/, "")}/courses/${c.id}`,
    completionPct,
    requirementCount: reqCount,
    requirementCompleted: reqDone,
    currentScore: enr?.computed_current_score ?? null,
    currentGrade: enr?.computed_current_grade ?? null,
    startAt,
    endAt,
    expectedPct,
    paceDeltaPct:
      completionPct !== null && expectedPct !== null
        ? round1(completionPct - expectedPct)
        : null,
  };
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(204).end();

  const studentId = req.query.student || null;
  const cacheKey = "progress";

  const fresh = cacheGet(cacheKey);
  if (fresh) {
    return res.status(200).json({ ...fresh, studentId, _cached: true });
  }

  try {
    const baseUrl = process.env.CANVAS_BASE_URL || "";
    const courses = await canvasGet(
      "/api/v1/courses?enrollment_state=active&enrollment_type=student" +
        "&include[]=course_progress&include[]=total_scores&include[]=term" +
        "&per_page=50"
    );

    const shaped = (courses || [])
      .filter((c) => c && !c.access_restricted_by_date)
      .map((c) => shapeCourse(c, baseUrl));

    const payload = {
      asOf: new Date().toISOString(),
      courses: shaped,
    };
    cacheSet(cacheKey, payload);
    return res.status(200).json({ ...payload, studentId });
  } catch (err) {
    const stale = cacheStale(cacheKey);
    if (stale) {
      return res.status(200).json({ ...stale, studentId, _stale: true });
    }
    console.error("[asu-prep/progress]", err.message);
    return res.status(err.unconfigured ? 503 : 502).json({
      error: "ASU_PREP_UNAVAILABLE",
      retryable: !err.unconfigured,
    });
  }
}

// Exported for unit testing — not part of the HTTP surface.
export const __test__ = { expectedPctFor, shapeCourse };
