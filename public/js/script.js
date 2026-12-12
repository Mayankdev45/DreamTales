/* DreamTales — generate page: start the job, wait for scene 1, then open story.html */
const LOADING_MESSAGES = [
  "Planning the plot arc…", "Crafting scene one…",
  "Polishing every word…", "Almost ready — your story awaits…",
];
const $ = (id) => document.getElementById(id);
const genBtn = $("genBtn"), btnText = $("btnText"), errorBox = $("errorBox"),
  loadingBar = $("loadingBar"), loadingFill = $("loadingFill"), loadingMsg = $("loadingMsg");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

genBtn.addEventListener("click", generate);
// coming back with the Back button: reset the page
window.addEventListener("pageshow", (e) => { if (e.persisted) { setLoading(false); hideLoadingBar(); } });

async function generate() {
  const genre     = $("genre").value;
  const setting   = $("setting").value;
  const hero      = $("hero").value.trim() || "Arjun";
  const trait     = $("trait").value;
  const numScenes = parseInt($("numScenes").value);

  if (!genre || !setting || !trait || !numScenes) {
    return showError("Please choose a genre, setting, hero's quality and number of scenes.");
  }

  hideError();
  setLoading(true);
  showLoadingBar();
  let i = 0;
  loadingMsg.textContent = LOADING_MESSAGES[0];
  const timer = setInterval(() => {
    i = (i + 1) % LOADING_MESSAGES.length;
    loadingMsg.textContent = LOADING_MESSAGES[i];
  }, 2200);

  try {
    const r = await fetch("/api/story", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ genre, setting, hero, trait, numScenes }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || "Server error. Please try again.");

    // wait until the first scene exists, then jump to the story page
    for (;;) {
      await sleep(1000);
      const s = await fetch(`/api/story/${encodeURIComponent(d.id)}?from=0`);
      const j = await s.json().catch(() => ({}));
      if (!s.ok) throw new Error(j.error || "Lost the story. Please try again.");
      if (j.scenes.length) {
        clearInterval(timer);
        // save it now, so it keeps filling in even if you leave the story page
        const status = j.done ? (j.error ? "failed" : "complete") : "running";
        upsertStory({
          id: d.id, title: j.title || "Untitled", byline: j.byline || "",
          genre, setting, hero, trait, createdAt: Date.now(),
          expected: j.expected || numScenes, complete: status === "complete", status, scenes: j.scenes,
        });
        finishLoadingBar();
        location.href = `story.html?job=${encodeURIComponent(d.id)}`;
        return;
      }
      if (j.error) throw new Error(j.error);
      if (j.done) throw new Error("Model returned no scenes. Try again.");
    }
  } catch (err) {
    clearInterval(timer);
    hideLoadingBar();
    setLoading(false);
    showError(err.message);
  }
}

function setLoading(on) {
  genBtn.disabled = on;
  genBtn.classList.toggle("loading", on);
  btnText.innerHTML = on ? "Creating your story…" : "Generate my story &rarr;";
}
function showLoadingBar() {
  loadingBar.classList.add("visible"); loadingMsg.classList.add("visible");
  loadingFill.style.transition = "none"; loadingFill.style.width = "0%";
  requestAnimationFrame(() => requestAnimationFrame(() => {
    loadingFill.style.transition = "width 10s ease"; loadingFill.style.width = "85%";
  }));
}
function finishLoadingBar() { loadingFill.style.transition = "width 0.35s ease"; loadingFill.style.width = "100%"; }
function hideLoadingBar() {
  loadingBar.classList.remove("visible"); loadingMsg.classList.remove("visible");
  loadingFill.style.width = "0%";
}
function showError(msg) { errorBox.textContent = "Error: " + msg; errorBox.classList.add("visible"); }
function hideError() { errorBox.classList.remove("visible"); errorBox.textContent = ""; }
