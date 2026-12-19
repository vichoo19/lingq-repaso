/* LingQ Repaso — phone study app.
 * Loads a study pack exported by the PC app (paquete_repaso.json, via Google Drive),
 * runs the same SM-2 reviews locally and saves the results as a file for the PC to import.
 * Everything is stored in this browser (localStorage; word audio in IndexedDB); there is no server.
 * Word audio comes from the PC (same neural voice as the reader), the iPhone voice is only a fallback.
 */
"use strict";

const LS = {
  pack: "lq_pack",
  reviews: "lq_reviews", // all reviews done on the phone not yet confirmed as imported
  sessions: "lq_sessions",
  saved: "lq_saved_ids", // ids already written to a results file
  settings: "lq_settings",
};

const state = {
  pack: null,
  cards: new Map(), // word -> card (pack state + local reviews replayed)
  reviews: [],
  sessions: [],
  savedIds: new Set(),
  settings: { voice: "", rate: 1, pcVoice: true },
  study: null,
};

// ---------------------------------------------------------------- utils

const $ = (id) => document.getElementById(id);

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function normalizeWord(t) {
  return String(t || "").trim().replace(/’/g, "'").replace(/^[-']+|[-']+$/g, "").toLowerCase();
}

function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function localDay(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function fmtDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return d.toLocaleString("es", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function toast(msg, ms = 2600) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add("hidden"), ms);
}

function loadJSON(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v ? JSON.parse(v) : fallback;
  } catch {
    return fallback;
  }
}

function saveJSON(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

// ---------------------------------------------------------------- SM-2 (same as app/database.py)

// Python's round(x, nd): exact decimal value of the double, ties to even.
// Math.round would differ on cases like 5.85 and the phone would disagree with the PC.
function pyRound(x, nd) {
  const neg = x < 0;
  const [ip, fp] = Math.abs(x).toFixed(40).split(".");
  const rest = fp.slice(nd);
  let n = BigInt(ip + fp.slice(0, nd));
  const half = "5" + "0".repeat(rest.length - 1);
  if (rest > half || (rest === half && n % 2n === 1n)) n += 1n;
  const str = n.toString().padStart(nd + 1, "0");
  const val = Number(nd ? `${str.slice(0, str.length - nd)}.${str.slice(str.length - nd)}` : str);
  return neg ? -val : val;
}

function applySm2(card, grade, reviewedAt) {
  const qualityMap = { 0: 1, 1: 3, 2: 4, 3: 5 };
  const q = qualityMap[grade] ?? 4;
  let ef = card.ease_factor + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02));
  ef = Math.max(1.3, pyRound(ef, 2));
  const status = card.status;
  let interval;
  let reps;
  let newStatus;
  const r1 = (x) => pyRound(x, 1);

  if (q < 3) {
    reps = 0;
    interval = 0;
    newStatus = 1;
  } else {
    if (card.repetitions === 0) interval = 1;
    else if (card.repetitions === 1) interval = 6;
    else interval = r1(card.interval_days * ef);
    if (grade === 1) interval = Math.max(1, r1(interval * 0.75));
    else if (grade === 3) interval = Math.max(2, r1(interval * 1.3));
    reps = card.repetitions + 1;
    if (status <= 0) newStatus = 1;
    else if (grade === 3 && status < 5) newStatus = Math.min(5, status + 1);
    else if (status < 4) newStatus = status + 1;
    else if (reps >= 4 && interval >= 14) newStatus = 5;
    else newStatus = status;
  }
  const hours = interval === 0 ? 4 : Math.trunc(interval * 24);
  const next = new Date(new Date(reviewedAt).getTime() + hours * 3600 * 1000);
  return {
    ...card,
    status: newStatus,
    ease_factor: ef,
    interval_days: interval,
    repetitions: reps,
    next_review_at: next.toISOString(),
    last_reviewed_at: reviewedAt,
  };
}

// ---------------------------------------------------------------- pack & local state

function rebuildCards() {
  state.cards = new Map();
  if (!state.pack) return;
  for (const c of state.pack.cards || []) {
    state.cards.set(c.word, { ...c });
  }
  // Replay reviews made on the phone that the PC has not imported yet
  const sorted = [...state.reviews].sort((a, b) => a.reviewed_at.localeCompare(b.reviewed_at));
  for (const r of sorted) {
    const c = state.cards.get(r.word);
    if (c) state.cards.set(r.word, applySm2(c, r.grade, r.reviewed_at));
  }
}

