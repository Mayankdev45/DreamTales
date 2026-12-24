const express = require("express");
const path = require("path");
const crypto = require("crypto");
require("dotenv").config();

const app = express();
const PORT = process.env.PORT || 5000;

// ── Single model (free on OpenRouter). Override via .env: STORY_MODEL=...
// Comma-separated list, tried in order if one is down/degraded. Override via .env: STORY_MODEL=a:free,b:free
const MODELS = (process.env.STORY_MODEL ||
  "nvidia/nemotron-3-ultra-550b-a55b:free,nvidia/nemotron-3.5-super-vl:free,openrouter/free")
  .split(",").map((m) => m.trim()).filter(Boolean);
const MAX_RETRIES = 2;          // retries on 429 / 5xx before streaming starts
const TIMEOUT_MS = 180000;      // hard cap per story
const API_URL = process.env.OPENROUTER_URL || "https://openrouter.ai/api/v1/chat/completions";
const SITE_URL = process.env.SITE_URL || `http://localhost:${PORT}`;
const RATE_MAX = parseInt(process.env.RATE_MAX) || 6;   // stories per IP per window
const RATE_WINDOW_MS = 10 * 60 * 1000;

app.disable("x-powered-by");
// Behind a reverse proxy set TRUST_PROXY=1 so rate limiting sees real client IPs
if (process.env.TRUST_PROXY) {
  const tp = process.env.TRUST_PROXY;
  app.set("trust proxy", /^\d+$/.test(tp) ? parseInt(tp) : tp);
}
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "").split(",").map((o) => o.trim()).filter(Boolean);

// ── Security headers ──
app.use((req, res, next) => {
  res.setHeader("Content-Security-Policy", [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; "));
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  if (req.secure) res.setHeader("Strict-Transport-Security", "max-age=15552000; includeSubDomains");
  if (req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store");
  next();
});

// ── API is same-origin only (replaces open CORS: other websites can't use your API quota) ──
app.use("/api", (req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    let host = "";
    try { host = new URL(origin).host; } catch {}
    if (host !== req.headers.host && !ALLOWED_ORIGINS.includes(origin)) {
      return res.status(403).json({ error: "Forbidden origin." });
    }
  }
  next();
});

// history JSON can be bigger than the global 10kb limit (must come first)
app.use("/api/history", express.json({ limit: "64kb" }));
app.use(express.json({ limit: "10kb" }));
// ONLY public/ is served; dotfiles denied, no directory index
app.use(express.static(path.join(__dirname, "public"), { dotfiles: "deny", index: false }));
app.get("/", (req, res) => res.redirect("/html/index.html"));

// ── Tiny per-IP rate limit (protects the free-tier daily quota) ──
const hits = new Map();
setInterval(() => {
  const cutoff = Date.now() - RATE_WINDOW_MS;
  for (const [ip, arr] of hits) {
    const kept = arr.filter((t) => t > cutoff);
    kept.length ? hits.set(ip, kept) : hits.delete(ip);
  }
}, 60000).unref();

function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => t > now - RATE_WINDOW_MS);
  if (arr.length >= RATE_MAX) { hits.set(ip, arr); return true; }
  arr.push(now);
  hits.set(ip, arr);
  return false;
}

