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

// Canvas GET that follows pagination (Link: rel="next") up to
// `maxPages`. Course assignment/submission lists can exceed one page.
async function canvasGetPaged(path, maxPages = 3) {
  const base = process.env.CANVAS_BASE_URL;
  const token = process.env.CANVAS_API_TOKEN;
  if (!base || !token) {
    const e = new Error("CANVAS env vars not configured");
    e.unconfigured = true;
    throw e;
  }
  let url = `${base.replace(/\/$/, "")}${path}`;
  const out = [];
  for (let i = 0; i < maxPages && url; i++) {
    const res = await fetch(url, {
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
    const page = await res.json();
    if (Array.isArray(page)) out.push(...page);
    const link = res.headers.get("link") || "";
    const next = link
      .split(",")
      .find((part) => part.includes('rel="next"'));
    url = next ? next.split(";")[0].trim().replace(/^<|>$/g, "") : null;
  }
  return out;
}

// A submission counts as "done" when the student actually turned
// something in, it was graded, or it was excused. `unsubmitted`
// placeholder rows (Canvas returns one per assignment) don't count.
function isDoneSubmission(s) {
  if (!s) return false;
  if (s.excused === true) return true;
  if (s.submitted_at) return true;
  return s.workflow_state === "graded" && s.score !== null && s.score !== undefined;
}

// Real per-course completion: assignments turned in / total published
// assignments. Canvas's module-requirement progress (course_progress)
// is NOT this — ASU courses define only a handful of requirement
// checkpoints, so it reads absurdly high (a course with 2 trivial
// requirements met shows "100%"). Confirmed against Jackson's real
// courses 2026-08-26; requirement numbers are still passed through
// for reference.
async function assignmentCompletion(courseId, includeAll = false) {
  const [assignments, submissions] = await Promise.all([
    canvasGetPaged(`/api/v1/courses/${courseId}/assignments?per_page=100`),
    canvasGetPaged(
      `/api/v1/courses/${courseId}/students/submissions?student_ids[]=self&per_page=100`
    ),
  ]);

  const published = (assignments || []).filter((a) => a && a.published !== false);
  const publishedIds = new Set(published.map((a) => a.id));
  const done = (submissions || []).filter(
    (s) => isDoneSubmission(s) && publishedIds.has(s.assignment_id)
  );

  // What he's actually working on next: the unsubmitted published
  // assignments in course order. Parents get names, not just counts —
  // "ask about the Argument Essay" beats "he's 8% done".
  const doneIds = new Set(done.map((s) => s.assignment_id));
  const nextAssignments = published
    .filter((a) => !doneIds.has(a.id))
    .sort((a, b) => (a.position ?? 1e9) - (b.position ?? 1e9))
    .slice(0, 3)
    .map((a) => ({
      id: a.id,
      name: a.name || `Assignment ${a.id}`,
      dueAt: a.due_at || null,
      url: a.html_url || null,
    }));

  // Full roster, only when asked for (?full=1). The default payload
  // stays small because the dashboard renders three "next up" chips;
  // the complete list is for answering "what is actually left this
  // semester", which three names cannot.
  const roster = includeAll
    ? published
        .slice()
        .sort((a, b) => (a.position ?? 1e9) - (b.position ?? 1e9))
        .map((a) => ({
          id: a.id,
          name: a.name || `Assignment ${a.id}`,
          position: a.position ?? null,
          done: doneIds.has(a.id),
          dueAt: a.due_at || null,
          pointsPossible: a.points_possible ?? null,
          url: a.html_url || null,
        }))
    : undefined;

  return {
    assignmentsTotal: published.length,
    assignmentsSubmitted: done.length,
    nextAssignments,
    ...(roster ? { assignments: roster } : {}),
  };
}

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

function shapeCourse(c, baseUrl, completion) {
  const prog = c.course_progress || null;
  const total = completion?.assignmentsTotal ?? 0;
  const doneCount = completion?.assignmentsSubmitted ?? 0;
  const completionPct = total > 0 ? round1((doneCount / total) * 100) : null;

  const enr = Array.isArray(c.enrollments)
    ? c.enrollments.find((e) => e.type === "student") || c.enrollments[0]
    : null;

  // Pace window: use the course's own dates only when BOTH exist.
  // ASU's Canvas courses carry no end_at (observed 2026-08-26 — all
  // pace fields came back null), so fall back to the family's
  // semester window from the shared schedule sheet (Aug 18 – Dec 18),
  // overridable without a code change via ASU_PACE_START / _END.
  let startAt = c.start_at || c.term?.start_at || null;
  let endAt = c.end_at || c.term?.end_at || null;
  let paceSource = "course";
  if (!startAt || !endAt) {
    startAt = process.env.ASU_PACE_START || "2026-08-18";
    endAt = process.env.ASU_PACE_END || "2026-12-18";
    paceSource = "fallback";
  }
  const expectedPct = expectedPctFor(startAt, endAt);
  const paceDeltaPct =
    completionPct !== null && expectedPct !== null
      ? round1(completionPct - expectedPct)
      : null;

  // Translate the pace gap into days using the course's own length —
  // "-4.2% of a 160-day course" means little; "7 days behind" doesn't.
  let paceDeltaDays = null;
  if (paceDeltaPct !== null) {
    const spanMs = Date.parse(endAt) - Date.parse(startAt);
    if (Number.isFinite(spanMs) && spanMs > 0) {
      paceDeltaDays = Math.round((paceDeltaPct / 100) * (spanMs / 86400000));
    }
  }

  return {
    id: c.id,
    name: c.name || c.course_code || `Course ${c.id}`,
    htmlUrl: `${baseUrl.replace(/\/$/, "")}/courses/${c.id}`,
    completionPct,
    assignmentsTotal: total,
    assignmentsSubmitted: doneCount,
    nextAssignments: completion?.nextAssignments || [],
    ...(completion?.assignments ? { assignments: completion.assignments } : {}),
    // Module-requirement numbers kept for reference only — see
    // assignmentCompletion() for why they are not the headline.
    requirementCount: Number(prog?.requirement_count) || 0,
    requirementCompleted: Number(prog?.requirement_completed_count) || 0,
    currentScore: enr?.computed_current_score ?? null,
    currentGrade: enr?.computed_current_grade ?? null,
    startAt,
    endAt,
    paceSource,
    expectedPct,
    paceDeltaPct,
    paceDeltaDays,
  };
}

async function progressView(opts = {}) {
  const baseUrl = process.env.CANVAS_BASE_URL || "";
  const courses = await canvasGet(
    "/api/v1/courses?enrollment_state=active&enrollment_type=student" +
      "&include[]=course_progress&include[]=total_scores&include[]=term" +
      "&per_page=50"
  );

  const active = (courses || []).filter(
    (c) => c && !c.access_restricted_by_date
  );

  // Per-course assignment/submission counts, fetched concurrently.
  // A failure in one course shouldn't blank the whole panel.
  const completions = await Promise.all(
    active.map((c) =>
      assignmentCompletion(c.id, opts.full === true).catch((err) => {
        console.error(`[asu-prep/progress] course ${c.id}:`, err.message);
        return null;
      })
    )
  );

  return {
    asOf: new Date().toISOString(),
    courses: active.map((c, i) => shapeCourse(c, baseUrl, completions[i])),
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
  // ?full=1 adds the complete per-course assignment roster. Cached
  // under its own key — the two shapes must never serve each other.
  const full = view === "progress" && /^(1|true|yes)$/i.test(String(req.query.full || ""));
  const cacheKey = full ? `${view}:full` : view;

  const fresh = cacheGet(cacheKey);
  if (fresh) {
    return res.status(200).json({ ...fresh, studentId, _cached: true });
  }

  try {
    const payload = await VIEWS[view].fn({ full });
    cacheSet(cacheKey, payload, VIEWS[view].ttl);
    return res.status(200).json({ ...payload, studentId });
  } catch (err) {
    const stale = cacheStale(cacheKey);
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
