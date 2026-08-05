// ============================================================
// MATH ACADEMY — /api/math-academy/link-status  (diagnostic)
//
// Answers "is this student's dashboard wired to Math Academy?"
// without needing Supabase credentials at hand.
//
//   GET /api/math-academy/link-status?name=<partial display name>
//   →  { matches: [{ studentId, displayName, hasAuthUser,
//        maLink: { externalId, enabled } | null }] }
//
// Read-only, first 5 matches only. Used for integration
// troubleshooting (e.g. "why doesn't X's knowledge graph load").
// ============================================================

import { createClient } from "@supabase/supabase-js";

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  if (req.method === "OPTIONS") return res.status(204).end();

  const name = String(req.query.name || "").trim();
  if (name.length < 3) {
    return res.status(400).json({ error: "missing ?name= (min 3 chars)" });
  }

  try {
    const supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY
    );

    const { data: students, error: sErr } = await supabase
      .from("students")
      .select("id, display_name, auth_user_id")
      .ilike("display_name", `%${name}%`)
      .limit(5);
    if (sErr) throw sErr;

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
    console.error("[math-academy/link-status]", err.message);
    return res.status(500).json({ error: "lookup failed" });
  }
}