// Allowed form values (must match the <option> values in html/index.html)
const GENRES = ["fantasy","science fiction","mystery","horror","Indian mythology","adventure","romance","historical fiction","thriller"];
const SETTINGS = ["an ancient Indian kingdom","a futuristic Mumbai","a haunted Rajasthani fort","outer space","the snow-capped Himalayas","a dense magical jungle","a royal Mughal court","a cyberpunk Delhi","a coastal Kerala village","an underground lost city"];
const TRAITS = ["brave and fearless","cunning and wise","kind and selfless","mysterious and powerful","reckless and bold","haunted by the past","gifted with ancient magic"];
const HERO_RE = /^[\p{L}\p{M}\p{N} .'’-]{1,30}$/u;     // letters, digits, space . ' -
const ID_RE = /^[a-f0-9]{16}$/;
const MAX_RUNNING_JOBS = parseInt(process.env.MAX_RUNNING_JOBS) || 10;
const MAX_JOBS = 500;

// Poll limiter: max 180 status checks per IP per minute
const polls = new Map();
setInterval(() => polls.clear(), 60000).unref();
function pollLimited(ip) {
  const n = (polls.get(ip) || 0) + 1;
  polls.set(ip, n);
  return n > 180;
}

// Strip control chars/newlines so user text can't break the prompt layout
const clean = (v, max) =>
  String(v ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

// ── Prompts ─────────────────────────────────
function buildPrompts({ genre, setting, hero, trait, numScenes }) {
  const system = `You are an award-winning novelist. Write a single, tightly connected story.

Return ONLY valid JSON, no markdown, no text outside JSON. Keys MUST appear in this order:

{
  "title": "",
  "byline": "",
  "outline": "",
  "scenes": [
    { "scene_number": 1, "scene_title": "", "paragraphs": ["", ""] }
  ]
}

"outline": 4-6 SHORT sentences (max 100 words total). Fix BEFORE writing scenes: named cast, central mystery, hidden truth, ending, and ONE beat per scene in order ("S1: ... S2: ..."). Follow it strictly; every scene delivers exactly its beat.

Rules:
- "title": 2-6 plain words only. NO digits, codes, designations, serial names (like "Kepler-186f", "X-9", "Unit 42"), colons, or subtitles. Never put such codes in the title.
- EXACTLY ${numScenes} scenes, EXACTLY 2 paragraphs each, 120-160 words per paragraph.
- CONTINUITY (most important): the story is ONE unbroken chain. Scene N+1 opens at the exact moment, place and emotion where scene N ended, and its first paragraph must answer scene N's final line or cliffhanger. No recap, no reset, no jump in time or place unless one clause explains it.
- Carry forward the same characters, names, objects, clues, injuries and decisions. Every clue or object introduced is used later. No new major character after scene 2 unless named in the outline.
- The mystery appears in scene 1, deepens each scene, and the final scene resolves exactly what scene 1 set up.
- Never repeat earlier information. Characters remember past events and stay consistent.
- Meaningful dialogue in every scene (use \\" inside JSON strings). Show emotion, don't state it.
- Vivid cinematic description.
- Every scene ends on suspense or a cliffhanger, except the last: emotional, satisfying resolution that pays off the mystery.`;

  const user = `Genre: ${genre}
Setting: ${setting}
Hero: ${hero}
Hero personality: ${trait}

Write the story now. Exactly ${numScenes} scenes. Introduce the hero naturally in scene 1.`;

  return { system, user };
}

// ── Upstream call with retry (before stream begins) ──
async function openStream(payload, signal) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
        "HTTP-Referer": SITE_URL,
        "X-Title": "DreamTales Story App",
      },
      body: JSON.stringify(payload),
      signal,
    });

    if (r.ok) return r;

    const retryable = [429, 500, 502, 503, 504].includes(r.status);
    const errText = await r.text();
    if (r.status === 400 && payload.reasoning) {
      // some models reject "reasoning: {enabled:false}" → retry once without it
      console.error("400 with reasoning param, retrying without it:", errText.slice(0, 300));
      delete payload.reasoning;
      continue;
    }
    if (retryable && attempt < MAX_RETRIES) {
      await new Promise((ok) => setTimeout(ok, 1500 * (attempt + 1)));
      continue;
    }
    let msg = errText;
    try { msg = JSON.parse(errText).error?.message || errText; } catch {}
    console.error("OpenRouter error", r.status, msg, "| raw:", errText.slice(0, 500));
    const e = new Error(
      r.status === 429
        ? "Free model is rate-limited. Wait a bit and try again."
        : `Model error (${r.status}). Try again.`
    );
    e.safe = true;
    throw e;
  }
}

// ── SSE reader: feeds content deltas only (ignores reasoning) ──
async function readSSE(body, onDelta) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue; // skips ": OPENROUTER PROCESSING" keepalives
      const d = line.slice(5).trim();
      if (d === "[DONE]") return;
      let j;
      try { j = JSON.parse(d); } catch { continue; }
      if (j.error) throw new Error("Upstream stream error");
      const t = j.choices?.[0]?.delta?.content;
      if (t) onDelta(t);
    }
  }
}

