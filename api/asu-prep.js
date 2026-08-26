// ============================================================
// ASU PREP (Canvas LMS) — /api/asu-prep
//
// ONE function serving both views (Vercel Hobby caps a deployment
// at 12 serverless functions, and this repo sits exactly at the
// cap — so snapshot + progress share a file, routed by ?view=).
//
//   GET /api/asu-prep?student=<uuid>              (snapshot, default)
//   →  { studentId, date, coursesActive, assignmentsDue, missing,
//        nextUp: { label, url } | null }
//
//   GET /api/asu-prep?view=progress&student=<uuid>
//   →  { studentId, asOf, courses: [{
//        id, name, htmlUrl,
//        completionPct,            // module requirements done, 0..100
//        requirementCount, requirementCompleted,
//        currentScore, currentGrade,
//        startAt, endAt,
//        expectedPct,              // linear pace from course dates
//        paceDeltaPct              // + ahead / - behind, null if unknown
//      }] }
//
// Single-student by design: the Canvas access token IS the student
// identity (all calls are /users/self), so no Supabase mapping.
// ?student= is echoed back for contract symmetry with the other
// proxies.
//
// Required Vercel env vars:
//   CANVAS_BASE_URL    e.g. https://poweredbyasupd.instructure.com
//   CANVAS_API_TOKEN   student-generated access token
//
// Unconfigured → 503 {error:"ASU_PREP_UNAVAILABLE"}; the dashboard
// adapter treats any error as "stay in link-only mode".
//
// Per-view in-memory success cache + stale-on-error, same pattern
// as the Math Academy routes (snapshot 5 min, progress 10 min).
// ============================================================

const cache = new Map(); // view → { at, ttl, payload }

function cacheGet(view) {
  const e = cache.get(view);
  return e && Date.now() - e.at < e.ttl ? e.payload : null;
}
function cacheSet(view, payload, ttl) {
  cache.set(view, { at: Date.now(), ttl, payload });
}
function cacheStale(view) {
  return cache.get(view)?.payload || null;
}

function denverDateISO() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Denver",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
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

// ---------------- snapshot view ----------------

// upcoming_events mixes calendar events and assignments; keep the
// assignment ones with a real due date inside the next `days` days.
function upcomingAssignments(events, days = 7) {
  const now = Date.now();
  const horizon = now + days * 86400000;
  return (events || [])
    .filter((e) => e && e.assignment && e.assignment.due_at)
    .map((e) => ({
      title: e.assignment.name || e.title || "Assignment",
      courseName: e.context_name || null,
      dueAt: Date.parse(e.assignment.due_at),
      url: e.html_url || e.assignment.html_url || null,
    }))
    .filter((a) => Number.isFinite(a.dueAt) && a.dueAt >= now - 86400000 && a.dueAt <= horizon)
    .sort((a, b) => a.dueAt - b.dueAt);
}

function dueLabel(dueAtMs) {
  const day = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Denver",
    weekday: "short",
  }).format(new Date(dueAtMs));
  return `due ${day}`;
}

async function snapshotView() {
  const [courses, missing, events] = await Promise.all([
    canvasGet("/api/v1/courses?enrollment_state=active&enrollment_type=student&per_page=50"),
    canvasGet("/api/v1/users/self/missing_submissions?per_page=100"),
    canvasGet("/api/v1/users/self/upcoming_events?per_page=50"),
  ]);

  const activeCourses = (courses || []).filter(
    (c) => c && !c.access_restricted_by_date
  );
  const upcoming = upcomingAssignments(events, 7);
  const first = upcoming[0] || null;

  return {
    date: denverDateISO(),
    coursesActive: activeCourses.length,
    assignmentsDue: upcoming.length,
    missing: Array.isArray(missing) ? missing.length : 0,
    nextUp: first
      ? {
          label: `${first.courseName ? first.courseName + " — " : ""}${first.title} ${dueLabel(first.dueAt)}`,
          url: first.url,
        }
      : null,
  };
}

// ---------------- progress view ----------------

// Linear expected completion between start and end, clamped 0..100.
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

async function progressView() {
  const baseUrl = process.env.CANVAS_BASE_URL || "";
  const courses = await canvasGet(
    "/api/v1/courses?enrollment_state=active&enrollment_type=student" +
      "&include[]=course_progress&include[]=total_scores&include[]=term" +
      "&per_page=50"
  );

  return {
    asOf: new Date().toISOString(),
    courses: (courses || [])
      .filter((c) => c && !c.access_restricted_by_date)
      .map((c) => shapeCourse(c, baseUrl)),
  };
}

// ---------------- handler ----------------

const VIEWS = {
  snapshot: { fn: snapshotView, ttl: 5 * 60 * 1000 },
  progress: { fn: progressView, ttl: 10 * 60 * 1000 },
};

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(204).end();

  const studentId = req.query.student || null;
  const view = VIEWS[req.query.view] ? req.query.view : "snapshot";

  const fresh = cacheGet(view);
  if (fresh) {
    return res.status(200).json({ ...fresh, studentId, _cached: true });
  }

  try {
    const payload = await VIEWS[view].fn();
    cacheSet(view, payload, VIEWS[view].ttl);
    return res.status(200).json({ ...payload, studentId });
  } catch (err) {
    const stale = cacheStale(view);
    if (stale) {
      return res.status(200).json({ ...stale, studentId, _stale: true });
    }
    // Generic error to the browser; details stay in Vercel logs.
    console.error(`[asu-prep/${view}]`, err.message);
    return res.status(err.unconfigured ? 503 : 502).json({
      error: "ASU_PREP_UNAVAILABLE",
      retryable: !err.unconfigured,
    });
  }
}

// Exported for unit testing — not part of the HTTP surface.
export const __test__ = {
  upcomingAssignments,
  dueLabel,
  expectedPctFor,
  shapeCourse,
  denverDateISO,
};
