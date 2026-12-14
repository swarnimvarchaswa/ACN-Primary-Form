// ACN Agent Profile — API (Express app). Used by server.js (local / Render) and api/index.js (Vercel).
// Serves the form and looks agents up in Firestore (acnAgents) with the service account in .env.
// The private key never reaches the browser; the API returns only name + prefill fields.
import express from "express";
import admin from "firebase-admin";
import { fileURLToPath } from "url";
import path from "path";
import fs from "fs/promises";
import { JWT } from "google-auth-library";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
try { process.loadEnvFile(); } catch {} // local .env if present; on a host, env vars come from its dashboard
// ---- Credentials ----
// Preferred: three separate env vars (easy to paste into Render/Railway):
//   FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY
// Fallback: the whole JSON in FIREBASE_SERVICE_ACCOUNT (with or without surrounding quotes).
const unquote = (v) => String(v || "").trim().replace(/^(['"])([\s\S]*)\1$/, "$2");
const fixKey = (k) => unquote(k).replace(/\\n/g, "\n"); // literal "\n" → real newline
function serviceAccount() {
  const e = process.env;
  if (e.FIREBASE_PRIVATE_KEY && e.FIREBASE_CLIENT_EMAIL) {
    return { project_id: unquote(e.FIREBASE_PROJECT_ID), client_email: unquote(e.FIREBASE_CLIENT_EMAIL), private_key: fixKey(e.FIREBASE_PRIVATE_KEY) };
  }
  if (e.FIREBASE_SERVICE_ACCOUNT) {
    try {
      const j = JSON.parse(unquote(e.FIREBASE_SERVICE_ACCOUNT));
      return { ...j, private_key: fixKey(j.private_key) };
    } catch (err) { throw new Error("FIREBASE_SERVICE_ACCOUNT is not valid JSON: " + err.message); }
  }
  throw new Error("Missing Firebase credentials: set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY");
}
// Never crash on bad credentials: keep the error so /api/health can show what's wrong.
let SA = null, initError = "", agents = null, projectsCol = null;
try {
  SA = serviceAccount();
  if (!String(SA.private_key || "").includes("BEGIN PRIVATE KEY")) throw new Error("FIREBASE_PRIVATE_KEY looks wrong (no BEGIN PRIVATE KEY)");
  if (!SA.client_email) throw new Error("FIREBASE_CLIENT_EMAIL is missing");
  console.log(`firebase: project=${SA.project_id} email=${SA.client_email}`);
  if (!admin.apps.length)
    admin.initializeApp({ credential: admin.credential.cert({ projectId: SA.project_id, clientEmail: SA.client_email, privateKey: SA.private_key }) });
  const db = admin.firestore();
  agents = db.collection(process.env.AGENTS_COLLECTION || "acnAgents");
  projectsCol = db.collection(process.env.PROJECTS_COLLECTION || "edgePrimaryProjects");
} catch (e) {
  initError = e.message;
  console.error("FIREBASE SETUP ERROR:", initError);
}

// ---- map Firestore values → form options ----
const ZONES = ["North", "South", "East", "West", "Central"];
function mapZones(list = []) {
  const out = new Set();
  for (const raw of list) {
    const z = String(raw).toLowerCase().replace(/bangalore|bengaluru/g, "").trim();
    if (z === "pan") ZONES.forEach(n => out.add(`${n} Bangalore`));
    const hit = ZONES.find(n => n.toLowerCase() === z);
    if (hit) out.add(`${hit} Bangalore`);
  }
  return [...out];
}
const SEGMENTS = { primary: "Primary", resale: "Resale", rental: "Rental" };
const mapSegments = (list = []) => [...new Set(list.map(s => SEGMENTS[String(s).toLowerCase().trim()]).filter(Boolean))];

function publicAgent(doc) {
  const a = doc.data();
  return {
    found: true,
    cpId: a.cpId || doc.id,
    name: String(a.name || "").trim(),
    zones: mapZones(a.areaOfOperation),
    segments: mapSegments(a.businessCategory),
  };
}

async function findByCpId(cpId) {
  const d = await agents.doc(cpId).get();
  if (d.exists) return d;
  const q = await agents.where("cpId", "==", cpId).limit(1).get();
  return q.empty ? null : q.docs[0];
}
// Phone index: last 10 digits → doc id, for all agents. Handles any stored format ("+91 98…", spaces, hidden chars).
const last10 = (v) => String(v ?? "").replace(/\D/g, "").slice(-10);
let phoneIndex = { at: 0, map: new Map(), loading: null };
function loadPhoneIndex() {
  if (phoneIndex.loading) return phoneIndex.loading;
  phoneIndex.loading = agents.select("phoneNumber").get().then(snap => {
    const map = new Map();
    snap.forEach(d => { const k = last10(d.get("phoneNumber")); if (k.length === 10 && !map.has(k)) map.set(k, d.id); });
    phoneIndex = { at: Date.now(), map, loading: null };
    console.log(`phone index: ${map.size} agents`);
  }).catch(e => { phoneIndex.loading = null; console.error("phone index failed:", e.message); });
  return phoneIndex.loading;
}
async function findByPhone(ten) {
  if (!phoneIndex.map.size || Date.now() - phoneIndex.at > 10 * 60_000) {
    const p = loadPhoneIndex();
    if (!phoneIndex.map.size) await p; // first time: wait; later: refresh in background
  }
  let id = phoneIndex.map.get(ten);
  if (!id) { // maybe a brand-new agent added after the index was built
    for (const v of [`+91${ten}`, ten]) {
      const q = await agents.where("phoneNumber", "==", v).limit(1).get();
      if (!q.empty) { phoneIndex.map.set(ten, q.docs[0].id); return q.docs[0]; }
    }
    return null;
  }
  const d = await agents.doc(id).get();
  return d.exists ? d : null;
}

// ---- basic per-IP rate limit (stops someone scraping names by trying numbers) ----
const hits = new Map();
function limited(ip, bucket = "agent", max = 20) {
  const key = bucket + ip, now = Date.now(), win = 60_000;
  const arr = (hits.get(key) || []).filter(t => now - t < win);
  arr.push(now); hits.set(key, arr);
  return arr.length > max;
}

// ---- projects (edgePrimaryProjects), cached in memory for 10 min ----
let projectCache = { at: 0, list: [] };
async function allProjects() {
  if (Date.now() - projectCache.at < 10 * 60_000 && projectCache.list.length) return projectCache.list;
  const snap = await projectsCol.select("name", "displayName", "builderName", "micromarket").get();
  const list = snap.docs.map(d => {
    const p = d.data(), name = String(p.name || p.displayName || "").trim();
    return { id: d.id, name, builder: String(p.builderName || "").trim(), area: String(p.micromarket || "").trim(),
             q: `${name} ${p.builderName || ""} ${p.micromarket || ""}`.toLowerCase() };
  }).filter(p => p.name).sort((a, b) => a.name.localeCompare(b.name));
  projectCache = { at: Date.now(), list };
  return list;
}

const SERVERLESS = !!process.env.VERCEL; // Vercel functions freeze after responding: no timers, no local files
const app = express();
// Vercel rewrite sends /api/<x> to /api?__path=<x> — restore the real path so the routes below match.
app.use((req, _res, next) => {
  const m = req.url.match(/[?&]__path=([^&]*)/);
  if (m) {
    const rest = req.url.split("?")[1].split("&").filter(q => !q.startsWith("__path=")).join("&");
    req.url = "/api/" + decodeURIComponent(m[1]) + (rest ? "?" + rest : "");
  }
  next();
});
app.set("trust proxy", 1); // real visitor IP behind Render/Railway proxy (for rate limits)
app.use(express.json({ limit: "32kb" }));

// Setup check — shows which settings are present (never their values) and any error.
app.get("/api/health", async (_req, res) => {
  const e = process.env, key = String(e.FIREBASE_PRIVATE_KEY || "");
  const out = {
    ok: !initError,
    error: initError || null,
    env: {
      FIREBASE_PROJECT_ID: !!e.FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL: !!e.FIREBASE_CLIENT_EMAIL,
      FIREBASE_PRIVATE_KEY: key ? { set: true, length: key.length, hasBegin: key.includes("BEGIN PRIVATE KEY"),
        hasEnd: key.includes("END PRIVATE KEY"), startsWithQuote: /^['"]/.test(key.trim()) } : false,
      FIREBASE_SERVICE_ACCOUNT: !!e.FIREBASE_SERVICE_ACCOUNT, SHEET_URL: !!e.SHEET_URL,
      AGENTS_COLLECTION: e.AGENTS_COLLECTION || "(default acnAgents)", PROJECTS_COLLECTION: e.PROJECTS_COLLECTION || "(default edgePrimaryProjects)",
    },
  };
  if (!initError) {
    try { out.firestore = (await agents.limit(1).get()).size === 1 ? "connected" : "connected (empty)"; }
    catch (err) { out.ok = false; out.firestore = "FAILED: " + err.message; }
  }
  res.status(out.ok ? 200 : 500).json(out);
});

// Any other API call with broken credentials → clear JSON error instead of a crash.
app.use("/api", (req, res, next) => initError && req.path !== "/health"
  ? res.status(500).json({ found: false, projects: [], error: "Server setup error — open /api/health" }) : next());

// Whole list once (≈1,250 projects) so the browser can search instantly as the agent types.
app.get("/api/projects/all", async (req, res) => {
  try {
    const list = await allProjects();
    res.set("Cache-Control", "public, max-age=600");
    res.json({ projects: list.map(({ name, builder, area }) => ({ name, builder, area })) });
  } catch (e) { console.error(e); res.status(500).json({ projects: [] }); }
});

app.get("/api/projects", async (req, res) => {
  if (limited(req.ip, "proj", 240)) return res.status(429).json({ projects: [] });
  try {
    const words = String(req.query.q || "").toLowerCase().trim().split(/\s+/).filter(Boolean).slice(0, 6);
    if (!words.length) return res.json({ projects: [] });
    const list = await allProjects();
    const first = words[0];
    const hitsList = list.filter(p => words.every(w => p.q.includes(w)))
      .sort((a, b) => (b.name.toLowerCase().startsWith(first) - a.name.toLowerCase().startsWith(first)))
      .slice(0, 12).map(({ id, name, builder, area }) => ({ id, name, builder, area }));
    res.json({ projects: hitsList });
  } catch (e) { console.error(e); res.status(500).json({ projects: [] }); }
});

// cpId → { name, mobile } from acnAgents, cached, so every saved row carries the agent's real number + name.
const agentInfo = new Map();
async function agentContact(cpId) {
  if (!cpId) return null;
  const hit = agentInfo.get(cpId);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit;
  const doc = await findByCpId(cpId).catch(() => null);
  const a = doc ? doc.data() : null;
  const info = { at: Date.now(), name: a ? String(a.name || "").trim() : "", mobile: a ? String(a.phoneNumber || "").trim() : "" };
  agentInfo.set(cpId, info);
  return info;
}

// ---- Google Sheet (direct, via Sheets API with the same service account) ----
// Needs: Sheets API enabled in the GCP project + the sheet shared (Editor) with the service-account email + SHEET_ID in .env.
const SHEET_COLS = [
  ["savedAt", "Last Updated"], ["status", "Status"], ["cpId", "CP ID"], ["agentName", "Agent Name"], ["mobile", "Mobile"],
  ["zones", "Operating Zones"], ["segments", "Business Segments"], ["projects", "Active Projects"],
  ["channels", "Marketing Channels"], ["management", "Marketing Managed By"], ["spend", "Monthly Marketing Spend"],
  ["crm", "CRM"], ["acnPrimaryAware", "Aware of ACN Primary"], ["skipped", "Skipped Questions"], ["lastStep", "Last Step"], ["startedAt", "Started At"],
  ["source", "Source"], ["sessionId", "Session ID"],
];
const TAB = "Responses";
const SID_COL = String.fromCharCode(65 + SHEET_COLS.findIndex(c => c[0] === "sessionId")); // column letter of Session ID
const LAST_COL = String.fromCharCode(64 + SHEET_COLS.length);
let sheetsAuth = null, tabReady = false, sheetQueue = Promise.resolve();
async function sheetsApi(pathAndQuery, opts = {}) {
  if (!sheetsAuth) {
    const sa = SA || {};
    sheetsAuth = new JWT({ email: sa.client_email, key: sa.private_key, scopes: ["https://www.googleapis.com/auth/spreadsheets"] });
  }
  const { token } = await sheetsAuth.getAccessToken();
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${process.env.SHEET_ID}${pathAndQuery}`, {
    ...opts, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Sheets ${r.status}: ${j.error?.message || ""}`);
  return j;
}
async function ensureTab() {
  if (tabReady) return;
  const meta = await sheetsApi("?fields=sheets.properties.title");
  if (!meta.sheets.some(s => s.properties.title === TAB))
    await sheetsApi(":batchUpdate", { method: "POST", body: JSON.stringify({ requests: [{ addSheet: { properties: { title: TAB, gridProperties: { frozenRowCount: 1 } } } }] }) });
  await sheetsApi(`/values/${TAB}!A1:${LAST_COL}1?valueInputOption=RAW`, { method: "PUT", body: JSON.stringify({ values: [SHEET_COLS.map(c => c[1])] }) });
  tabReady = true;
}
function syncSheet(row) {
  // One at a time, so two quick saves can't both append a new row.
  return sheetQueue = sheetQueue.then(async () => {
    await ensureTab();
    const ids = (await sheetsApi(`/values/${TAB}!${SID_COL}:${SID_COL}`)).values || [];
    const i = ids.findIndex(v => v[0] === row.sessionId);
    const values = [SHEET_COLS.map(([k]) => row[k] ?? "")];
    if (i > 0) await sheetsApi(`/values/${TAB}!A${i + 1}:${LAST_COL}${i + 1}?valueInputOption=RAW`, { method: "PUT", body: JSON.stringify({ values }) });
    else await sheetsApi(`/values/${TAB}!A:${LAST_COL}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { method: "POST", body: JSON.stringify({ values }) });
  }).catch(e => console.error("sheet sync failed:", e.message));
}

// ---- save responses: upsert into data/responses.json and forward to Google Sheet (SHEET_URL) ----
const DATA_FILE = path.join(__dirname, "data", "responses.json");
let writing = Promise.resolve();
const sheetTimers = new Map();
app.post("/api/save", async (req, res) => {
  if (limited(req.ip, "save", 300)) return res.status(429).json({ ok: false });
  const b = req.body || {};
  if (!/^[\w-]{8,64}$/.test(String(b.sessionId || ""))) return res.status(400).json({ ok: false });
  const row = {};
  for (const k of ["sessionId","cpId","agentName","status","lastStep","startedAt","updatedAt","mobile","zones","segments",
                   "projects","channels","management","spend","crm","acnPrimaryAware","skipped","source","userAgent"])
    row[k] = String(b[k] ?? "").slice(0, 2000);
  row.savedAt = new Date().toISOString();
  row.cpId = row.cpId.toUpperCase();
  // No CP ID but a mobile number (agent came without a cpId link) → find the agent by phone here on the server.
  if (!row.cpId && /^[6-9]\d{9}$/.test(last10(row.mobile))) {
    const doc = await findByPhone(last10(row.mobile)).catch(() => null);
    if (doc) row.cpId = String(doc.get("cpId") || doc.id).toUpperCase();
  }
  const info = await agentContact(row.cpId);
  if (info) {
    if (info.name) row.agentName = info.name;
    if (!row.mobile && info.mobile) row.mobile = info.mobile.replace(/^\+91\s*/, "+91 ");
  }
  if (SERVERLESS) {
    // Send to the sheet before responding — the function may be frozen right after.
    await pushToSheet(row);
    return res.json({ ok: true });
  }
  writing = writing.then(async () => {
    await fs.mkdir(path.dirname(DATA_FILE), { recursive: true });
    let all = {};
    try { all = JSON.parse(await fs.readFile(DATA_FILE, "utf8")); } catch {}
    all[row.sessionId] = { ...(all[row.sessionId] || {}), ...row, startedAt: all[row.sessionId]?.startedAt || row.startedAt };
    await fs.writeFile(DATA_FILE + ".tmp", JSON.stringify(all, null, 2));
    await fs.rename(DATA_FILE + ".tmp", DATA_FILE);
  }).catch(e => console.error("save failed", e));
  // Debounced per session so rapid taps don't flood the sheet. SHEET_ID (direct) or SHEET_URL (Apps Script).
  if (process.env.SHEET_ID || process.env.SHEET_URL) {
    clearTimeout(sheetTimers.get(row.sessionId));
    sheetTimers.set(row.sessionId, setTimeout(() => {
      sheetTimers.delete(row.sessionId);
      pushToSheet(row);
    }, row.status === "completed" ? 0 : 1500));
  }
  res.json({ ok: true });
});
function pushToSheet(row) {
  if (process.env.SHEET_ID) return syncSheet(row);
  if (!process.env.SHEET_URL) return Promise.resolve();
  return fetch(process.env.SHEET_URL, { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify(row) })
    .then(r => { if (!r.ok) console.error("sheet sync HTTP", r.status); })
    .catch(e => console.error("sheet sync failed", e.message));
}

// Responses as CSV (localhost only) — quick way to see data before the sheet is connected.
app.get("/api/responses.csv", async (req, res) => {
  const ip = req.ip || "";
  if (!/^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(ip)) return res.status(403).end();
  let all = {};
  try { all = JSON.parse(await fs.readFile(DATA_FILE, "utf8")); } catch {}
  const rows = Object.values(all);
  const cols = ["startedAt","savedAt","status","cpId","agentName","mobile","zones","segments","projects","channels","management","spend","crm","acnPrimaryAware","skipped","lastStep","source","sessionId"];
  const cell = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
  res.type("text/csv").send([cols.join(","), ...rows.map(r => cols.map(c => cell(r[c])).join(","))].join("\n"));
});

app.get("/api/agent", async (req, res) => {
  if (limited(req.ip)) return res.status(429).json({ found: false, error: "Too many requests" });
  try {
    const cpId = String(req.query.cpId || "").trim().toUpperCase();
    const phone = String(req.query.phone || "").replace(/\D/g, "").slice(-10);
    let doc = null;
    if (cpId && /^[A-Z0-9]{3,20}$/.test(cpId)) doc = await findByCpId(cpId);
    else if (/^[6-9]\d{9}$/.test(phone)) doc = await findByPhone(phone);
    res.json(doc ? publicAgent(doc) : { found: false });
  } catch (e) {
    console.error(e);
    res.status(500).json({ found: false, error: "lookup failed" });
  }
});

// Serve only the form — never the project folder (it contains .env).
app.get(["/", "/index.html"], (_, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

// Warm caches so the first agent doesn't wait.
export function warm() {
  allProjects().then(l => console.log(`projects: ${l.length}`)).catch(e => console.error("projects load failed:", e.message));
  loadPhoneIndex();
}
export default app;