// ── Incremental parser: emits meta once, then each complete scene object ──
function createSceneParser(onMeta, onScene) {
  let buf = "";
  let metaSent = false;
  let pos = 0, depth = 0, inStr = false, esc = false, objStart = -1, finished = false;

  const str = (m) => {
    if (!m) return "";
    try { return JSON.parse(`"${m[1]}"`); } catch { return m[1]; }
  };

  return (chunk) => {
    if (finished) return;
    buf += chunk;

    if (!metaSent) {
      const m = buf.match(/"scenes"\s*:\s*\[/);
      if (!m) return;
      const head = buf.slice(0, m.index);
      onMeta({
        title: str(head.match(/"title"\s*:\s*"((?:[^"\\]|\\.)*)"/)) || "Untitled",
        byline: str(head.match(/"byline"\s*:\s*"((?:[^"\\]|\\.)*)"/)),
      });
      metaSent = true;
      pos = m.index + m[0].length;
    }

    for (; pos < buf.length; pos++) {
      const c = buf[pos];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === "{") { if (depth++ === 0) objStart = pos; }
      else if (c === "}") {
        if (--depth === 0 && objStart !== -1) {
          try {
            const s = JSON.parse(buf.slice(objStart, pos + 1));
            let paras = s.paragraphs;
            if (typeof paras === "string") paras = paras.split(/\n{2,}/);
            paras = (Array.isArray(paras) ? paras : [])
              .map((x) => String(x).trim())
              .filter(Boolean);
            onScene({
              scene_number: s.scene_number,
              scene_title: String(s.scene_title || "Untitled scene"),
              paragraphs: paras,
            });
          } catch (e) {
            console.error("Bad scene JSON skipped:", e.message);
          }
          objStart = -1;
        }
      } else if (c === "]" && depth === 0) { finished = true; return; }
    }
  };
}

// ═══════════ ACCOUNTS (DEMO): username + password; history stored per user in data/*.json ═══════════
const fs = require("fs");
const { promisify } = require("util");
const scrypt = promisify(crypto.scrypt);

const DATA_DIR = path.join(__dirname, "data");
fs.mkdirSync(DATA_DIR, { recursive: true });
const readData = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), "utf8")); } catch { return d; } };
const writeData = (f, o) => {
  const p = path.join(DATA_DIR, f);
  fs.writeFileSync(p + ".tmp", JSON.stringify(o));
  fs.renameSync(p + ".tmp", p);                       // atomic replace
};
const users = readData("users.json", {});             // lowercase username -> { id, username, salt, hash }
const histories = readData("history.json", {});       // user id -> [stories, newest first]
const sessions = readData("sessions.json", {});       // sha256(token) -> { uid, exp }
const sha = (t) => crypto.createHash("sha256").update(t).digest("hex");
const SESSION_MS = 7 * 24 * 3600 * 1000;
const USER_RE = /^[A-Za-z0-9_]{3,20}$/;
const MAX_STORIES = 200;
const DUMMY_SALT = crypto.randomBytes(16).toString("hex");

// login/register attempts per IP (slows password guessing)
const authHits = new Map();
setInterval(() => authHits.clear(), RATE_WINDOW_MS).unref();
function authLimited(ip) {
  const n = (authHits.get(ip) || 0) + 1;
  authHits.set(ip, n);
  return n > 15;
}

async function hashPw(pw, salt) { return (await scrypt(pw, salt, 64)).toString("hex"); }

function startSession(req, res, uid) {
  const token = crypto.randomBytes(32).toString("hex");
  const now = Date.now();
  for (const [k, s] of Object.entries(sessions)) if (s.exp < now) delete sessions[k];
  sessions[sha(token)] = { uid, exp: now + SESSION_MS };
  writeData("sessions.json", sessions);
  res.setHeader("Set-Cookie",
    `dt_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${req.secure ? "; Secure" : ""}`);
}
function sessionOf(req) {
  const m = /(?:^|;\s*)dt_session=([a-f0-9]{64})/.exec(req.headers.cookie || "");
  if (!m) return null;
  const s = sessions[sha(m[1])];
  if (!s || s.exp < Date.now()) return null;
  const user = Object.values(users).find((u) => u.id === s.uid);
  return user ? { user, key: sha(m[1]) } : null;
}
function requireAuth(req, res, next) {
  const s = sessionOf(req);
  if (!s) return res.status(401).json({ error: "Please log in." });
  req.account = s.user;
  next();
}

function cleanStory(b) {
  if (!b || typeof b !== "object") return null;
  const id = String(b.id || "");
  if (!/^[\w-]{1,40}$/.test(id)) return null;
  if (!Array.isArray(b.scenes) || b.scenes.length > 8) return null;
  const str = (v, n) => String(v ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, n);
  const scenes = b.scenes.map((sc) => ({
    scene_title: str(sc && sc.scene_title, 120),
    paragraphs: (Array.isArray(sc && sc.paragraphs) ? sc.paragraphs : []).slice(0, 4).map((p) => String(p ?? "").slice(0, 1500)),
  }));
  const status = ["running", "complete", "failed"].includes(b.status) ? b.status : "failed";
  return {
    id, title: str(b.title, 100) || "Untitled", byline: str(b.byline, 120),
    genre: str(b.genre, 60), setting: str(b.setting, 60), hero: str(b.hero, 30), trait: str(b.trait, 60),
    createdAt: Number(b.createdAt) || Date.now(),
    expected: Math.min(8, Math.max(1, parseInt(b.expected) || scenes.length || 3)),
    status, complete: status === "complete", scenes,
  };
}

