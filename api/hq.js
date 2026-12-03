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

// ---------- website forms -> HQ (runs when the team opens HQ, at most once a minute) ----------
const STATUS_STAGE = { New: "Applied", Shortlisted: "Screening", Contacted: "Screening", "On hold": "Screening", Interview: "Interview", Offer: "Offer", Hired: "Hired", Rejected: "Rejected" };
const HIRING_TYPES = ["job_application", "website_careers", "website_creator"];
const FORM_NAMES = { website_call: "book-a-call form", website_contact: "contact form", ecommerce_growth_audit: "growth audit", b2b_growth_review: "B2B growth review", local_business_growth: "local business review", zebralearn_blinkit: "ZebraLearn questionnaire" };
const JUNK = /\b(test|asdf|qwerty)\b|fuck|sex|bhadwa|\bgay\b/i;
const isJunk = (s) => /@example\.com$/i.test(s.email || "") || JUNK.test([s.name, s.email, ...Object.values(s.answers || {}).map((v) => (Array.isArray(v) ? v.join(" ") : String(v)))].join(" "));
const istDate = (ms) => new Date(ms + 5.5 * 3600e3).toISOString().slice(0, 10);
const str = (v) => (Array.isArray(v) ? v.join(", ") : String(v ?? "")).trim();
const lines = (pairs) => pairs.filter(([, v]) => str(v)).map(([k, v]) => `${k}: ${str(v)}`).join("\n");

async function importForms(all) {
  const sync = (all.settings && all.settings.sync) || {};
  if (sync.lastSyncMs && Date.now() - sync.lastSyncMs < 60000) return false;
  let subs;
  try { subs = await listSubmissions(); } catch (e) { console.error("Form import: storage", e.message); return false; }
  const skipped = new Set(Array.isArray(sync.skipped) ? sync.skipped : []);
  const byId = {};
  for (const c of ["candidates", "clients", "tasks"]) for (const r of all[c] || []) byId[c + "/" + r.id] = r;
  const known = new Set(Object.values(byId).map((r) => r.sourceId).filter(Boolean));
  const now = Date.now();
  let changed = false;
  for (const s of subs) {
    const short = String(s.id).slice(0, 8);
    const a = s.answers || {};
    const hiring = HIRING_TYPES.includes(s.form_type);
    const sub = { name: s.contact_name || a.name || "", email: s.contact_email || a.email || "", answers: a };
    if (skipped.has(s.id)) continue;
    if (known.has(s.id) || byId[(hiring ? "candidates/" : "clients/") + "web-" + short]) {
      // keep Hiring Desk status changes in step, unless the card was moved by hand in HQ
      const r = byId["candidates/web-" + short];
      const st = a.status || "New";
      if (hiring && r && r.hiringStatus !== st && STATUS_STAGE[st] && r.stage === (STATUS_STAGE[r.hiringStatus] || "Applied")) {
        const { id, ...d } = r;
        await rpc("save", { coll: "candidates", id, data: { ...d, hiringStatus: st, stage: STATUS_STAGE[st], updatedAt: now } });
        changed = true;
      }
      continue;
    }
    if (isJunk(sub)) { skipped.add(s.id); changed = true; continue; }
    const day = istDate(Date.parse(s.created_at) || now);
    if (hiring) {
      const pay = str(a.expectedPay).replace(/[₹,\s]/g, "");
      const creator = s.form_type === "website_creator";
      await rpc("save", { coll: "candidates", id: "web-" + short, data: {
        name: sub.name, role: a.role || (creator ? "UGC creator" : ""), stage: STATUS_STAGE[a.status] || "Applied", owner: "",
        phone: s.contact_phone || a.phone || "", email: sub.email, link: a.portfolio || a.resume || a.linkedin || "",
        source: creator ? "Website creator form" : "Website careers form", expected: /^\d+(\.\d+)?$/.test(pay) ? +pay : 0,
        notes: `Applied via website ${creator ? "creator" : "careers"} form on ${day}\n` + lines([["City", a.city], ["Experience", a.experience], ["Biggest spend managed", a.spend], ["Notice", a.notice], ["Expected pay", /^\d+(\.\d+)?$/.test(pay) ? "" : a.expectedPay]]) + "\nFull answers: Hiring Desk (nuancemedia.agency/nm-hiring.html)",
        sourceId: s.id, hiringStatus: a.status || "New", createdAt: now, updatedAt: now, createdBy: "Website" } });
    } else {
      const brand = a.brandName || a.business || sub.name || "Website lead";
      const form = FORM_NAMES[s.form_type] || "form";
      const phone = s.contact_phone || a.phone || a.whatsapp || "";
      await rpc("save", { coll: "clients", id: "web-" + short, data: {
        name: brand, stage: "Lead", owner: "", contact: sub.name, phone, email: sub.email,
        services: str(a.services || a.svc || a.platforms), retainer: 0, dealValue: 0, startDate: "",
        notes: `From the website ${form} on ${day}\n` + lines([["Budget", a.monthlyAdBudget || a.budget || a.monthlyAdSpend], ["Website", a.websiteUrl || a.website], ["Business type", a.businessType], ["Goal", a.primaryGoal || a.goal], ["Message", a.message]]),
        sourceId: s.id, createdAt: now, updatedAt: now, createdBy: "Website" } });
      await rpc("save", { coll: "tasks", id: "follow-up-web-" + short, data: {
        title: `Follow up with ${brand} (website ${form})`, details: [sub.name, phone, sub.email].filter(Boolean).join(" · "),
        client: "web-" + short, assignee: "", status: "To do", priority: "High", due: istDate(now), slot: "EOD",
        checklist: [], updates: [{ by: "Website", text: "Created from website form", at: now }], doneAt: null, createdAt: now, updatedAt: now, createdBy: "Website" } });
    }
    changed = true;
  }
  await rpc("save", { coll: "settings", id: "sync", data: { ...sync, skipped: [...skipped], lastSyncMs: now, lastSyncAt: new Date(now).toISOString(), source: "api/hq (on open)" } });
  return changed;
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

    if (action === "all") {
      let all = await rpc("all");
      try { if (await importForms(all)) all = await rpc("all"); } catch (e) { console.error("Form import failed:", e.message); }
      return res.status(200).json(all);
    }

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
