const { listSubmissions } = require("./_lib/storage");

// Read-only feed of form submissions for Nuance Media HQ (the team's task board / CRM).
// It answers only on the project's *.vercel.app addresses, which Vercel Authentication
// protects, so only signed-in team members (and Claude through the Vercel connector) can read it.
// On the public domain (nuancemedia.agency) it always returns 404.
module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").toLowerCase().split(":")[0];
  if (!host.endsWith(".vercel.app")) return res.status(404).json({ error: "Not found" });
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });

  const since = Date.parse(String((req.query && req.query.since) || ""));
  try {
    const rows = await listSubmissions();
    const items = rows
      .filter((r) => !Number.isFinite(since) || Date.parse(r.created_at) > since)
      .map((r) => ({
        id: r.id,
        type: r.form_type,
        name: r.contact_name || "",
        email: r.contact_email || "",
        phone: r.contact_phone || "",
        createdAt: r.created_at,
        answers: r.answers || {},
      }));
    return res.status(200).json({ count: items.length, submissions: items });
  } catch (error) {
    console.error("HQ feed failed:", error.message);
    return res.status(503).json({ error: "storage_unavailable" });
  }
};