app.post("/api/auth/register", async (req, res) => {
  if (authLimited(req.ip)) return res.status(429).json({ error: "Too many attempts. Try again later." });
  const username = String((req.body || {}).username || "").trim();
  const password = String((req.body || {}).password || "");
  if (!USER_RE.test(username)) return res.status(400).json({ error: "Username: 3-20 letters, numbers or _" });
  if (password.length < 8 || password.length > 128) return res.status(400).json({ error: "Password must be 8-128 characters." });
  const key = username.toLowerCase();
  if (users[key]) return res.status(409).json({ error: "Username already taken." });
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = await hashPw(password, salt);
  if (users[key]) return res.status(409).json({ error: "Username already taken." });   // re-check after await
  const id = crypto.randomBytes(8).toString("hex");
  users[key] = { id, username, salt, hash };
  histories[id] = [];
  writeData("users.json", users);
  writeData("history.json", histories);
  startSession(req, res, id);
  res.json({ user: username });
});

app.post("/api/auth/login", async (req, res) => {
  if (authLimited(req.ip)) return res.status(429).json({ error: "Too many attempts. Try again later." });
  const username = String((req.body || {}).username || "").trim();
  const password = String((req.body || {}).password || "");
  const u = USER_RE.test(username) ? users[username.toLowerCase()] : null;
  const h = Buffer.from(await hashPw(password.slice(0, 128), u ? u.salt : DUMMY_SALT), "hex");   // same work for unknown users
  if (!u || !crypto.timingSafeEqual(h, Buffer.from(u.hash, "hex"))) {
    return res.status(401).json({ error: "Wrong username or password." });
  }
  startSession(req, res, u.id);
  res.json({ user: u.username });
});

