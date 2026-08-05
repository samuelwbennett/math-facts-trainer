// ============================================================
// MATH ACADEMY — /api/math-academy/knowledge
//
// Per-topic knowledge profile for the orchestration dashboard's
// Knowledge Graph section, from the Beta 9 partner API's
// getStudentKnowledge endpoint.
//
//   GET /api/math-academy/knowledge?student=<vpa-student-uuid>
//   →  {
//        studentId,
//        asOf:    string|null,
//        course:  { id, name, percentComplete } | null,
//        topics:  [{
//          id, name,
//          unitId, unitName,            // may be null
//          moduleId, moduleName,        // may be null
//          mastery,                     // 0..100 integer | null (from completion)
//          masteryRaw,                  // provider value, untouched
//          stability,                   // 0..100 | null — long-term retention
//          state,                       // mastered|learning|review|not_started|unknown
//          providerState,               // provider's raw state string | null
//          lastPracticedAt,             // ISO string | null
//          metadata                     // unrecognized provider fields
//        }],
//        summary: { mastered, learning, review, notStarted, unknown, total }
//      }
//
// Beta 9 contract (per MA's API doc, shared 2026-07-23):
//
//   GET {beta9}/students/:studentIdentifier/courses/:courseId/knowledge
//   Auth: Public-API-Key header only (GETs need no HMAC signature).
//   Response: course → units → modules → topics, each carrying a
//   completion metric on a 0..1 scale plus a "stability" property
//   ("how stable the knowledge is in terms of long-term retention"),
//   aggregating upward through the hierarchy.
//
// The courseId comes from the student's currentCourse (Beta 5
// /students/{id}, same as mastery.js). No current course → empty
// topics with _noCourse, mirroring mastery.js.
//
// MA_KNOWLEDGE_ROUTE env still overrides the documented path
// ({id} and {courseId} placeholders) as an escape hatch.
//
// Browser responses on failure are generic (no route topology);
// full attempt diagnostics go to Vercel logs via console.error.
//
// When the student isn't linked: topics [] and _notLinked: true.
// CORS *: same as snapshot.
// ============================================================

import { createClient } from "@supabase/supabase-js";

// Beta 9 for the student/currentCourse lookup too (2026-08-05, at
// Math Academy's request — beta5/beta6 being retired). Field shapes
// are identical.
const MA_BASE_URL_STUDENT = "https://mathacademy.com/api/beta9";
const MA_BASE_URL_BETA9 =
  process.env.MA_KNOWLEDGE_API_BASE || "https://mathacademy.com/api/beta9";