function persist() {
  saveJSON(LS.reviews, state.reviews);
  saveJSON(LS.sessions, state.sessions);
  saveJSON(LS.saved, [...state.savedIds]);
}

function loadState() {
  state.pack = loadJSON(LS.pack, null);
  state.reviews = loadJSON(LS.reviews, []);
  state.sessions = loadJSON(LS.sessions, []);
  state.savedIds = new Set(loadJSON(LS.saved, []));
  state.settings = { ...state.settings, ...loadJSON(LS.settings, {}) };
  rebuildCards();
}

function applyNewPack(pack) {
  if (!pack || pack.type !== "lingq-study-pack" || !Array.isArray(pack.cards)) {
    throw new Error("Este archivo no es un paquete de repaso de LingQ.");
  }
  if (state.pack && pack.exported_at < state.pack.exported_at) {
    if (!confirm("Este paquete es más antiguo que el que ya tienes cargado. ¿Cargarlo igual?")) return false;
  }
  // Reviews the PC already imported are now part of the pack: drop them locally
  const imported = new Set(pack.imported_ids || []);
  const before = state.reviews.length;
  state.reviews = state.reviews.filter((r) => !imported.has(r.id));
  state.sessions = state.sessions.filter((s) => !imported.has(s.id));
  state.savedIds = new Set([...state.savedIds].filter((id) => !imported.has(id)));
  state.pack = pack;
  saveJSON(LS.pack, pack);
  persist();
  rebuildCards();
  const confirmed = before - state.reviews.length;
  toast(
    `Paquete cargado: ${pack.cards.length} palabras` +
      (confirmed ? ` · ${confirmed} repasos ya importados en el PC` : "")
  );
  return true;
}

function unsavedReviews() {
  return state.reviews.filter((r) => !state.savedIds.has(r.id));
}

// ---------------------------------------------------------------- header / sync UI

function renderHeader() {
  const info = $("pack-info");
  if (!state.pack) {
    info.innerHTML = `<strong>Sin paquete cargado.</strong> Toca <em>Cargar paquete</em> y elige
      <code>paquete_repaso.json</code> en Google Drive → <em>LingQ Repaso</em>.`;
  } else {
    const learning = [...state.cards.values()].filter((c) => c.status >= 1 && c.status <= 4).length;
    info.innerHTML = `Paquete del <strong>${escapeHtml(fmtDate(state.pack.exported_at))}</strong> · ${learning} LingQs`;
  }
  const unsaved = unsavedReviews().length;
  const badge = $("pending-badge");
  badge.textContent = String(unsaved);
  badge.classList.toggle("hidden", unsaved === 0);

  const waiting = state.reviews.length - unsaved;
  const note = $("sync-note");
  if (unsaved) {
    note.textContent = `${unsaved} repaso(s) sin guardar. Guárdalos en Drive para que el PC los importe.`;
  } else if (waiting) {
    note.textContent = `${waiting} repaso(s) guardados; se confirmarán al cargar el próximo paquete del PC.`;
  } else {
    note.textContent = "";
  }

  const sel = $("sel-book");
  const cur = sel.value;
  sel.innerHTML =
    `<option value="">Todos los libros</option>` +
    (state.pack?.books || []).map((b) => `<option value="${b.id}">${escapeHtml(b.title)}</option>`).join("");
  sel.value = cur;

  const due = queue("due", null, 9999, false).length;
  $("study-hint").textContent = state.pack ? `${due} palabra(s) pendientes de repaso hoy.` : "";
}

