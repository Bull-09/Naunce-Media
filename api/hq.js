// Nuance Media HQ API: team passcode login + records in Postgres (Lovable Cloud), reached through the nuance_hq_api() RPC.
const crypto = require("node:crypto");
const { listSubmissions } = require("./_lib/storage");

const COLLS = ["tasks", "clients", "candidates", "payments"];
const SETTINGS = ["team", "hiring"];
const SESSION_DAYS = 60;
const COOKIE = "nhq";

async function rpc(action, p = {}) {
  const r = await fetch(process.env.NHQ_SUPABASE_URL + "/rest/v1/rpc/nuance_hq_api", {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: process.env.NHQ_SUPABASE_ANON_KEY, Authorization: "Bearer " + process.env.NHQ_SUPABASE_ANON_KEY },
    body: JSON.stringify({ p_key: process.env.NHQ_SERVER_KEY, p_action: action, p }),
  });
  const t = await r.text();
  if (!r.ok) throw new Error("Database error: " + (JSON.parse(t || "{}").message || r.status));
  return t ? JSON.parse(t) : null;
}
const readAuth = () => rpc("get", { coll: "sys", id: "auth" });
const writeAuth = (auth) => rpc("save", { coll: "sys", id: "auth", data: auth });
const secret = () => process.env.NHQ_SESSION_SECRET || "";
const sign = (s) => crypto.createHmac("sha256", secret()).update(s).digest("base64url");
const safeEq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const validId = (s) => typeof s === "string" && /^[a-z0-9][a-z0-9_-]{0,79}$/i.test(s);
const hashPass = (pass, salt) => crypto.scryptSync(String(pass), salt, 32).toString("hex");
const newId = () => Date.now().toString(36) + crypto.randomBytes(6).toString("hex");

function cookies(req) {
  const out = {};
  String(req.headers.cookie || "").split(";").forEach((p) => {
    const i = p.indexOf("=");
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function setSession(res, ver) {
  const exp = Date.now() + SESSION_DAYS * 864e5;
  const v = `${exp}.${ver}`;
  res.setHeader("Set-Cookie", `${COOKIE}=${v}.${sign(v)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`);
}
function clearSession(res) {
  res.setHeader("Set-Cookie", `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
}
function sessionOk(req, auth) {
  const c = cookies(req)[COOKIE];
  if (!c || !auth) return false;
  const [exp, ver, sig] = c.split(".");
  if (!exp || !ver || !sig) return false;
  if (!safeEq(sig, sign(`${exp}.${ver}`))) return false;
  if (+exp < Date.now()) return false;
  return String(auth.ver) === ver;
}
const okPass = (p) => typeof p === "string" && p.length >= 6 && p.length <= 100;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Read-only feed of website form submissions (was api/hq-feed.js). It answers only on the
// project's *.vercel.app addresses, which Vercel Authentication protects; never on nuancemedia.agency.
async function feed(req, res) {
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").toLowerCase().split(":")[0];
  if (!host.endsWith(".vercel.app")) return res.status(404).json({ error: "Not found" });
  const since = Date.parse(String((req.query && req.query.since) || ""));
  try {
    const rows = await listSubmissions();
    const items = rows
      .filter((r) => !Number.isFinite(since) || Date.parse(r.created_at) > since)
      .map((r) => ({ id: r.id, type: r.form_type, name: r.contact_name || "", email: r.contact_email || "", phone: r.contact_phone || "", createdAt: r.created_at, answers: r.answers || {} }));
    return res.status(200).json({ count: items.length, submissions: items });
  } catch (error) {
    console.error("HQ feed failed:", error.message);
    return res.status(503).json({ error: "storage_unavailable" });
  }
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "GET" && req.query && req.query.feed) return feed(req, res);
  if (!secret() || !process.env.NHQ_SERVER_KEY) return res.status(500).json({ error: "Server is not configured." });
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = {}; } }
  body = body || {};
  const action = String(body.action || "");

  try {
    const auth = await readAuth();

    if (action === "status") return res.status(200).json({ setup: !!auth, authed: sessionOk(req, auth) });

    if (action === "setup") {
      if (auth) return res.status(409).json({ error: "A passcode is already set. Log in with it." });
      if (!okPass(body.passcode)) return res.status(400).json({ error: "Use at least 6 characters." });
      const salt = crypto.randomBytes(16).toString("hex");
      const next = { salt, hash: hashPass(body.passcode, salt), ver: 1, setAt: Date.now() };
      await writeAuth(next);
      setSession(res, next.ver);
      return res.status(200).json({ ok: true });
    }

    if (action === "login") {
      if (!auth) return res.status(409).json({ error: "No passcode yet. Create one first." });
      if (typeof body.passcode !== "string" || !safeEq(hashPass(body.passcode, auth.salt), auth.hash)) {
        await wait(800);
        return res.status(401).json({ error: "Wrong passcode." });
      }
      setSession(res, auth.ver);
      return res.status(200).json({ ok: true });
    }

    if (action === "logout") { clearSession(res); return res.status(200).json({ ok: true }); }

    if (!sessionOk(req, auth)) return res.status(401).json({ error: "Please log in again." });

    if (action === "all") return res.status(200).json(await rpc("all"));

    if (action === "save") {
      const { coll } = body;
      const id = body.id || newId();
      const ok = (COLLS.includes(coll) || (coll === "settings" && SETTINGS.includes(id))) && validId(id);
      if (!ok || !body.data || typeof body.data !== "object" || Array.isArray(body.data)) return res.status(400).json({ error: "Bad record." });
      if (JSON.stringify(body.data).length > 200000) return res.status(413).json({ error: "Record too large." });
      const { id: _drop, ...data } = body.data;
      await rpc("save", { coll, id, data });
      return res.status(200).json({ ok: true, id });
    }

    if (action === "delete") {
      if (!COLLS.includes(body.coll) || !validId(body.id)) return res.status(400).json({ error: "Bad record." });
      await rpc("delete", { coll: body.coll, id: body.id });
      return res.status(200).json({ ok: true });
    }

    if (action === "passcode") {
      if (!safeEq(hashPass(String(body.current || ""), auth.salt), auth.hash)) { await wait(800); return res.status(401).json({ error: "Current passcode is wrong." }); }
      if (!okPass(body.next)) return res.status(400).json({ error: "Use at least 6 characters." });
      const salt = crypto.randomBytes(16).toString("hex");
      const next = { salt, hash: hashPass(body.next, salt), ver: (+auth.ver || 1) + 1, setAt: Date.now() };
      await writeAuth(next);
      setSession(res, next.ver);
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: "Unknown action." });
  } catch (e) {
    console.error("HQ API error:", e.message);
    return res.status(503).json({ error: "Couldn't reach the database. Try again." });
  }
};