app.post("/api/auth/logout", (req, res) => {
  const s = sessionOf(req);
  if (s) { delete sessions[s.key]; writeData("sessions.json", sessions); }
  res.setHeader("Set-Cookie", "dt_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
  res.json({ ok: true });
});

app.get("/api/auth/me", (req, res) => {
  const s = sessionOf(req);
  res.json({ user: s ? s.user.username : null });
});

app.use("/api/history", requireAuth);

app.get("/api/history", (req, res) => res.json({ stories: histories[req.account.id] || [] }));

app.put("/api/history/:id", (req, res) => {
  const story = cleanStory(req.body);
  if (!story || story.id !== req.params.id) return res.status(400).json({ error: "Invalid story." });
  const list = histories[req.account.id] || (histories[req.account.id] = []);
  const i = list.findIndex((s) => s.id === story.id);
  if (i < 0) list.unshift(story); else list[i] = story;
  if (list.length > MAX_STORIES) list.length = MAX_STORIES;
  writeData("history.json", histories);
  res.json({ ok: true });
});

app.delete("/api/history/:id", (req, res) => {
  histories[req.account.id] = (histories[req.account.id] || []).filter((s) => s.id !== req.params.id);
  writeData("history.json", histories);
  res.json({ ok: true });
});

app.delete("/api/history", (req, res) => {
  histories[req.account.id] = [];
  writeData("history.json", histories);
  res.json({ ok: true });
});

// ── Jobs: generation runs in the background, so the browser can change pages mid-story ──
const jobs = new Map();
setInterval(() => {
  const cut = Date.now() - 3 * 60 * 60000;   // keep jobs 3 hours so a story finished while you were away can still be collected
  for (const [id, j] of jobs) if (j.updated < cut) jobs.delete(id);
}, 60000).unref();

async function runJob(job, p) {
  const { system, user } = buildPrompts(p);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  const touch = () => { job.updated = Date.now(); };

  const feed = createSceneParser(
    (meta) => {
      // strip any trailing code-like token (contains a digit) the model slipped in
      job.title = meta.title.slice(0, 100).replace(/[\s\-–—:]*\b\w*\d\w*\b\s*$/, "").trim() || meta.title;
      job.byline = `A tale of ${p.hero}`;
      touch();
    },
    (scene) => {
      if (job.scenes.length >= p.numScenes) return;          // ignore extra scenes
      job.scenes.push({
        scene_number: job.scenes.length + 1,
        scene_title: String(scene.scene_title).slice(0, 120),
        paragraphs: scene.paragraphs.slice(0, 4).map((x) => x.slice(0, 1500)),
      });
      touch();
    }
  );

  try {
    let upstream, lastErr;
    for (const model of MODELS) {
      try {
        upstream = await openStream(
          {
            model,
            stream: true,
            max_tokens: 900 + p.numScenes * 650,
            temperature: 0.8,
            top_p: 0.95,
            reasoning: { enabled: false },
            messages: [
              { role: "system", content: system },
              { role: "user", content: user },
            ],
          },
          ctrl.signal
        );
        console.log("Using model:", model);
        break;
      } catch (e) {
        lastErr = e;
        if (ctrl.signal.aborted) throw e;
        console.error(`Model ${model} failed, trying next…`);
      }
    }
    if (!upstream) throw lastErr;
    await readSSE(upstream.body, feed);
    if (!job.scenes.length) job.error = "Model returned no scenes. Try again.";
  } catch (err) {
    console.error("Job error:", err.message);
    job.error = ctrl.signal.aborted
      ? "Generation timed out. Try fewer scenes."
      : err.safe ? err.message : "Story generation failed. Please try again.";
  }
  clearTimeout(timer);
  job.done = true;
  touch();
}

// ── POST /api/story → starts a job, returns { id } immediately ──
app.post("/api/story", (req, res) => {
  const b = req.body || {};
  const genre = clean(b.genre, 60);
  const setting = clean(b.setting, 60);
  const trait = clean(b.trait, 60);
  const hero = clean(b.hero, 30) || "Arjun";
  const numScenes = parseInt(b.numScenes);

  if (!GENRES.includes(genre) || !SETTINGS.includes(setting) || !TRAITS.includes(trait)) {
    return res.status(400).json({ error: "Please choose genre, setting and hero's quality." });
  }
  if (!HERO_RE.test(hero)) {
    return res.status(400).json({ error: "Hero's name can only use letters, numbers, spaces and . ' -" });
  }
  if (!Number.isInteger(numScenes) || numScenes < 3 || numScenes > 5) {
    return res.status(400).json({ error: "Number of scenes must be between 3 and 5." });
  }
  if (!process.env.OPENROUTER_API_KEY) {
    return res.status(500).json({ error: "OPENROUTER_API_KEY is not set." });
  }
  if (rateLimited(req.ip)) {
    return res.status(429).json({ error: "Too many stories. Wait a few minutes and try again." });
  }

  let running = 0;
  for (const j of jobs.values()) if (!j.done) running++;
  if (running >= MAX_RUNNING_JOBS || jobs.size >= MAX_JOBS) {
    return res.status(503).json({ error: "Server is busy. Please try again in a minute." });
  }

  const id = crypto.randomBytes(8).toString("hex");
  const params = { genre, setting, hero, trait, numScenes };
  const job = { params, title: null, byline: "", scenes: [], done: false, error: null, updated: Date.now() };
  jobs.set(id, job);
  runJob(job, params);
  res.json({ id });
});

// ── GET /api/story/:id?from=N → progress + scenes from index N ──
app.get("/api/story/:id", (req, res) => {
  if (pollLimited(req.ip)) return res.status(429).json({ error: "Too many requests." });
  if (!ID_RE.test(req.params.id)) return res.status(400).json({ error: "Invalid story id." });
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Story not found. The server may have restarted." });
  const from = Math.max(0, parseInt(req.query.from) || 0);
  res.json({
    params: job.params,
    expected: job.params.numScenes,
    title: job.title,
    byline: job.byline,
    scenes: job.scenes.slice(from),
    done: job.done,
    error: job.error,
  });
});

app.use((req, res) => res.status(404).type("text/plain").send("Not found"));

// ── Generic error handler: never leak stack traces ──
app.use((err, req, res, next) => {
  if (err && err.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid request body." });
  if (err && err.type === "entity.too.large") return res.status(413).json({ error: "Request too large." });
  console.error("Unhandled error:", err && err.message);
  if (res.headersSent) return res.end();
  res.status(500).json({ error: "Something went wrong." });
});
process.on("unhandledRejection", (e) => console.error("Unhandled rejection:", e && e.message));

app.listen(PORT, () => {
  console.log(`\nServer running at http://localhost:${PORT}  (models: ${MODELS.join(" → ")})`);
});