async function maRequest(base, path, { method = "GET", body, headers = {}, keyOverride } = {}) {
  const publicKey = keyOverride ?? process.env.MA_PUBLIC_API_KEY;
  if (!publicKey) throw new Error("MA_PUBLIC_API_KEY env var not configured");
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      "Accept": "application/json",
      "Content-Type": "application/json",
      "Public-API-Key": publicKey,
      ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const err = new Error(
      `MA ${method} ${path} → HTTP ${res.status}${text ? ` — ${text.slice(0, 200)}` : ""}`
    );
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// Never log or return the key itself — shape only. Beta 9 docs
// specify base-36, 34 chars (a-z0-9); a mismatch suggests we need a
// newly issued Beta 9 key rather than a scope flip.
function keyDiagnostics() {
  const key = process.env.MA_PUBLIC_API_KEY || "";
  // Trailing whitespace/quotes are classic env-var paste bugs.
  const trimmed = key.trim().replace(/^["']|["']$/g, "").trim();
  return {
    configured: Boolean(key),
    length: key.length,
    validBeta9Format: /^[a-z0-9]{34}$/.test(key),
    hasWhitespaceOrQuotes: key !== trimmed,
    // Distinguishes "paste bug around a valid 34-char key" from
    // "key is genuinely a different format than beta9 documents".
    trimmedLength: trimmed.length,
    trimmedValidBeta9Format: /^[a-z0-9]{34}$/.test(trimmed),
    trimmedCharClasses: {
      lowercase: /[a-z]/.test(trimmed),
      digits: /[0-9]/.test(trimmed),
      uppercase: /[A-Z]/.test(trimmed),
      other: /[^a-zA-Z0-9]/.test(trimmed),
    },
  };
}

// Debug-only comparison: same endpoint with the real key vs an
// intentionally invalid one. Different responses ⇒ Beta 9 recognizes
// the real key but denies its scope; identical ⇒ inconclusive
// (auth failures may be normalized). Records status/body/ms only.
async function compareKeys(path) {
  async function probe(keyOverride) {
    const started = Date.now();
    try {
      await maRequest(MA_BASE_URL_BETA9, path, { keyOverride });
      return { status: 200, ms: Date.now() - started };
    } catch (err) {
      return {
        status: err.status || "ERR",
        body: String(err.message).slice(-160),
        ms: Date.now() - started,
      };
    }
  }
  return {
    realKey: await probe(undefined),
    invalidKey: await probe("x".repeat(34)),
  };
}

// Per MA support (Jason, 2026-07-27): Beta 9 returns 401 for a
// student whose LICENSE IS CANCELED — it is a per-student condition,
// not a key/account problem. So the negative cache is keyed per
// student, and a 401 becomes an honest 200 `_licenseInactive`
// response rather than an error. Debug requests bypass the cache.
const AUTH_FAILURE_TTL_MS = 10 * 60 * 1000;
const licenseFailures = new Map(); // vpa studentId → timestamp

// Success cache: the full knowledge build costs TWO upstream MA
// calls and MA latency spikes past 20s at times, while the dashboard
// polls every 5 minutes. Serve a 10-minute-fresh copy instantly, and
// fall back to the last good copy when MA errors or crawls
// (stale-on-error beats an empty section). Per-lambda memory, so
// it's an optimization, not a guarantee.
const KNOWLEDGE_CACHE_TTL_MS = 10 * 60 * 1000;
const knowledgeCache = new Map(); // vpa studentId → { at, payload }

function licenseInactivePayload(studentId, course = null) {
  return {
    studentId,
    asOf: null,
    course,
    topics: [],
    summary: emptySummary(),
    _licenseInactive: true,
  };
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(204).end();

  // Diagnostic lookup mode (kept inside this function because the
  // Vercel plan caps us at 12 serverless functions):
  //   ?lookup=<partial display name> → students matching + their MA
  //   link rows. Read-only, first 5 matches.
  if (req.query.lookup) {
    return lookupHandler(req, res);
  }

  const studentId = req.query.student;
  if (!studentId) {
    return res.status(400).json({ error: "missing ?student=<id>" });
  }
  const debug = req.query.debug === "1";

  // Negative cache (per student): a canceled license is deterministic
  // for ~the TTL — answer immediately instead of re-hitting MA on
  // every dashboard poll.
  const lastFail = licenseFailures.get(studentId);
  if (!debug && lastFail && Date.now() - lastFail < AUTH_FAILURE_TTL_MS) {
    return res.status(200).json(licenseInactivePayload(studentId));
  }

  // Success cache: fresh copy → answer instantly, skip MA entirely.
  const cached = knowledgeCache.get(studentId);
  if (!debug && cached && Date.now() - cached.at < KNOWLEDGE_CACHE_TTL_MS) {
    return res.status(200).json(cached.payload);
  }

  try {
    // Debug-only escape hatch: test a Math Academy id directly,
    // bypassing the Supabase mapping (integration verification when
    // the VPA-side link row is uncertain).
    let link;
    if (debug && req.query.maId) {
      link = { external_id: String(req.query.maId) };
    } else {
      const supabase = createClient(
        process.env.SUPABASE_URL,
        process.env.SUPABASE_SERVICE_ROLE_KEY
      );
      const { data, error } = await supabase
        .from("student_app_accounts")
        .select("external_id, learning_apps!inner(slug)")
        .eq("student_id", studentId)
        .eq("learning_apps.slug", "math_academy")
        .eq("enabled", true)
        .maybeSingle();
      if (error) throw error;
      link = data;
    }

    if (!link?.external_id) {
      return res.status(200).json({
        studentId,
        asOf: null,
        course: null,
        topics: [],
        summary: emptySummary(),
        _notLinked: true,
      });
    }

    const maId = String(link.external_id);

    // Step 1: current course (Beta 5 student endpoint, known-good) —
    // the documented knowledge route requires a courseId.
    const studentResp = await maRequest(
      MA_BASE_URL_STUDENT,
      `/students/${encodeURIComponent(maId)}`
    );
    const courseRaw = studentResp?.student?.currentCourse || null;
    if (!courseRaw?.id) {
      return res.status(200).json({
        studentId,
        asOf: null,
        course: null,
        topics: [],
        summary: emptySummary(),
        _noCourse: true,
      });
    }
    const course = {
      id: String(courseRaw.id),
      name: courseRaw.name || "Current Course",
      percentComplete: Math.round((Number(courseRaw.progress) || 0) * 100),
      // XP left to finish the current course — MA provides this on
      // the Beta 5 student record (same field mastery.js passes).
      xpRemaining: Number.isFinite(Number(courseRaw.xpRemaining))
        ? Math.round(Number(courseRaw.xpRemaining))
        : null,
    };

    // Step 2: the knowledge profile itself.
    let knowledgeResp;
    try {
      knowledgeResp = await fetchKnowledge(maId, course.id);
      licenseFailures.delete(studentId); // success clears the cache
    } catch (err) {
      if (err.status === 401) {
        // Canceled/inactive license for THIS student (per MA
        // support). Honest empty payload, not an error.
        licenseFailures.set(studentId, Date.now());
        console.error(
          JSON.stringify({
            event: "ma_knowledge_license_inactive",
            studentId,
            at: new Date().toISOString(),
          })
        );
        return res.status(200).json({
          ...licenseInactivePayload(studentId, course),
          ...(debug ? { details: err.message } : {}),
        });
      }
      if (debug) {
        err.debugExtras = {
          keyDiagnostics: keyDiagnostics(),
          keyComparison: await compareKeys(
            (process.env.MA_KNOWLEDGE_ROUTE || DEFAULT_ROUTE)
              .replace("{id}", encodeURIComponent(maId))
              .replace("{courseId}", encodeURIComponent(course.id))
          ),
        };
      }
      throw err;
    }

    const raw =
      knowledgeResp?.knowledge ??
      knowledgeResp?.student?.knowledge ??
      knowledgeResp;
    const topics = flattenHierarchy(raw).map(normalizeTopic);

    // The knowledge payload lists ALL courses (current + foundational);
    // enrich the current-course aggregates from its matching entry.
    const currentEntry = Array.isArray(raw?.courses)
      ? raw.courses.find((c) => String(c?.id) === course.id)
      : null;

    const payload = {
      studentId,
      asOf: raw?.asOf || raw?.timestamp || new Date().toISOString(),
      course: {
        ...course,
        percentComplete:
          toPct(currentEntry?.completion) ?? course.percentComplete,
        stability: toPct(currentEntry?.stability),
      },
      topics,
      summary: summarize(topics),
    };
    knowledgeCache.set(studentId, { at: Date.now(), payload });

    return res.status(200).json({
      ...payload,
      // Shape probe for integration: lets us map MA's real field
      // names without guessing. Truncated; debug-only.
      ...(debug
        ? {
            _debugRaw: {
              topLevelKeys: Object.keys(knowledgeResp || {}),
              rawSample: JSON.stringify(knowledgeResp).slice(0, 4000),
            },
          }
        : {}),
    });
  } catch (err) {
    // Full diagnostics server-side; ?debug=1 echoes them for
    // integration troubleshooting (route names + upstream status
    // only — no credentials ever appear in err.message).
    console.error("[math-academy/knowledge]", err.message);

    // Stale-on-error: a last good copy (even past TTL) beats an
    // empty section when MA is slow or briefly down.
    const stale = knowledgeCache.get(studentId);
    if (!debug && stale) {
      return res.status(200).json({ ...stale.payload, _stale: true });
    }

    return res.status(err.code === "UNCONFIGURED" ? 503 : 502).json({
      error: "KNOWLEDGE_PROFILE_UNAVAILABLE",
      retryable: err.code !== "UNCONFIGURED",
      ...(req.query.debug === "1"
        ? { details: err.message, ...(err.debugExtras || {}) }
        : {}),
    });
  }
}

// ---- Diagnostic lookup (?lookup=<name>) ----
async function lookupHandler(req, res) {
  const name = String(req.query.lookup || "").trim();
  if (name.length < 3) {
    return res.status(400).json({ error: "?lookup= needs at least 3 chars" });
  }
  try {
    const supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY
    );
    const { data: students, error } = await supabase
      .from("students")
      .select("id, display_name, auth_user_id")
      .ilike("display_name", `%${name}%`)
      .limit(5);
    if (error) throw error;

    const matches = [];
    for (const st of students || []) {
      const { data: link } = await supabase
        .from("student_app_accounts")
        .select("external_id, enabled, learning_apps!inner(slug)")
        .eq("student_id", st.id)
        .eq("learning_apps.slug", "math_academy")
        .maybeSingle();
      matches.push({
        studentId: st.id,
        displayName: st.display_name,
        hasAuthUser: !!st.auth_user_id,
        maLink: link
          ? { externalId: link.external_id, enabled: link.enabled }
          : null,
      });
    }
    return res.status(200).json({ matches });
  } catch (err) {
    console.error("[math-academy/knowledge lookup]", err.message);
    return res.status(500).json({ error: "lookup failed" });
  }
}

// ---- Documented route (env-overridable) ----

const DEFAULT_ROUTE = "/students/{id}/courses/{courseId}/knowledge";

async function fetchKnowledge(maId, courseId) {
  const template = process.env.MA_KNOWLEDGE_ROUTE || DEFAULT_ROUTE;
  const path = template
    .replace("{id}", encodeURIComponent(maId))
    .replace("{courseId}", encodeURIComponent(courseId));
  const method = (process.env.MA_KNOWLEDGE_METHOD || "GET").toUpperCase();
  return maRequest(MA_BASE_URL_BETA9, path, {
    method,
    ...(method === "POST" ? { body: { studentId: maId, courseId } } : {}),
  });
}

// ---- Hierarchy flattening ----
// Documented shape: course → units → modules → topics, completion
// 0..1 at every level plus "stability". Flattened defensively so a
// missing level (topics directly on units, or a flat topics array)
// still works. Each topic row carries its unit for dashboard
// grouping and its module for finer context.
// Real Beta 9 shape (verified against a live student 2026-07-28):
//   { result: true, courses: [ { id, name, completion, stability,
//       units: [ { id, name, stability, modules: [ { id, name,
//         stability, topics: [ { id, name, stability } ] } ] } ] } ] }
// Multiple courses appear — the current course plus foundational
// courses beneath it — so every topic row keeps its course context.
function flattenHierarchy(raw) {
  if (!raw || typeof raw !== "object") return [];

  // Flat shapes first (topics/items directly on the payload).
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw.topics)) return raw.topics;
  if (Array.isArray(raw.items)) return raw.items;

  const courseList = Array.isArray(raw.courses) ? raw.courses : [raw];
  const out = [];
  for (const c of courseList) {
    const courseCtx = {
      courseId: c?.id != null ? String(c.id) : null,
      courseName: c?.name ?? null,
    };
    const units = Array.isArray(c?.units) ? c.units : [];
    for (const unit of units) {
      const unitCtx = {
        ...courseCtx,
        unitId: unit?.id != null ? String(unit.id) : null,
        unitName: unit?.name ?? unit?.unitName ?? null,
      };
      const modules = Array.isArray(unit?.modules) ? unit.modules : [];
      for (const mod of modules) {
        const topics = Array.isArray(mod?.topics) ? mod.topics : [];
        for (const t of topics) {
          out.push({
            ...t,
            ...unitCtx,
            moduleId: mod?.id != null ? String(mod.id) : null,
            moduleName: mod?.name ?? null,
          });
        }
      }
      // Topics directly on the unit (no module level).
      if (Array.isArray(unit?.topics)) {
        for (const t of unit.topics) out.push({ ...t, ...unitCtx });
      }
    }
  }
  return out;
}

