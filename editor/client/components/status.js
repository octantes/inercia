// status is the logic of the status component: the project's health and its git history on the board
// owns the status line, the uncommitted list and the commit form

// CONTRACT: mount({ root, host, emit, signal }) -> void

// INVARIANTS
// the line reads, in order of weight: offline, conflicts, unsaved edits or board, saving, saved
// the commit button is live only with a message and something to commit
// committing flushes every queued write first
// a commit emits { hash, message } out of the component, so a board can wire it onward
// history refreshes on every saved or outside change, at most once per second
// a history the server cannot give is expected: the last one stays

import { session } from "editor/session.js";
import { board } from "editor/board.js";

// a short relative time
const ago = (t) => {
  const s = Math.round((Date.now() - t) / 1000);
  return s < 5 ? "just now" : s < 60 ? s + "s ago" : s < 3600 ? Math.round(s / 60) + "m ago" : Math.round(s / 3600) + "h ago";
};

// wire the component's shadow
export function mount({ root, host, emit, signal }) {
  // one of the shadow's marked parts
  const $ = (k) => root.querySelector(`[data-x-${k}]`);
  const dot = $("dot"), line = $("line"), error = $("error"), changes = $("changes"), commits = $("commits"), message = $("message"), button = $("commit");

  let files = { online: false }, canvas = board.state(), history = { git: false, commits: [], changes: [] }, refreshing = 0;

  // draw the status line
  const paint = () => {
    const conflicts = files.conflicts?.length ?? 0;
    const [look, text] =
      !files.online ? ["bad", `offline - ${files.pending} edits kept locally`] :
      conflicts ? ["bad", `${conflicts} conflict${conflicts > 1 ? "s" : ""}, your copies kept in .inercia/conflicts`] :
      files.flushing || canvas.saving ? ["busy", "saving"] :
      files.pending || canvas.dirty ? ["busy", "unsaved"] :
      ["ok", canvas.savedAt || files.lastSaved ? "saved " + ago(Math.max(canvas.savedAt, files.lastSaved)) : "up to date"];
    dot.className = "dot " + look;
    line.textContent = text;

    const err = files.error || canvas.error;
    error.hidden = !err;
    error.textContent = err ?? "";

    changes.replaceChildren(...history.changes.map((c) => Object.assign(document.createElement("li"), { textContent: `${c.state.padEnd(2)} ${c.path}` })));
    commits.replaceChildren(...(history.git ? history.commits.slice(0, 8)
      : []).map((c) => Object.assign(document.createElement("li"), { textContent: `${c.hash.slice(0, 7)} ${c.subject}`, title: new Date(c.t).toLocaleString() })));

    if (!history.git) commits.replaceChildren(Object.assign(document.createElement("li"), { textContent: "not a git repository" }));

    button.disabled = !history.git || !message.value.trim() || (!history.changes.length && !files.pending && !canvas.dirty);
  };

  // reload git state, throttled
  const refresh = () => {
    if (refreshing) return;
    refreshing = setTimeout(async () => {
      refreshing = 0;
      try { history = await session.history(); } catch {}
      paint();
    }, 1000);
  };

  const offs = [
    session.onStatus((s) => { files = s; paint(); }),
    board.onState((s) => { const saved = s.savedAt !== canvas.savedAt; canvas = s; paint(); if (saved) refresh(); }),
    session.on("change", refresh),
    session.on("hello", refresh),
  ];
  signal.addEventListener("abort", () => { offs.forEach((off) => off()); clearTimeout(refreshing); });

  const tick = setInterval(paint, 10000);
  signal.addEventListener("abort", () => clearInterval(tick));

  message.addEventListener("input", paint, { signal });
  message.addEventListener("keydown", (e) => { if (e.key === "Enter") button.click(); e.stopPropagation(); }, { signal });
  button.addEventListener("click", async () => {
    const text = message.value.trim();
    if (!text) return;

    button.disabled = true;

    try {
      await session.flush();
      await board.saveNow();
      const { hash } = await session.commit(text);
      message.value = "";
      emit({ hash, message: text });
      session.clearConflicts();
    } catch (e) {
      error.hidden = false;
      error.textContent = e.message;
    }

    history = await session.history().catch(() => history);

    paint();
  }, { signal });
  session.history().then((h) => { history = h; paint(); }, () => {});
}