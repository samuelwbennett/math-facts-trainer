// ============================================================
// MATH ACADEMY — /api/math-academy/gravity  (READ-ONLY)
//
// Beta 9 getStudentGravity (Private Beta): the student's current
// "gravity" topics — targets Math Academy prioritizes (along with
// their prerequisites) when generating the student's tasks.
//
//   GET /api/math-academy/gravity?student=<vpa-student-uuid>
//   →  { studentId, gravity: [{ id, name }], _notLinked? }
//
// Deliberately read-only: updateStudentGravity requires HMAC
// signatures with the secret key and REGENERATES the student's
// tasks — a consequential write that should be a deliberate,
// human-approved feature, not a debug endpoint.
//
// Same conventions as knowledge.js: Supabase uuid→MA-id mapping,
// debug-only ?maId= override, generic errors to browsers with
// details behind ?debug=1.
// ============================================================

import { createClient } from "@supabase/supabase-js";

const MA_BASE_URL_BETA9 = "https://mathacademy.com/api/beta9";

async function maGet(path) {
  const publicKey = process.env.MA_PUBLIC_API_KEY;
  if (!publicKey) throw new Error("MA_PUBLIC_API_KEY env var not configured");
  const res = await fetch(`${MA_BASE_URL_BETA9}${path}`, {
    headers: {
      "Accept": "application/json",
      "Content-Type": "application/json",
      "Public-API-Key": publicKey,
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const err = new Error(
      `MA GET ${path} → HTTP ${res.status}${text ? ` — ${text.slice(0, 200)}` : ""}`
    );
    err.status = res.status;
    throw err;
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
  const debug = req.query.debug === "1";

  try {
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
      return res.status(200).json({ studentId, gravity: [], _notLinked: true });
    }

    const resp = await maGet(
      `/students/${encodeURIComponent(link.external_id)}/gravity`
    );
    const gravity = Array.isArray(resp?.gravity)
      ? resp.gravity.map((g) => ({
          id: g?.id != null ? String(g.id) : null,
          name: g?.name ?? null,
        }))
      : [];

    return res.status(200).json({
      studentId,
      gravity,
      ...(debug ? { _debugRaw: JSON.stringify(resp).slice(0, 2000) } : {}),
    });
  } catch (err) {
    console.error("[math-academy/gravity]", err.message);
    return res.status(502).json({
      error: "GRAVITY_UNAVAILABLE",
      retryable: true,
      ...(debug ? { details: err.message } : {}),
    });
  }
}