// ---- Normalization ----
// Deliberately loose until a real Beta 9 payload is in hand:
// unfamiliar provider states map to "unknown" (with providerState
// preserved) rather than being forced into a bucket, and mastery is
// null when the provider gives no usable number — the UI renders the
// state instead of a manufactured 0%.

const KNOWN_STATES = ["mastered", "learning", "review", "not_started"];
const RECOGNIZED_KEYS = new Set([
  "id", "topicId", "name", "topicName", "topic",
  "unit", "unitName", "unitId", "module", "moduleId", "moduleName",
  "courseId", "courseName",
  "completion", "stability",
  "mastery", "knowledgeLevel", "score", "progress", "strength", "proficiency",
  "state", "status",
  "lastPracticedAt", "lastActivityAt", "lastSeen",
]);

function normalizeTopic(t) {
  // In the live Beta 9 payload, topics carry `stability` (0..1
  // long-term retention) and no per-topic completion. Stability IS
  // the per-topic knowledge measure, so it drives the bar when
  // completion is absent. `completion` still wins if MA adds it.
  const rawMastery =
    t.completion ?? t.mastery ?? t.knowledgeLevel ?? t.score ?? t.progress ??
    t.strength ?? t.stability ?? null;
  const mastery = toPct(rawMastery);
  const providerState = t.state ?? t.status ?? null;

  const metadata = {};
  for (const k of Object.keys(t)) {
    if (!RECOGNIZED_KEYS.has(k)) metadata[k] = t[k];
  }

  return {
    id: String(t.id ?? t.topicId ?? ""),
    name: String(t.name ?? t.topicName ?? t.topic ?? ""),
    courseId: t.courseId ?? null,
    courseName: t.courseName ?? null,
    unitId: t.unitId != null ? String(t.unitId) : null,
    unitName: t.unitName ?? t.unit ?? null,
    moduleId: t.moduleId ?? null,
    moduleName: t.moduleName ?? t.module ?? null,
    mastery,
    masteryRaw: rawMastery,
    // Long-term retention strength, 0..100 (documented "stability").
    stability: toPct(t.stability),
    state: deriveState(providerState, mastery),
    providerState: providerState != null ? String(providerState) : null,
    lastPracticedAt: t.lastPracticedAt ?? t.lastActivityAt ?? t.lastSeen ?? null,
    ...(Object.keys(metadata).length ? { metadata } : {}),
  };
}

function deriveState(rawState, mastery) {
  if (rawState != null) {
    const s = String(rawState).toLowerCase().replace(/[\s-]+/g, "_");
    if (KNOWN_STATES.includes(s)) return s;
    // Unfamiliar provider state (e.g. "conditionally_completed"):
    // don't guess — surface as unknown, keep providerState.
    return "unknown";
  }
  if (mastery == null) return "unknown";
  if (mastery >= 100) return "mastered";
  if (mastery > 0) return "learning";
  return "not_started";
}

function toPct(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const scaled = n > 0 && n <= 1 ? n * 100 : n;
  return Math.min(100, Math.max(0, Math.round(scaled)));
}

function summarize(topics) {
  const summary = emptySummary();
  summary.total = topics.length;
  for (const t of topics) {
    if (t.state === "mastered") summary.mastered++;
    else if (t.state === "learning") summary.learning++;
    else if (t.state === "review") summary.review++;
    else if (t.state === "not_started") summary.notStarted++;
    else summary.unknown++;
  }
  return summary;
}

function emptySummary() {
  return { mastered: 0, learning: 0, review: 0, notStarted: 0, unknown: 0, total: 0 };
}
