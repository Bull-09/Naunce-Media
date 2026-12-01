const { isAuthenticated } = require("./_lib/auth");
const { updateSubmissionMeta } = require("./_lib/storage");

const STATUSES = ["New", "Shortlisted", "Contacted", "Interview", "Offer", "Hired", "On hold", "Rejected"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!isAuthenticated(req)) return res.status(401).json({ error: "Unauthorized" });

  const { id, status, notes, rating } = req.body || {};
  if (!UUID.test(String(id || ""))) return res.status(400).json({ error: "Invalid submission id." });

  const patch = { reviewedAt: new Date().toISOString() };
  if (status !== undefined) {
    if (!STATUSES.includes(status)) return res.status(400).json({ error: "Unknown status." });
    patch.status = status;
  }
  if (notes !== undefined) patch.adminNotes = String(notes).slice(0, 4000);
  if (rating !== undefined) {
    const r = Number(rating);
    if (!Number.isInteger(r) || r < 0 || r > 5) return res.status(400).json({ error: "Rating must be 0 to 5." });
    patch.rating = r;
  }

  try {
    const row = await updateSubmissionMeta(id, patch);
    return res.status(200).json({ ok: true, answers: row.answers });
  } catch (error) {
    console.error("Admin update failed:", error.message);
    return res.status(error.message === "not_found" ? 404 : 503).json({ error: "Could not save the change." });
  }
};
