/* DreamTales — story page: streams scenes (or opens a saved story via ?id=) */
const LOADING_MESSAGES = [
  "Planning the plot arc…", "Crafting scene one…",
  "Polishing every word…", "Almost ready — your story awaits…",
];

let story = null;      // {id,title,byline,genre,setting,hero,trait,createdAt,expected,complete,scenes[]}
let scenes = [];
let current = 0, expected = 0, done = false, failed = false;

const $ = (id) => document.getElementById(id);
const errorBox = $("errorBox"), loadingBar = $("loadingBar"), loadingFill = $("loadingFill"),
  loadingMsg = $("loadingMsg"), storyPage = $("storyPage"), storyEnd = $("storyEnd"),
  endCaption = $("endCaption"), container = $("scenesContainer"),
  prevBtn = $("prevBtn"), nextBtn = $("nextBtn"), pagerStatus = $("pagerStatus");

prevBtn.addEventListener("click", () => { if (current > 0) renderPage(current - 1, true); });
nextBtn.addEventListener("click", () => {
  nextBtn.classList.remove("ready");
  if (current < scenes.length - 1) renderPage(current + 1, true);
});
$("copyBtn").addEventListener("click", copyStory);

document.addEventListener("keydown", (e) => {
  if (!storyPage.classList.contains("visible")) return;
  if (e.key === "ArrowLeft" && !prevBtn.disabled) prevBtn.click();
  if (e.key === "ArrowRight" && !nextBtn.disabled && !nextBtn.hidden) nextBtn.click();
});

// ── Entry ──
const qs = new URLSearchParams(location.search);
const rawJob = qs.get("job"), rawView = qs.get("id");
const jobId = rawJob && /^[a-f0-9]{16}$/.test(rawJob) ? rawJob : null;   // server job ids
const viewId = rawView && SAFE_ID.test(rawView) ? rawView : null;       // saved story ids
const badLink = (rawJob && !jobId) || (rawView && !viewId);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

DT.ready.then(() => {
  if (badLink) showError("Invalid story link.");
  else if (jobId) openJob(jobId);
  else {
    const list = loadHistory();
    const s = viewId ? list.find((x) => x.id === viewId) : list[0];   // plain story.html = latest story
    if (s) (s.status === "running" ? openJob(s.id) : openSaved(s));
    else if (viewId) showError("Story not found.");
    else location.replace("index.html");
  }
});

function showStory() {
  setHeader();
  storyPage.classList.add("visible");
  renderPage(0, false);
}

// ── Open a saved story (from History) ──
function openSaved(s) {
  story = s; scenes = s.scenes; expected = s.expected;
  done = s.status === "complete"; failed = !done;
  showStory();
}

// ── Follow a running job (server writes it in the background) ──
async function openJob(id) {
  const saved = loadHistory().find((x) => x.id === id);
  if (saved && saved.status !== "running") return openSaved(saved);       // reload after it finished
  if (saved) { story = saved; scenes = saved.scenes; expected = saved.expected; showStory(); }
  else { showLoadingBar(); loadingMsg.textContent = LOADING_MESSAGES[1]; }

  let fails = 0;
  for (;;) {
    let j;
    try {
      const r = await fetch(`/api/story/${encodeURIComponent(id)}?from=${scenes.length}`);
      j = await r.json().catch(() => ({}));
      if (!r.ok) { const e = new Error(j.error || "Server error."); e.status = r.status; throw e; }
      fails = 0;
    } catch (err) {
      if (err.status === 404 || ++fails >= 5) {
        if (err.status === 404 && story) { story.status = "failed"; story.complete = false; upsertStory(story); }
        showError(err.message || "Connection lost.");
        if (scenes.length) { failed = true; updatePager(); }
        return hideLoadingBar();
      }
      await sleep(1500);
      continue;
    }

    if (!story && (j.title || j.scenes.length)) {
      expected = j.expected;
      story = {
        id, title: j.title || "Untitled", byline: j.byline || "",
        genre: j.params.genre, setting: j.params.setting, hero: j.params.hero, trait: j.params.trait,
        createdAt: Date.now(), expected, complete: false, status: "running", scenes: [],
      };
      scenes = story.scenes;
    }
    for (const sc of j.scenes) {
      const waiting = scenes.length > 0 && current === scenes.length - 1;
      scenes.push(sc);
      upsertStory(story);                         // saved to history as it arrives
      if (scenes.length === 1) { hideLoadingBar(); showStory(); }
      else { updatePager(); if (waiting) nextBtn.classList.add("ready"); }
    }

    if (j.done) {
      if (j.error) {
        showError(j.error);
        if (scenes.length) { failed = true; story.status = "failed"; story.complete = false; upsertStory(story); }
      } else { done = true; story.complete = true; story.status = "complete"; upsertStory(story); }
      hideLoadingBar();
      if (scenes.length) updatePager();
      return;
    }
    await sleep(1000);
  }
}

