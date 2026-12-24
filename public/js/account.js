/* DreamTales — history page: list saved stories, read, delete, download PDF */
const listEl = document.getElementById("historyList");
DT.ready.then(() => {
  showPanel();
  render();
  resumeRunning(render);   // keep unfinished stories filling in, and refresh this list
  const note = document.getElementById("historyNote");
  note.textContent = DT.user
    ? `Signed in as ${DT.user}. Your history is saved to your account.`
    : "Guest mode: history is kept only while this browser tab is open. Log in or create an account to keep it.";
});

document.getElementById("clearAllBtn").addEventListener("click", () => {
  const n = loadHistory().length;
  if (n && confirm(`Delete all ${n} saved ${n === 1 ? "story" : "stories"}? This cannot be undone.`)) {
    clearHistory();
    render();
  }
});

function render() {
  const items = loadHistory();
  document.getElementById("historyToolbar").hidden = !items.length;
  if (!items.length) {
    listEl.innerHTML = `<div class="history-empty">No stories yet.
      <a href="index.html">Write your first story &rarr;</a></div>`;
    return;
  }
  listEl.innerHTML = items.map((s) => `
    <article class="history-card" data-id="${escapeHTML(s.id)}">
      <div class="history-info">
        <div class="history-title">${escapeHTML(s.title)}
          ${s.status === "running" ? '<span class="history-badge live">Writing…</span>' : s.status === "failed" ? '<span class="history-badge">Incomplete</span>' : ""}</div>
        <div class="history-meta">${escapeHTML(capitalize(s.genre))} · ${escapeHTML(capitalize(s.setting))}
          · Hero: ${escapeHTML(s.hero)} · ${s.scenes.length}${s.status === "running" ? " of " + s.expected : ""} scene${s.scenes.length === 1 && s.status !== "running" ? "" : "s"}
          · ${new Date(s.createdAt).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}</div>
      </div>
      <div class="history-actions">
        <a class="end-btn" href="story.html?id=${encodeURIComponent(s.id)}">Read</a>
        <button class="end-btn primary" data-act="pdf"${s.status === "running" ? ' disabled title="Available when the story is finished"' : ""}>Download PDF</button>
        <button class="end-btn" data-act="del">Delete</button>
      </div>
    </article>`).join("");
}

listEl.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const id = btn.closest(".history-card").dataset.id;
  const s = loadHistory().find((x) => x.id === id);
  if (!s) return;
  if (btn.dataset.act === "pdf") {
    try { downloadPDF(s); } catch (err) { console.error(err); alert("PDF failed: " + err.message); }
  }
  else if (confirm(`Delete "${s.title}"?`)) {
    deleteStory(id);
    render();
  }
});

// jsPDF's built-in fonts only cover Latin text, so drop anything else
const latin = (t) => String(t).replace(/[^\u0020-\u00ff\u2013\u2014\u2018-\u201d\u2026]/g, "");

function downloadPDF(s) {
  if (!window.jspdf) return alert("PDF library failed to load. Check your internet connection.");
  const doc = new window.jspdf.jsPDF({ unit: "pt", format: "a4" });
  const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight();
  const M = 60, maxW = W - M * 2;
  let y = M;

  const write = (text, size, style, lh, gap, color) => {
    doc.setFont("times", style); doc.setFontSize(size); const c = color || [20, 20, 20]; doc.setTextColor(c[0], c[1], c[2]);
    for (const line of doc.splitTextToSize(latin(text), maxW)) {
      if (y + lh > H - M) { doc.addPage(); y = M; }
      doc.text(line, M, y); y += lh;
    }
    y += gap;
  };

  write(`${capitalize(s.genre)} · ${capitalize(s.setting)}`.toUpperCase(), 9, "normal", 14, 8, [184, 131, 42]);
  write(s.title, 28, "bold", 34, 6);
  write(s.byline || "", 12, "italic", 16, 28, [100, 100, 100]);

  s.scenes.forEach((sc, i) => {
    if (y + 90 > H - M) { doc.addPage(); y = M; }
    write(`SCENE ${i + 1}`, 9, "normal", 14, 4, [184, 131, 42]);
    write(sc.scene_title, 17, "bold", 22, 10);
    (sc.paragraphs || []).forEach((p) => write(p, 12, "normal", 18, 10));
    y += 14;
  });

  const pages = doc.getNumberOfPages();
  for (let p = 1; p <= pages; p++) {
    doc.setPage(p); doc.setFont("times", "italic"); doc.setFontSize(9); doc.setTextColor(130, 130, 130);
    doc.text(`DreamTales · ${p} / ${pages}`, W / 2, H - 28, { align: "center" });
  }

  const name = latin(s.title).trim().replace(/[^\w]+/g, "_").replace(/^_|_$/g, "") || "story";
  doc.save(`${name}.pdf`);
}

// ── Login / register / logout (top of the page) ──
const authErr = document.getElementById("errorBox");
function showPanel() {
  document.getElementById("guestPanel").hidden = !!DT.user;
  document.getElementById("userPanel").hidden = !DT.user;
  if (DT.user) document.getElementById("userName").textContent = DT.user;
}
function fail(msg) { authErr.textContent = "Error: " + msg; authErr.classList.add("visible"); }

async function submitAuth(kind) {
  const username = document.getElementById("username").value.trim();
  const password = document.getElementById("password").value;
  authErr.classList.remove("visible");
  if (!username || !password) return fail("Enter a username and password.");
  const btns = [document.getElementById("loginBtn"), document.getElementById("registerBtn")];
  btns.forEach((b) => (b.disabled = true));
  try {
    const r = await fetch(`/api/auth/${kind}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || "Something went wrong.");
    sessionStorage.setItem("dt_adopt", "1");   // move this tab's guest stories into the account
    location.reload();
  } catch (err) {
    fail(err.message);
    btns.forEach((b) => (b.disabled = false));
  }
}
document.getElementById("authForm").addEventListener("submit", (e) => { e.preventDefault(); submitAuth("login"); });
document.getElementById("registerBtn").addEventListener("click", () => submitAuth("register"));
document.getElementById("logoutBtn").addEventListener("click", async () => {
  try { await fetch("/api/auth/logout", { method: "POST" }); } catch {}
  sessionStorage.removeItem(HISTORY_KEY);
  location.reload();
});
