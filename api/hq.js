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
function setSession(res, ver, uid = "team") {
  const exp = Date.now() + SESSION_DAYS * 864e5;
  const v = `${exp}.${ver}.${uid}`;
  res.setHeader("Set-Cookie", `${COOKIE}=${v}.${sign(v)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`);
}
function clearSession(res) {
  res.setHeader("Set-Cookie", `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
}
// Returns {role:"team"} or {role:"freelancer", user} for a valid session, else null.
function getSession(req, auth, users) {
  const c = cookies(req)[COOKIE];
  if (!c || !auth) return null;
  const parts = c.split(".");
  const sig = parts.pop();
  const [exp, ver, uid = "team"] = parts;
  if (!exp || !ver || !sig) return null;
  if (!safeEq(sig, sign(parts.join(".")))) return null;
  if (+exp < Date.now()) return null;
  if (uid === "team") return String(auth.ver) === ver ? { role: "team" } : null;
  const user = users.find((u) => u.id === uid && u.active !== false);
  return user && String(user.ver) === ver ? { role: "freelancer", user } : null;
}
const readUsers = async () => { const r = await rpc("get", { coll: "sys", id: "users" }); return Array.isArray(r && r.list) ? r.list : []; };
const writeUsers = (list) => rpc("save", { coll: "sys", id: "users", data: { list } });
const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, role: u.role || "freelancer", active: u.active !== false, createdAt: u.createdAt || 0, clients: Array.isArray(u.clients) ? u.clients : null, lastSeen: u.lastSeen || 0 });
const sameName = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();
const genPassword = () => { const w = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789"; let p = ""; for (const b of crypto.randomBytes(12)) p += w[b % w.length]; return p.slice(0, 4) + "-" + p.slice(4, 8) + "-" + p.slice(8, 12); };
const TASK_STATUSES = ["To do", "In progress", "Review", "Stuck", "Done"];

// What a freelancer may see: only tasks assigned to them, and just the names of those tasks' clients.
// A freelancer's clients: the ones the team granted, plus any client of a task assigned to them.
function partnerClientIds(all, user) {
  const ids = new Set(Array.isArray(user.clients) ? user.clients : []);
  for (const t of all.tasks || []) if (sameName(t.assignee, user.name) && t.client) ids.add(t.client);
  return ids;
}
function partnerView(all, user) {
  const tasks = (all.tasks || []).filter((t) => sameName(t.assignee, user.name));
  const cids = partnerClientIds(all, user);
  const clients = (all.clients || []).filter((c) => cids.has(c.id)).map((c) => ({ id: c.id, name: c.name, stage: c.stage, contact: c.contact || "", phone: c.phone || "" }));
  return { tasks, clients, candidates: [], payments: [], settings: { team: { members: [user.name] } }, me: { role: "freelancer", name: user.name, email: user.email } };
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
    const users = auth ? await readUsers() : [];
    const sess = getSession(req, auth, users);

    if (action === "status") return res.status(200).json({ setup: !!auth, authed: !!sess, role: sess ? sess.role : null });

    if (action === "setup") {
      if (auth) return res.status(409).json({ error: "A passcode is already set. Log in with it." });
      if (!okPass(body.passcode)) return res.status(400).json({ error: "Use at least 6 characters." });
      const salt = crypto.randomBytes(16).toString("hex");
      const next = { salt, hash: hashPass(body.passcode, salt), ver: 1, setAt: Date.now() };
      await writeAuth(next);
      setSession(res, next.ver);
      return res.status(200).json({ ok: true });
    }

    if (action === "login" && body.email) {
      const u = users.find((x) => sameName(x.email, body.email) && x.active !== false);
      if (!u || typeof body.passcode !== "string" || !safeEq(hashPass(body.passcode.trim(), u.salt), u.hash)) {
        await wait(800);
        return res.status(401).json({ error: "Email or password is wrong." });
      }
      setSession(res, u.ver, u.id);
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

    if (!sess) return res.status(401).json({ error: "Please log in again." });

    // ---------- freelancer (partner) access: their own tasks only ----------
    if (sess.role === "freelancer") {
      const user = sess.user;
      if (action === "all") {
        if (!user.lastSeen || Date.now() - user.lastSeen > 10 * 60000) { try { await writeUsers(users.map((u) => (u.id === user.id ? { ...u, lastSeen: Date.now() } : u))); } catch (e) {} }
        return res.status(200).json(partnerView(await rpc("all"), user));
      }
      const T = (v, n) => String(v == null ? "" : v).slice(0, n);
      const DATE = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : "");
      if (action === "save" && body.coll === "tasks") {
        const id = body.id || newId();
        if (!validId(id)) return res.status(400).json({ error: "Bad task." });
        const cur = body.id ? await rpc("get", { coll: "tasks", id }) : null;
        if (cur && !sameName(cur.assignee, user.name)) return res.status(403).json({ error: "This task isn't assigned to you." });
        const d = body.data || {};
        const all = await rpc("all");
        const myClients = partnerClientIds(all, user);
        const now = Date.now();
        const next = cur ? { ...cur } : { createdAt: now, createdBy: user.name, updates: [], checklist: [], doneAt: null };
        if ("title" in d || !cur) { next.title = T(d.title, 160).trim(); if (!next.title) return res.status(400).json({ error: "Give the task a title." }); }
        if ("details" in d) next.details = T(d.details, 4000);
        if ("client" in d) { const c = T(d.client, 80); if (c && !myClients.has(c)) return res.status(403).json({ error: "You can only use your own clients." }); next.client = c; }
        if ("priority" in d && ["High", "Medium", "Low"].includes(d.priority)) next.priority = d.priority;
        if ("due" in d) next.due = DATE(d.due);
        if ("slot" in d && ["", "First half", "EOD"].includes(d.slot)) next.slot = d.slot;
        if ("waitingOn" in d) next.waitingOn = T(d.waitingOn, 80);
        if ("followUp" in d) next.followUp = DATE(d.followUp);
        const st = TASK_STATUSES.includes(d.status) ? d.status : next.status || "To do";
        if (st !== next.status) {
          next.doneAt = st === "Done" ? now : null;
          if (st === "Stuck" && next.status !== "Stuck") { next.waitingSince = now; next.waitingOn = next.waitingOn || "Client approval"; if (!next.followUp) next.followUp = DATE(new Date(now + 2 * 864e5 + 5.5 * 3600e3).toISOString().slice(0, 10)); }
          next.status = st;
        }
        if (!next.priority) next.priority = "Medium";
        if (Array.isArray(d.checklist)) next.checklist = d.checklist.slice(0, 100).map((x) => ({ text: T(x && x.text, 300), done: !!(x && x.done) })).filter((x) => x.text);
        const old = Array.isArray(next.updates) ? next.updates : [];
        const added = Array.isArray(d.updates) ? d.updates.slice(old.length, old.length + 20).map((u) => ({ by: user.name, text: T(u && u.text, 1000), at: now })).filter((u) => u.text) : [];
        next.updates = [...old, ...(cur ? [] : [{ by: user.name, text: "Created by " + user.name, at: now }]), ...added];
        next.assignee = user.name;
        next.updatedAt = now;
        await rpc("save", { coll: "tasks", id, data: next });
        return res.status(200).json({ ok: true, id });
      }
      if (action === "delete" && body.coll === "tasks" && validId(body.id)) {
        const cur = await rpc("get", { coll: "tasks", id: body.id });
        if (!cur || !sameName(cur.assignee, user.name)) return res.status(403).json({ error: "This task isn't assigned to you." });
        if (!sameName(cur.createdBy, user.name)) return res.status(403).json({ error: "Tasks from the Nuance team can't be deleted. Mark them Done, or 'Not needed', instead." });
        await rpc("delete", { coll: "tasks", id: body.id });
        return res.status(200).json({ ok: true });
      }
      if (action === "passcode") {
        if (!safeEq(hashPass(String(body.current || ""), user.salt), user.hash)) { await wait(800); return res.status(401).json({ error: "Current password is wrong." }); }
        if (!okPass(body.next)) return res.status(400).json({ error: "Use at least 6 characters." });
        const salt = crypto.randomBytes(16).toString("hex");
        const upd = { ...user, salt, hash: hashPass(body.next, salt), ver: (+user.ver || 1) + 1 };
        await writeUsers(users.map((u) => (u.id === user.id ? upd : u)));
        setSession(res, upd.ver, upd.id);
        return res.status(200).json({ ok: true });
      }
      return res.status(403).json({ error: "You don't have access to that." });
    }

    // ---------- team only: manage freelancers ----------
    if (action === "user_add") {
      const name = String(body.name || "").trim().slice(0, 40), email = String(body.email || "").trim().toLowerCase().slice(0, 120);
      if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: "Add a name and a valid email." });
      if (users.some((u) => sameName(u.email, email))) return res.status(409).json({ error: "That email already has access." });
      const password = genPassword(), salt = crypto.randomBytes(16).toString("hex");
      const u = { id: "u" + crypto.randomBytes(5).toString("hex"), name, email, role: "freelancer", salt, hash: hashPass(password, salt), ver: 1, active: true, createdAt: Date.now() };
      await writeUsers([...users, u]);
      return res.status(200).json({ ok: true, user: publicUser(u), password });
    }
    if (action === "user_clients") {
      const u = users.find((x) => x.id === body.id);
      if (!u || !Array.isArray(body.clients)) return res.status(400).json({ error: "Bad request." });
      await writeUsers(users.map((x) => (x.id === u.id ? { ...x, clients: body.clients.filter(validId).slice(0, 50) } : x)));
      return res.status(200).json({ ok: true });
    }
    if (action === "view_as") {
      const u = users.find((x) => x.id === body.id);
      if (!u) return res.status(404).json({ error: "Not found." });
      return res.status(200).json({ ...partnerView(await rpc("all"), u), preview: true });
    }
    if (action === "user_reset" || action === "user_remove") {
      const u = users.find((x) => x.id === body.id);
      if (!u) return res.status(404).json({ error: "Not found." });
      if (action === "user_remove") { await writeUsers(users.filter((x) => x.id !== u.id)); return res.status(200).json({ ok: true }); }
      const password = genPassword(), salt = crypto.randomBytes(16).toString("hex");
      await writeUsers(users.map((x) => (x.id === u.id ? { ...x, salt, hash: hashPass(password, salt), ver: (+x.ver || 1) + 1 } : x)));
      return res.status(200).json({ ok: true, password });
    }

    if (action === "all") {
      let all = await rpc("all");
      try { if (await importForms(all)) all = await rpc("all"); } catch (e) { console.error("Form import failed:", e.message); }
      all.settings = { ...(all.settings || {}), freelancers: users.map(publicUser) };
      all.me = { role: "team" };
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