// ── Rendering ──
function setHeader() {
  $("storyGenreTag").textContent = capitalize(story.genre) + " · " + capitalize(story.setting);
  $("storyMainTitle").textContent = story.title;
  $("storyByline").textContent = story.byline || "";
  document.title = story.title + " — DreamTales";
}

function renderPage(i, scroll) {
  current = i;
  const sc = scenes[i];
  const paras = sc.paragraphs || [];
  container.innerHTML = `
    <div class="scene">
      <div class="scene-number"></div>
      <div class="scene-title">${escapeHTML(sc.scene_title)}</div>
      <div class="scene-text">${paras.map((p) => `<p>${escapeHTML(p)}</p>`).join("")}</div>
    </div>`;
  const el = container.firstElementChild;
  requestAnimationFrame(() => el.classList.add("revealed"));
  updatePager();
  if (scroll) container.scrollIntoView({ behavior: "smooth", block: "start" });
}

function updatePager() {
  const n = scenes.length, finished = done || failed;
  const total = finished ? n : expected;
  const last = current === n - 1;

  const label = container.querySelector(".scene-number");
  if (label) label.textContent = `Scene ${current + 1} of ${total}`;
  pagerStatus.textContent = `Page ${current + 1} of ${total}`;
  prevBtn.disabled = current === 0;

  nextBtn.classList.remove("waiting");
  if (!last) {
    nextBtn.hidden = false; nextBtn.disabled = false; nextBtn.textContent = "Next scene →";
  } else if (!finished) {
    nextBtn.hidden = false; nextBtn.disabled = true;
    nextBtn.classList.add("waiting"); nextBtn.textContent = `Writing scene ${n + 1}…`;
  } else {
    nextBtn.hidden = true;
  }
  endCaption.textContent = failed
    ? "The story stopped early — try again for the full tale."
    : "The end of this tale — but never of stories.";
  storyEnd.classList.toggle("visible", finished && last);
}

// ── UI helpers ──
function showLoadingBar() {
  loadingBar.classList.add("visible"); loadingMsg.classList.add("visible");
  loadingFill.style.transition = "none"; loadingFill.style.width = "0%";
  requestAnimationFrame(() => requestAnimationFrame(() => {
    loadingFill.style.transition = "width 10s ease"; loadingFill.style.width = "85%";
  }));
}
function finishLoadingBar() {
  loadingFill.style.transition = "width 0.35s ease"; loadingFill.style.width = "100%";
}
function hideLoadingBar() {
  loadingBar.classList.remove("visible"); loadingMsg.classList.remove("visible");
  loadingFill.style.width = "0%";
}
function showError(msg) {
  $("errorText").textContent = "Error: " + msg;
  errorBox.classList.add("visible");
  if (!story || !scenes.length) hideLoadingBar();
}

function copyStory() {
  if (!story) return;
  navigator.clipboard.writeText(storyToText(story))
    .then(() => {
      const btn = $("copyBtn");
      btn.textContent = "Copied!";
      setTimeout(() => (btn.textContent = "Copy full story"), 2200);
    })
    .catch(() => alert("Copy failed — please copy manually."));
}