async function saveResults() {
  const unsaved = unsavedReviews();
  const unsavedSessions = state.sessions.filter((s) => !state.savedIds.has(s.id));
  if (!state.reviews.length && !state.sessions.length) {
    toast("No hay repasos nuevos para guardar.");
    return;
  }
  // Include everything not confirmed yet (the PC ignores ids it already has)
  const payload = {
    type: "lingq-study-results",
    version: 1,
    created_at: new Date().toISOString(),
    device: navigator.userAgent.includes("iPhone") ? "iPhone" : "móvil",
    pack_export_id: state.pack?.export_id || null,
    reviews: state.reviews,
    sessions: state.sessions,
  };
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  const name = `resultados_${localDay(d)}_${p(d.getHours())}-${p(d.getMinutes())}.json`;
  const blob = new Blob([JSON.stringify(payload)], { type: "application/json" });
  const file = new File([blob], name, { type: "application/json" });

  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      // Files only: a title makes iOS "Save to Files" also write a stray "<name>.txt"
      await navigator.share({ files: [file] });
    } else {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    }
  } catch (err) {
    if (err && err.name === "AbortError") {
      toast("Guardado cancelado.");
      return;
    }
    toast(`No se pudo compartir: ${err.message || err}`);
    return;
  }
  for (const r of unsaved) state.savedIds.add(r.id);
  for (const s of unsavedSessions) state.savedIds.add(s.id);
  persist();
  renderHeader();
  toast("Resultados listos. Guárdalos en Drive → LingQ Repaso.");
}

// ---------------------------------------------------------------- voice (iPhone built-in)

let voices = [];

// ---------------------------------------------------------------- PC word audio (IndexedDB)

const AUDIO_DB = "lq_audio";
const audioUrls = new Map(); // word -> blob: URL
let audioVoice = "";

function openAudioDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(AUDIO_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("words");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

function setAudioUrls(entries) {
  audioUrls.forEach((u) => URL.revokeObjectURL(u));
  audioUrls.clear();
  for (const [word, blob] of entries) {
    if (blob instanceof Blob) audioUrls.set(word, URL.createObjectURL(blob));
  }
}

async function loadAudio() {
  try {
    const db = await openAudioDb();
    const tx = db.transaction("words");
    const store = tx.objectStore("words");
    const keysReq = store.getAllKeys();
    const valsReq = store.getAll();
    await idbDone(tx);
    const keys = keysReq.result;
    const vals = valsReq.result;
    audioVoice = state.settings.audioVoice || "";
    setAudioUrls(keys.map((k, i) => [k, vals[i]]));
  } catch {
    // no IndexedDB (private mode): the iPhone voice is used
  }
}

// Replace the stored audio with the pack's {word: base64 mp3}
async function storeAudio(audio, voice) {
  const entries = Object.entries(audio).map(([word, b64]) => {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return [word, new Blob([bytes], { type: "audio/mpeg" })];
  });
  const db = await openAudioDb();
  const tx = db.transaction("words", "readwrite");
  const store = tx.objectStore("words");
  store.clear();
  entries.forEach(([word, blob]) => store.put(blob, word));
  await idbDone(tx);
  setAudioUrls(entries);
  audioVoice = voice || "";
  state.settings.audioVoice = audioVoice;
  saveJSON(LS.settings, state.settings);
}

// One element for every clip: once a tap has played it, iOS lets it play again later
// (e.g. the next card after a timeout)
const player = new Audio();
player.preload = "auto";

function playPcAudio(key) {
  const url = state.settings.pcVoice !== false && audioUrls.get(key);
  if (!url) return false;
  if ("speechSynthesis" in window) speechSynthesis.cancel();
  player.pause();
  player.src = url;
  const rate = Number(state.settings.rate) || 1;
  player.defaultPlaybackRate = rate;
  player.playbackRate = rate;
  player.preservesPitch = true;
  player.play().catch(() => {});
  return true;
}

function pcVoiceName() {
  // "en-US-AriaNeural" -> "Aria (en-US)"
  const m = /^([a-z]{2}-[A-Z]{2})-(.+?)(Multilingual)?Neural$/.exec(audioVoice || "");
  return m ? `${m[2]} (${m[1]})` : audioVoice;
}

function voiceScore(v) {
  const id = `${v.name} ${v.voiceURI}`.toLowerCase();
  let s = 0;
  if (v.lang === "en-US") s += 30;
  else if (v.lang.startsWith("en")) s += 20;
  if (id.includes("premium")) s += 20;
  if (id.includes("enhanced") || id.includes("mejorada")) s += 10;
  if (v.localService) s += 2;
  return s;
}

function loadVoices() {
  voices = (speechSynthesis.getVoices() || []).filter((v) => v.lang && v.lang.startsWith("en"));
  voices.sort((a, b) => voiceScore(b) - voiceScore(a) || a.name.localeCompare(b.name));
  const sel = $("sel-voice");
  sel.innerHTML = voices.length
    ? voices.map((v) => `<option value="${escapeHtml(v.voiceURI)}">${escapeHtml(v.name)} (${v.lang})</option>`).join("")
    : `<option value="">Voz predeterminada</option>`;
  if (state.settings.voice && voices.some((v) => v.voiceURI === state.settings.voice)) {
    sel.value = state.settings.voice;
  }
}

function speak(text, key) {
  if (key && playPcAudio(key)) return;
  if (!("speechSynthesis" in window) || !text) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  const v = voices.find((x) => x.voiceURI === state.settings.voice) || voices[0];
  if (v) u.voice = v;
  u.lang = v?.lang || "en-US";
  u.rate = Number(state.settings.rate) || 1;
  speechSynthesis.speak(u);
}

// ---------------------------------------------------------------- study

function queue(scope, bookId, limit = 20, withFallback = true) {
  const now = new Date().toISOString();
  let list = [...state.cards.values()].filter((c) => c.status >= 1 && c.status <= 4 && c.translation);
  if (bookId) list = list.filter((c) => String(c.book_id) === String(bookId));
  let picked = list;
  if (scope === "due") picked = list.filter((c) => !c.next_review_at || c.next_review_at <= now);
  else if (scope === "hard") picked = list.filter((c) => c.status <= 2);
  picked.sort(
    (a, b) =>
      String(a.next_review_at || a.created_at).localeCompare(String(b.next_review_at || b.created_at)) ||
      a.status - b.status
  );
  if (!picked.length && scope === "due" && withFallback) {
    picked = [...list].sort((a, b) => a.status - b.status || String(b.updated_at).localeCompare(String(a.updated_at)));
  }
  return picked.slice(0, limit);
}

function choicesFor(card) {
  const correct = card.translation.trim();
  const pool = (state.pack?.distractor_pool || []).filter((d) => d.toLowerCase() !== correct.toLowerCase());
  return shuffle([correct, ...shuffle(pool).slice(0, 3)]);
}

function startStudy() {
  if (!state.pack) {
    toast("Primero carga el paquete desde Google Drive.");
    return;
  }
  const mode = $("sel-mode").value;
  const scope = $("sel-scope").value;
  const bookId = $("sel-book").value || null;
  let cards = queue(scope, bookId, 20);
  if (mode === "cloze") {
    const withCtx = cards.filter((c) => c.context_sentence && c.context_sentence.toLowerCase().includes(c.word));
    if (withCtx.length) cards = withCtx;
  }
  if (!cards.length) {
    toast("No hay LingQs para repasar con este filtro.");
    return;
  }
  state.study = { mode, bookId, cards, idx: 0, correct: 0, startedAt: Date.now(), revealed: false };
  $("study-setup").classList.add("hidden");
  $("arena").classList.remove("hidden");
  renderCard(); // runs inside the tap, so iOS allows the first spoken word
}

function recordReview(card, grade) {
  const reviewedAt = new Date().toISOString();
  const review = { id: uuid(), word: card.word, grade, mode: state.study.mode, reviewed_at: reviewedAt, day: localDay() };
  state.reviews.push(review);
  state.cards.set(card.word, applySm2(state.cards.get(card.word) || card, grade, reviewedAt));
  persist();
  renderHeader();
}

function next(delay = 0) {
  setTimeout(() => {
    state.study.idx++;
    renderCard();
  }, delay);
}

function renderCard() {
  const st = state.study;
  const arena = $("arena");
  if (st.idx >= st.cards.length) return finishStudy();
  const card = st.cards[st.idx];
  st.revealed = false;
  const pct = Math.round((st.idx / st.cards.length) * 100);
  const word = card.display_word || card.word;
  const header = `
    <div class="card-head">
      <span>Tarjeta <strong>${st.idx + 1}</strong> de <strong>${st.cards.length}</strong></span>
      <span><span class="dot dot-${card.status}"></span>Nivel ${card.status}</span>
    </div>
    <div class="track"><div class="fill" style="width:${pct}%"></div></div>
    <button class="link-btn" id="btn-quit">Terminar</button>`;
  const ctx = card.context_sentence ? `<div class="ctx">${escapeHtml(card.context_sentence)}</div>` : "";

  if (st.mode === "flashcard") {
    arena.innerHTML = `${header}
      <div class="big-word">${escapeHtml(word)}</div>
      <div class="sub">${escapeHtml(card.phonetic || "")}</div>
      <button class="btn btn-block" id="btn-say">🔊 Pronunciar</button>
      ${ctx}
      <div id="reveal"><button class="btn btn-primary btn-block" id="btn-show">Mostrar traducción</button></div>`;
    $("btn-show").onclick = () => {
      if (st.revealed) return;
      st.revealed = true;
      $("reveal").innerHTML = `
        <div class="answer">${escapeHtml(card.translation)}</div>
        ${card.notes ? `<div class="sub">📝 ${escapeHtml(card.notes)}</div>` : ""}
        <div class="grades">
          <button class="btn g0" data-g="0">Otra vez</button>
          <button class="btn g2" data-g="2">Bien</button>
        </div>`;
      $("reveal").querySelectorAll("[data-g]").forEach((b) => {
        b.onclick = () => {
          const g = Number(b.dataset.g);
          if (g >= 2) st.correct++;
          recordReview(card, g);
          next();
        };
      });
    };
  } else if (st.mode === "choice") {
    arena.innerHTML = `${header}
      <div class="big-word">${escapeHtml(word)}</div>
      <button class="btn btn-block" id="btn-say">🔊 Escuchar</button>
      ${ctx}
      <div class="choices">${choicesFor(card)
        .map((c) => `<button class="choice" data-v="${escapeHtml(c)}">${escapeHtml(c)}</button>`)
        .join("")}</div>`;
    arena.querySelectorAll(".choice").forEach((b) => {
      b.onclick = () => {
        if (st.revealed) return;
        st.revealed = true;
        const ok = b.dataset.v.toLowerCase() === card.translation.trim().toLowerCase();
        arena.querySelectorAll(".choice").forEach((x) => {
          if (x.dataset.v.toLowerCase() === card.translation.trim().toLowerCase()) x.classList.add("correct");
          else if (x === b) x.classList.add("wrong");
        });
        if (ok) st.correct++;
        recordReview(card, ok ? 2 : 0);
        next(1000);
      };
    });
  } else {
    const isCloze = st.mode === "cloze";
    let prompt;
    if (isCloze) {
      const sentence = card.context_sentence || `I learned the word ${card.word} today.`;
      const re = new RegExp(`\\b${card.word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
      const masked = re.test(sentence)
        ? escapeHtml(sentence).replace(re, "<strong>[ _____ ]</strong>")
        : `${escapeHtml(sentence)}<br><strong>[ _____ ]</strong>`;
      prompt = `<div class="sub">Completa la palabra que falta:</div>
        <div class="ctx big">${masked}</div>
        <div class="sub">Significado: <strong>${escapeHtml(card.translation)}</strong></div>`;
    } else {
      prompt = `<div class="sub">Escucha y escribe la palabra en inglés:</div>
        <button class="btn btn-primary btn-block" id="btn-say">🔊 Reproducir</button>
        <div class="sub">Pista: ${escapeHtml(card.translation)}</div>`;
    }
    arena.innerHTML = `${header}${prompt}
      <input id="answer" class="input" type="text" placeholder="Escribe en inglés…"
        autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" />
      <button class="btn btn-primary btn-block" id="btn-check">Comprobar</button>
      <div id="feedback" class="feedback"></div>`;
    const check = () => {
      if (st.revealed) return;
      st.revealed = true;
      const ok = normalizeWord($("answer").value) === normalizeWord(card.word);
      if (ok) st.correct++;
      $("feedback").innerHTML = ok
        ? `<span class="ok">✓ ¡Correcto! "${escapeHtml(word)}"</span>`
        : `<span class="bad">✕ Era "${escapeHtml(word)}"</span>`;
      if (isCloze) speak(word, card.word);
      recordReview(card, ok ? 2 : 0);
      next(1400);
    };
    $("btn-check").onclick = check;
    $("answer").addEventListener("keydown", (e) => e.key === "Enter" && check());
  }

  const say = $("btn-say");
  if (say) say.onclick = () => speak(word, card.word);
  $("btn-quit").onclick = () => finishStudy();
  if (st.mode !== "cloze") speak(word, card.word);
}

function finishStudy() {
  const st = state.study;
  if (!st) return;
  const done = Math.min(st.idx, st.cards.length);
  const secs = Math.max(1, Math.round((Date.now() - st.startedAt) / 1000));
  if (done > 0) {
    state.sessions.push({
      id: uuid(),
      mode: st.mode,
      book_id: st.bookId ? Number(st.bookId) : null,
      total_items: done,
      correct_items: st.correct,
      duration_seconds: secs,
      created_at: new Date().toISOString(),
    });
    persist();
  }
  const acc = Math.round((st.correct / Math.max(1, done)) * 100);
  $("arena").innerHTML = `
    <div class="done">
      <div class="emoji">🎉</div>
      <h2>Sesión terminada</h2>
      <p>Repasaste <strong>${done}</strong> palabra(s) en <strong>${secs}s</strong> · precisión <strong>${acc}%</strong>.</p>
      <button class="btn btn-primary btn-block" id="btn-again">Otro bloque</button>
      <button class="btn btn-block" id="btn-back">Volver</button>
    </div>`;
  state.study = null;
  $("btn-again").onclick = () => {
    $("arena").classList.add("hidden");
    $("study-setup").classList.remove("hidden");
    startStudy();
  };
  $("btn-back").onclick = () => {
    $("arena").classList.add("hidden");
    $("study-setup").classList.remove("hidden");
  };
  renderHeader();
  renderProgress();
}

// ---------------------------------------------------------------- progress

function renderProgress() {
  const el = $("progress");
  const pr = state.pack?.progress;
  if (!pr) {
    el.innerHTML = `<div class="panel hint">Carga un paquete para ver tu progreso.</div>`;
    return;
  }
  // Local counts include reviews made on the phone after the pack was exported
  const counts = { 1: 0, 2: 0, 3: 0, 4: 0 };
  for (const c of state.cards.values()) if (counts[c.status] !== undefined) counts[c.status]++;
  const promotedToKnown = [...state.cards.values()].filter((c) => c.status === 5).length;
  const known = (pr.known_words || 0) + promotedToKnown;
  const lingqs = counts[1] + counts[2] + counts[3] + counts[4];
  const today = localDay();
  const phoneToday = state.reviews.filter((r) => r.day === today).length;
  const phoneOk = state.reviews.filter((r) => r.grade >= 2).length;
  const phoneAcc = state.reviews.length ? Math.round((phoneOk / state.reviews.length) * 100) : 0;
  const cefr = pr.cefr || {};
  const maxCount = Math.max(1, ...Object.values(counts), known);
  const bar = (label, n, color) => `
    <div class="lvl"><span>${label}</span>
      <div class="lvl-track"><div style="width:${(n / maxCount) * 100}%;background:${color}"></div></div>
      <strong>${n}</strong></div>`;
  const hours = (s) => (s / 3600).toFixed(1);
  const goalMin = pr.goals?.daily_minutes_goal || 35;
  // The pack is a snapshot: its "today" only counts if it is from today
  const readMin = pr.today?.date === localDay(new Date()) ? Math.floor((pr.today.reading_seconds || 0) / 60) : 0;
  const daysMet = (pr.history || []).filter((h) => (h.reading_seconds || 0) >= goalMin * 60).length;

  el.innerHTML = `
    <div class="panel cefr">
      <div><div class="sub">Nivel estimado</div><div class="cefr-code">${escapeHtml(cefr.code || "")}</div>
      <div class="sub">${escapeHtml(cefr.label || "")}</div></div>
      <div class="cefr-side"><div class="sub">Hacia ${cefr.next_threshold || ""} palabras</div>
        <div class="track"><div class="fill" style="width:${cefr.progress_pct || 0}%"></div></div></div>
    </div>
    <div class="kpis">
      <div class="kpi"><div class="sub">Conocidas</div><div class="kpi-v" style="color:#4ade80">${known}</div></div>
      <div class="kpi"><div class="sub">LingQs</div><div class="kpi-v" style="color:#facc15">${lingqs}</div></div>
      <div class="kpi"><div class="sub">Racha</div><div class="kpi-v">🔥 ${pr.streak_days || 0}</div></div>
      <div class="kpi"><div class="sub">Lectura hoy (PC)</div><div class="kpi-v"${readMin >= goalMin ? ' style="color:#4ade80"' : ""}>${readMin}<span class="kpi-of"> / ${goalMin} min</span></div></div>
    </div>
    <div class="panel">
      <h3>En este iPhone</h3>
      <div class="row"><span>Repasos hoy</span><strong>${phoneToday}</strong></div>
      <div class="row"><span>Repasos aún no importados en el PC</span><strong>${state.reviews.length}</strong></div>
      <div class="row"><span>Precisión</span><strong>${state.reviews.length ? phoneAcc + "%" : "—"}</strong></div>
    </div>
    <div class="panel">
      <h3>Niveles LingQ</h3>
      ${bar("Nivel 1", counts[1], "#eab308")}
      ${bar("Nivel 2", counts[2], "#facc15")}
      ${bar("Nivel 3", counts[3], "#fde047")}
      ${bar("Nivel 4", counts[4], "#a3e635")}
      ${bar("Conocidas", known, "#22c55e")}
    </div>
    <div class="panel">
      <h3>Totales (desde el PC)</h3>
      <div class="row"><span>Días con la sesión de ${goalMin} min (últimos 30)</span><strong>${daysMet}</strong></div>
      <div class="row"><span>Tiempo leyendo</span><strong>${hours(pr.totals?.total_reading_seconds || 0)} h</strong></div>
      <div class="row"><span>Tiempo escuchando</span><strong>${hours(pr.totals?.total_listening_seconds || 0)} h</strong></div>
      <div class="row"><span>Repasos totales</span><strong>${(pr.totals?.total_reviews || 0) + state.reviews.length}</strong></div>
      <div class="sub">Datos del paquete del ${escapeHtml(fmtDate(state.pack.exported_at))}.</div>
    </div>`;
}

// ---------------------------------------------------------------- wiring

function bind() {
  document.querySelectorAll(".tab").forEach((t) => {
    t.onclick = () => {
      document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x === t));
      document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${t.dataset.view}`));
      if (t.dataset.view === "progress") renderProgress();
    };
  });

  $("input-pack").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const pack = JSON.parse(await file.text());
      // The audio is large: it goes to IndexedDB, not with the pack in localStorage
      const audio = pack.audio;
      delete pack.audio;
      if (applyNewPack(pack)) {
        renderHeader();
        renderProgress();
        if (audio && Object.keys(audio).length) {
          try {
            await storeAudio(audio, pack.audio_voice);
          } catch {
            toast("No se pudo guardar el audio; se usará la voz del iPhone.");
          }
        }
      }
    } catch (err) {
      toast(err.message || "No se pudo leer el archivo.");
    }
  });

  $("btn-save").onclick = saveResults;
  $("btn-start").onclick = startStudy;

  $("btn-settings").onclick = () => {
    loadVoices();
    $("chk-pc-voice").checked = state.settings.pcVoice !== false;
    $("pc-voice-info").textContent = audioUrls.size
      ? `${audioUrls.size} palabras con audio${audioVoice ? ` · voz ${pcVoiceName()}` : ""}.`
      : "Aún no hay audio: carga un paquete nuevo desde el PC.";
    $("sel-rate").value = String(state.settings.rate);
    $("settings").classList.remove("hidden");
  };
  $("btn-close-settings").onclick = () => {
    state.settings.voice = $("sel-voice").value;
    state.settings.rate = Number($("sel-rate").value) || 1;
    state.settings.pcVoice = $("chk-pc-voice").checked;
    saveJSON(LS.settings, state.settings);
    $("settings").classList.add("hidden");
  };
  $("btn-test-voice").onclick = () => {
    state.settings.voice = $("sel-voice").value;
    state.settings.rate = Number($("sel-rate").value) || 1;
    state.settings.pcVoice = $("chk-pc-voice").checked;
    // With the PC voice, play a word from the pack (that is what you will hear while studying)
    const sample = [...state.cards.values()].find((c) => audioUrls.has(c.word));
    if (sample && playPcAudio(sample.word)) return;
    speak("Hello! This is how your study words will sound.");
  };

  if ("speechSynthesis" in window) {
    loadVoices();
    speechSynthesis.onvoiceschanged = loadVoices;
  }
}

loadState();
loadAudio();
bind();
renderHeader();
renderProgress();
