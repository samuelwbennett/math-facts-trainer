// ============================================================
// ASU PREP (Canvas LMS) — /api/asu-prep/snapshot
//
// Proxies Jackson's Canvas (ASU Prep Global, Genius-fronted) into
// the orchestration dashboard. Read-only, single-student: the
// access token IS the student identity (all calls are /users/self),
// so no Supabase account mapping is needed. The ?student= param is
// accepted and echoed for contract symmetry with the other proxies.
//
//   GET /api/asu-prep/snapshot?student=<vpa-student-uuid>
//   →  {
//        studentId, date,
//        coursesActive,          // enrolled + currently running
//        assignmentsDue,         // due within the next 7 days
//        missing,                // Canvas missing-submissions count
//        nextUp: { label, url }  // earliest upcoming assignment
//      }
//
// Required Vercel env vars:
//   CANVAS_BASE_URL    e.g. https://poweredbyasupd.instructure.com
//   CANVAS_API_TOKEN   student-generated access token
//
// Unconfigured → 503 {error:"ASU_PREP_UNAVAILABLE"} — the dashboard
// adapter treats any error as "stay in link-only mode", so shipping
// this route before the env vars exist is safe.
//
// 5-minute in-memory success cache + stale-on-error, same pattern
// as the Math Academy routes.
// ============================================================

const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map(); // key → { at, payload }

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

function denverDateISO() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Denver",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

// Canvas GET with token auth. Follows the repo convention of
// throwing on non-2xx with a truncated body for the logs.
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

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(204).end();

  const studentId = req.query.student || null;
  const cacheKey = "snapshot"; // single-student token → one cache slot

  const fresh = cacheGet(cacheKey);
  if (fresh) {
    return res.status(200).json({ ...fresh, studentId, _cached: true });
  }

  try {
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

    const nextUp = first
      ? {
          label: `${first.courseName ? first.courseName + " — " : ""}${first.title} ${dueLabel(first.dueAt)}`,
          url: first.url,
        }
      : null;

    const payload = {
      date: denverDateISO(),
      coursesActive: activeCourses.length,
      assignmentsDue: upcoming.length,
      missing: Array.isArray(missing) ? missing.length : 0,
      nextUp,
    };
    cacheSet(cacheKey, payload);
    return res.status(200).json({ ...payload, studentId });
  } catch (err) {
    const stale = cacheStale(cacheKey);
    if (stale) {
      return res.status(200).json({ ...stale, studentId, _stale: true });
    }
    // Generic error to the browser; details stay in Vercel logs —
    // same posture as the knowledge route.
    console.error("[asu-prep/snapshot]", err.message);
    return res.status(err.unconfigured ? 503 : 502).json({
      error: "ASU_PREP_UNAVAILABLE",
      retryable: !err.unconfigured,
    });
  }
}

// Exported for unit testing — not part of the HTTP surface.
export const __test__ = { upcomingAssignments, dueLabel, denverDateISO };
