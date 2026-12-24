/* Shared helpers: history storage (sessionStorage) + text utils */
const HISTORY_KEY = "dreamtales_history";

const SAFE_ID = /^[\w-]{1,40}$/;
function loadHistory() {
  try {
    const list = JSON.parse(sessionStorage.getItem(HISTORY_KEY));
    if (!Array.isArray(list)) return [];
    // drop anything malformed or tampered with in sessionStorage
    return list.filter((s) => s && typeof s.id === "string" && SAFE_ID.test(s.id)
      && typeof s.title === "string" && Array.isArray(s.scenes)
      && s.scenes.every((sc) => sc && Array.isArray(sc.paragraphs)))
      .map((s) => ({ ...s,
        status: ["running", "complete", "failed"].includes(s.status) ? s.status : (s.complete ? "complete" : "failed"),
        genre: String(s.genre || ""), setting: String(s.setting || ""),
        hero: String(s.hero || ""), expected: parseInt(s.expected) || s.scenes.length }));
  } catch { return []; }
}
function saveHistory(list) {
  try { sessionStorage.setItem(HISTORY_KEY, JSON.stringify(list)); } catch {}
}
function upsertStory(story) {
  const list = loadHistory();
  const i = list.findIndex((s) => s.id === story.id);
  if (i < 0) list.unshift(story); else list[i] = story;
  saveHistory(list);
  pushStory(story);
}
function deleteStory(id) {
  saveHistory(loadHistory().filter((s) => s.id !== id));
  if (DT.user) fetch(`/api/history/${encodeURIComponent(id)}`, { method: "DELETE", keepalive: true }).catch(() => {});
}
function clearHistory() {
  saveHistory([]);
  if (DT.user) fetch("/api/history", { method: "DELETE", keepalive: true }).catch(() => {});
}
function storyToText(s) {
  const body = s.scenes
    .map((sc, i) => `Scene ${i + 1}: ${sc.scene_title}\n\n${(sc.paragraphs || []).join("\n\n")}`)
    .join("\n\n");
  return `${s.title}\n${s.byline || ""}\n\n${body}`.trim();
}
function capitalize(str) { return str.charAt(0).toUpperCase() + str.slice(1); }
function escapeHTML(str) {
  return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/* ── Keep unfinished stories filling in, on any page ──
   The server keeps generating even when you leave the story page. Whenever a page that is
   not the story page is open, this fetches the scenes written so far and saves them. */
const _following = new Set();
const _sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function resumeRunning(onChange) {
  loadHistory().filter((s) => s.status === "running").forEach((s) => followInBackground(s.id, onChange));
}

async function followInBackground(id, onChange) {
  if (_following.has(id)) return;
  _following.add(id);
  const changed = () => { if (onChange) onChange(); };
  let fails = 0;
  try {
    for (;;) {
      const s = loadHistory().find((x) => x.id === id);
      if (!s || s.status !== "running") return;           // deleted, or finished elsewhere
      const from = s.scenes.length;
      let j;
      try {
        const r = await fetch(`/api/story/${encodeURIComponent(id)}?from=${from}`);
        j = await r.json().catch(() => ({}));
        if (!r.ok) { const e = new Error("bad"); e.status = r.status; throw e; }
        fails = 0;
      } catch (err) {
        if (err.status === 404) { s.status = "failed"; s.complete = false; upsertStory(s); return changed(); }
        if (++fails >= 5) return;                         // offline: stay "running", retry on next page load
        await _sleep(1500);
        continue;
      }
      const cur = loadHistory().find((x) => x.id === id);  // re-read: another tab may have added scenes
      if (!cur || cur.status !== "running") return;
      const add = j.scenes.slice(Math.max(0, cur.scenes.length - from));
      let touched = add.length > 0;
      cur.scenes.push(...add);
      if (j.done) {
        cur.status = j.error ? "failed" : "complete";
        cur.complete = !j.error;
        touched = true;
      }
      if (touched) { upsertStory(cur); changed(); }
      if (j.done) return;
      await _sleep(1000);
    }
  } finally {
    _following.delete(id);
  }
}

// ── Accounts (demo) ──
// Guest: history lives in sessionStorage (kept while the browser tab is open).
// Logged in: sessionStorage is a cache of the account's history stored on the server.
const DT = { user: null };

function pushStory(story) {
  if (!DT.user) return;
  fetch(`/api/history/${encodeURIComponent(story.id)}`, {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(story), keepalive: true,
  }).catch(() => {});
}

DT.ready = (async () => {
  try {
    const me = await (await fetch("/api/auth/me")).json();
    DT.user = me.user || null;
    if (DT.user) {
      const r = await fetch("/api/history");
      if (r.ok) {
        const server = (await r.json()).stories || [];
        const ids = new Set(server.map((s) => s.id));
        const adopt = sessionStorage.getItem("dt_adopt") === "1";   // just logged in: keep guest stories
        sessionStorage.removeItem("dt_adopt");
        const local = loadHistory();                                 // made in this tab
        saveHistory(server);
        for (const s of local) {
          // not on the server yet: made as guest, or still being written
          if (!ids.has(s.id) && (adopt || s.status === "running")) upsertStory(s);
        }
      }
    }
  } catch {}
})();

// story.html and account.html run their own loops; every other page resumes silently
DT.ready.then(() => {
  const page = location.pathname.split("/").pop();
  if (page !== "story.html" && page !== "account.html") resumeRunning();
});

// About page: enable the APK button only if public/downloads/DreamTales.apk exists
DT.ready.then(async () => {
  const btn = document.getElementById("apkBtn");
  if (!btn) return;
  try {
    const r = await fetch(btn.getAttribute("href"), { method: "HEAD" });
    if (r.ok) return;
  } catch {}
  btn.removeAttribute("href");
  btn.classList.add("disabled");
  btn.textContent = "Android app coming soon";
});
