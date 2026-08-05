// ============================================================
// MATH ACADEMY — /api/math-academy/mastery
//
// Course-level "mastery" rollup for the orchestration dashboard's
// skill garden. Math Academy's Beta 5 partner API doesn't expose
// per-topic mastery, so the best we can do today is the current
// course and its overall progress.
//
//   GET /api/math-academy/mastery?student=<vpa-student-uuid>
//   →  {
//        studentId,
//        strands: [
//          {
//            id: "current",
//            label: "<course name>",       // e.g. "Algebra I"
//            symbol: "∑",                  // matches learning_apps.icon
//            mastered: number,             // % completed (0..100, integer)
//            attempted: number,            // 100 (we don't know task counts)
//            total: 100,
//            avgScore: 0..1,               // course progress
//            grade: number?,               // 0..1 letter-grade percentage
//            letterGrade: string?,         // "A" | "B" | …
//            xpRemaining: number?
//          }
//        ]
//      }
//
// When the student isn't linked to a Math Academy account, returns
// strands: [] and _notLinked: true.
//
// CORS *: same as snapshot.
// ============================================================

import { createClient } from "@supabase/supabase-js";

// Beta 9 (2026-08-05, at Math Academy's request — beta5/beta6 being
// retired). The student/currentCourse field shapes are identical.
const MA_BASE_URL = "https://mathacademy.com/api/beta9";

// 10-minute success cache + stale-on-error, to pace calls against
// MA's servers (same pattern as knowledge.js).
const CACHE_TTL_MS = 10 * 60 * 1000;
const masteryCache = new Map(); // vpa studentId → { at, payload }

function cacheGet(key) {
  const e = masteryCache.get(key);
  return e && Date.now() - e.at < CACHE_TTL_MS ? e.payload : null;
}
function cacheSet(key, payload) {
  if (masteryCache.size > 500) masteryCache.clear();
  masteryCache.set(key, { at: Date.now(), payload });
}
function cacheStale(key) {
  return masteryCache.get(key)?.payload || null;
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
    const body = await res.text().catch(() => "");
    throw new Error(`MA ${path} → HTTP ${res.status}${body ? ` — ${body.slice(0, 200)}` : ""}`);
  }
  return res.json();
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

  const cached = cacheGet(studentId);
  if (cached) {
    return res.status(200).json({ ...cached, _cached: true });
  }

  try {
    const supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY
    );

    const { data: link, error } = await supabase
      .from("student_app_accounts")
      .select("external_id, learning_apps!inner(slug)")
      .eq("student_id", studentId)
      .eq("learning_apps.slug", "math_academy")
      .eq("enabled", true)
      .maybeSingle();
    if (error) throw error;

    if (!link?.external_id) {
      return res.status(200).json({
        studentId,
        strands: [],
        _notLinked: true,
      });
    }

    const studentResp = await maGet(`/students/${encodeURIComponent(link.external_id)}`);
    const course = studentResp?.student?.currentCourse || null;

    if (!course) {
      return res.status(200).json({
        studentId,
        strands: [],
        _noCourse: true,
      });
    }

    const progress01 = Number(course.progress) || 0;
    const pct = Math.round(progress01 * 100);

    const payload = {
      studentId,
      strands: [
        {
          id: "current",
          label: course.name || "Current Course",
          symbol: "∑",
          mastered: pct,
          attempted: 100,
          total: 100,
          avgScore: progress01,
          grade: typeof course.grade === "number" ? course.grade : null,
          letterGrade: course.letterGrade || null,
          xpRemaining: typeof course.xpRemaining === "number" ? course.xpRemaining : null,
        },
      ],
    };
    cacheSet(studentId, payload);
    return res.status(200).json(payload);
  } catch (err) {
    const stale = cacheStale(studentId);
    if (stale) {
      return res.status(200).json({ ...stale, _stale: true });
    }
    return res.status(500).json({
      error: "mastery fetch failed",
      details: err.message,
    });
  }
}
