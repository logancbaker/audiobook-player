/* Audiobooks: plays the books Audiobook Cleaner put in your Google Drive.
 *
 * - Sign-in: Google OAuth (token sent back to this page), scope drive.file,
 *   so only files the Audiobook Cleaner app created are visible.
 * - Library: one small "meta" JSON per book in Drive (title, chapters, file ids).
 * - Playback: streamed through the service worker (adds the sign-in token and
 *   handles seeking), or from a downloaded copy kept on the phone.
 * - Your place in each book is saved on the phone and in Drive.
 */
"use strict";

const CFG = window.AB_CONFIG || {};
const DEMO = new URLSearchParams(location.search).has("demo") || !CFG.clientId || CFG.clientId.startsWith("REPLACE");
const SCOPE = "https://www.googleapis.com/auth/drive.file";
const DRIVE = "https://www.googleapis.com/drive/v3/";
const BOOK_CACHE = "ab-books-v1";
const COVER_CACHE = "ab-covers-v1";
const $ = id => document.getElementById(id);
const audio = $("audio");

// ---------------------------------------------------------------- helpers

const fmt = s => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
};
const fmtLong = s => {
  s = Math.max(0, Math.round(s || 0));
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
};
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const store = (k, v) => localStorage.setItem(k, JSON.stringify(v));
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function show(id) {
  for (const s of ["signin", "library"]) $(s).classList.toggle("hidden", s !== id);
}
function notice(html) {
  $("notice").innerHTML = html || "";
  $("notice").classList.toggle("hidden", !html);
}

// ---------------------------------------------------------------- sign-in

class NeedAuth extends Error {}

const auth = {
  token() {
    const t = load("ab.token", null);
    return t && t.exp > Date.now() + 60_000 ? t.value : null;
  },
  redirectUri() {
    return location.origin + location.pathname.replace(/index\.html$/, "");
  },
  signIn(silent = false) {
    const state = Math.random().toString(36).slice(2);
    store("ab.state", state);
    store("ab.return", { book: player.book?.bookId || null, full: !$("player").classList.contains("hidden") });
    const p = new URLSearchParams({
      client_id: CFG.clientId, redirect_uri: this.redirectUri(), response_type: "token",
      scope: SCOPE, include_granted_scopes: "true", state,
    });
    const email = load("ab.email", null);
    if (email) p.set("login_hint", email);
    if (silent) p.set("prompt", "none");
    location.href = "https://accounts.google.com/o/oauth2/v2/auth?" + p;
  },
  /** Pick up the token Google sends back in the address (#access_token=…). */
  handleRedirect() {
    if (!location.hash.includes("access_token") && !location.hash.includes("error=")) return;
    const p = new URLSearchParams(location.hash.slice(1));
    history.replaceState(null, "", location.pathname + location.search);
    if (p.get("state") !== load("ab.state", null)) return;
    if (p.get("access_token")) {
      store("ab.token", { value: p.get("access_token"), exp: Date.now() + (+p.get("expires_in") || 3600) * 1000 });
      localStorage.removeItem("ab.needsInteractive");
      localStorage.removeItem("ab.silentTried");
    } else {
      store("ab.needsInteractive", true);   // silent sign-in wasn't possible
    }
  },
  signOut() {
    const t = load("ab.token", null);
    if (t) fetch("https://oauth2.googleapis.com/revoke?token=" + encodeURIComponent(t.value), { method: "POST" }).catch(() => {});
    for (const k of ["ab.token", "ab.email", "ab.library", "ab.needsInteractive"]) localStorage.removeItem(k);
    location.reload();
  },
};

async function api(path, opts = {}) {
  const t = auth.token();
  if (!t) throw new NeedAuth();
  const r = await fetch(path.startsWith("http") ? path : DRIVE + path,
    { ...opts, headers: { ...(opts.headers || {}), Authorization: "Bearer " + t } });
  if (r.status === 401) { localStorage.removeItem("ab.token"); throw new NeedAuth(); }
  if (!r.ok) throw new Error(`Google Drive said ${r.status}`);
  return r;
}

// ---------------------------------------------------------------- library

let library = load("ab.library", []);          // [{metaId, ...meta, remotePos, remotePosAt}]
const downloaded = new Set(load("ab.downloaded", []));
const coverUrls = {};

function demoLibrary() {
  return [{
    metaId: "demo", bookId: "demo", title: "Demo Book", author: "Audiobook Cleaner",
    duration: 1200, audioFileId: "demo", audioSize: 7200655, audioMime: "audio/mpeg", coverFileId: "demo",
    chapters: Array.from({ length: 10 }, (_, i) => ({ title: `Chapter ${i + 1}`, start: i * 120 })),
  }];
}

async function refreshLibrary() {
  if (DEMO) { library = demoLibrary(); renderLibrary(); return; }
  const q = encodeURIComponent("appProperties has { key='acType' and value='meta' } and trashed=false");
  const list = await (await api(`files?q=${q}&fields=files(id,modifiedTime,appProperties)&pageSize=200&orderBy=modifiedTime desc`)).json();
  const old = Object.fromEntries(library.map(b => [b.metaId, b]));
  const books = [];
  for (const f of list.files || []) {
    let b = old[f.id];
    if (!b || b.modifiedTime !== f.modifiedTime) {
      try {
        const meta = await (await api(`files/${f.id}?alt=media`)).json();
        b = { ...meta, metaId: f.id };
      } catch { if (!b) continue; }
    }
    b.modifiedTime = f.modifiedTime;
    b.remotePos = parseFloat(f.appProperties?.pos || "0");
    b.remotePosAt = parseInt(f.appProperties?.posAt || "0", 10);
    books.push(b);
  }
  library = books;
  store("ab.library", library);
  renderLibrary();
}

function progressOf(b) {
  const local = load("ab.pos." + b.bookId, null);
  if (local && local.at >= (b.remotePosAt || 0)) return local.pos;
  return b.remotePos || 0;
}

async function coverUrl(b) {
  if (!b.coverFileId) return "icon-512.png";
  if (coverUrls[b.coverFileId]) return coverUrls[b.coverFileId];
  if (DEMO) return (coverUrls[b.coverFileId] = "demo/cover.png");
  const cache = await caches.open(COVER_CACHE);
  const key = `./covers/${b.coverFileId}`;
  let r = await cache.match(key);
  if (!r) {
    try {
      r = await api(`files/${b.coverFileId}?alt=media`);
      await cache.put(key, r.clone());
    } catch { return "icon-512.png"; }
  }
  return (coverUrls[b.coverFileId] = URL.createObjectURL(await r.blob()));
}

function renderLibrary() {
  const el = $("books");
  el.innerHTML = "";
  $("empty").classList.toggle("hidden", library.length > 0);
  for (const b of library) {
    const pos = progressOf(b);
    const pct = b.duration ? Math.min(100, (pos / b.duration) * 100) : 0;
    const row = document.createElement("button");
    row.className = "book";
    row.innerHTML = `
      <img alt="">
      <div class="book-info">
        <div class="book-title">${esc(b.title)}</div>
        <div class="book-author">${esc(b.author || "")}</div>
        <div class="book-meta">
          <span>${pos > 5 ? fmtLong(b.duration - pos) + " left" : fmtLong(b.duration)}</span>
          ${downloaded.has(b.audioFileId) ? '<span class="badge ok">On phone</span>' : ""}
          ${dl.active?.id === b.audioFileId ? `<span class="badge">Downloading ${dl.pct}%</span>` : ""}
        </div>
        <div class="bar"><div style="width:${pct}%"></div></div>
      </div>`;
    coverUrl(b).then(u => row.querySelector("img").src = u);
    row.onclick = () => player.open(b, true);
    el.appendChild(row);
  }
}

// ---------------------------------------------------------------- downloads

const dl = { active: null, pct: 0, controller: null };

async function download(b) {
  if (dl.active) return;
  dl.active = { id: b.audioFileId };
  dl.pct = 0;
  dl.controller = new AbortController();
  updateDownloadUI();
  try {
    if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
    const src = DEMO ? await fetch("demo/demo-track.mp3", { signal: dl.controller.signal })
      : await api(`files/${b.audioFileId}?alt=media`, { signal: dl.controller.signal });
    const total = b.audioSize || +src.headers.get("Content-Length") || 0;
    let got = 0, lastPaint = 0;
    const counter = new TransformStream({
      transform(chunk, ctl) {
        got += chunk.byteLength;
        const pct = total ? Math.floor((got / total) * 100) : 0;
        if (pct !== dl.pct && Date.now() - lastPaint > 400) { dl.pct = pct; lastPaint = Date.now(); updateDownloadUI(); renderLibraryLite(); }
        ctl.enqueue(chunk);
      },
    });
    const body = new Response(src.body.pipeThrough(counter), {
      headers: { "Content-Type": b.audioMime || "audio/mp4", "Content-Length": String(total || "") },
    });
    const cache = await caches.open(BOOK_CACHE);
    await cache.put(`./offline/${b.audioFileId}`, body);
    downloaded.add(b.audioFileId);
    store("ab.downloaded", [...downloaded]);
    dl.active = null;
    updateDownloadUI("Saved on this phone. Plays without internet.");
  } catch (e) {
    const cancelled = e.name === "AbortError";
    dl.active = null;
    updateDownloadUI(cancelled ? "Download cancelled." : e instanceof NeedAuth ? "Sign in again to download." : "Download failed: " + e.message);
    if (e instanceof NeedAuth) needSignIn();
  }
  renderLibrary();
}

async function removeDownload(b) {
  const cache = await caches.open(BOOK_CACHE);
  await cache.delete(`./offline/${b.audioFileId}`);
  downloaded.delete(b.audioFileId);
  store("ab.downloaded", [...downloaded]);
  updateDownloadUI("Removed from this phone.");
  renderLibrary();
}

function renderLibraryLite() {
  if (!$("library").classList.contains("hidden")) renderLibrary();
}

function updateDownloadUI(msg) {
  const b = player.book;
  if (!b) return;
  const btn = $("dl-btn");
  if (dl.active?.id === b.audioFileId) {
    btn.textContent = `Cancel ${dl.pct}%`;
    $("dl-status").textContent = "Downloading… keep the app open until it finishes.";
  } else {
    btn.textContent = downloaded.has(b.audioFileId) ? "On phone ✓" : "Download";
    $("dl-status").textContent = msg || (downloaded.has(b.audioFileId) ? "" : "Streaming. Download it to listen without internet.");
  }
}

// ---------------------------------------------------------------- player

const SPEEDS = [0.8, 1, 1.15, 1.25, 1.5, 1.75, 2];

const player = {
  book: null,
  sleepAt: null,        // ms timestamp, or "chapter"
  pausedAt: 0,
  lastRemoteSave: 0,

  async open(b, showFull) {
    if (this.book?.bookId !== b.bookId) {
      this.save(true);
      this.book = b;
      audio.src = await this.source(b);
      audio.playbackRate = load("ab.speed", 1);
      const start = progressOf(b);
      audio.addEventListener("loadedmetadata", () => {
        if (start > 0 && start < (b.duration || audio.duration) - 3) audio.currentTime = start;
      }, { once: true });
      store("ab.current", b.bookId);
      $("p-book").textContent = b.title;
      $("p-author").textContent = b.author || "";
      coverUrl(b).then(u => { $("p-cover").src = u; $("mini-cover").src = u; this.mediaSession(u); });
      $("mini").classList.remove("hidden");
      this.paint();
    }
    updateDownloadUI();
    if (showFull) $("player").classList.remove("hidden");
  },

  async source(b) {
    if (downloaded.has(b.audioFileId)) {
      if (navigator.serviceWorker?.controller) return `./offline/${b.audioFileId}`;
      const r = await (await caches.open(BOOK_CACHE)).match(`./offline/${b.audioFileId}`);
      if (r) return URL.createObjectURL(await r.blob());
    }
    if (DEMO) return "demo/demo-track.mp3";
    const t = auth.token();
    if (!t) { needSignIn(); return ""; }
    if (navigator.serviceWorker?.controller) {
      return `./stream/${b.audioFileId}?size=${b.audioSize || 0}&type=${encodeURIComponent(b.audioMime || "audio/mp4")}&t=${encodeURIComponent(t)}`;
    }
    return `${DRIVE}files/${b.audioFileId}?alt=media&access_token=${encodeURIComponent(t)}`;
  },

  chapterIndex(t = audio.currentTime) {
    const ch = this.book?.chapters || [];
    let i = 0;
    for (let k = 0; k < ch.length; k++) if (ch[k].start <= t + 0.25) i = k;
    return i;
  },
  chapterBounds(i) {
    const ch = this.book?.chapters || [];
    const dur = this.book?.duration || audio.duration || 0;
    if (!ch.length) return [0, dur];
    return [ch[i].start, i + 1 < ch.length ? ch[i + 1].start : dur];
  },

  paint() {
    const b = this.book;
    if (!b) return;
    const t = audio.currentTime || progressOf(b);
    const i = this.chapterIndex(t);
    const [a, z] = this.chapterBounds(i);
    const chTitle = b.chapters?.[i]?.title || b.title;
    $("p-chapter").textContent = chTitle;
    $("t-pos").textContent = fmt(t - a);
    $("t-left").textContent = "-" + fmt(z - t);
    if (!seeking) $("seek").value = z > a ? Math.round(((t - a) / (z - a)) * 1000) : 0;
    const rate = audio.playbackRate || 1;
    $("book-left").textContent = `${fmtLong(((b.duration || 0) - t) / rate)} left in book` + (rate !== 1 ? ` at ${rate}×` : "");
    $("mini-title").textContent = b.title;
    $("mini-sub").textContent = chTitle;
    $("mini-bar").style.width = `${b.duration ? (t / b.duration) * 100 : 0}%`;
    const icon = audio.paused ? "▶" : "❚❚";
    $("play").textContent = icon;
    $("mini-play").textContent = icon;
    $("speed-btn").textContent = `${rate}×`;
    if ("mediaSession" in navigator && navigator.mediaSession.metadata) {
      navigator.mediaSession.metadata.title = chTitle;
      try {
        if (audio.duration && isFinite(audio.duration))
          navigator.mediaSession.setPositionState({ duration: audio.duration, position: Math.min(t, audio.duration), playbackRate: rate });
      } catch {}
    }
  },

  mediaSession(cover) {
    if (!("mediaSession" in navigator) || !this.book) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: this.book.chapters?.[this.chapterIndex()]?.title || this.book.title,
      artist: this.book.author || "", album: this.book.title,
      artwork: [{ src: cover, sizes: "512x512" }],
    });
    const ms = navigator.mediaSession;
    ms.setActionHandler("play", () => this.play());
    ms.setActionHandler("pause", () => audio.pause());
    ms.setActionHandler("seekbackward", () => this.skip(-15));
    ms.setActionHandler("seekforward", () => this.skip(30));
    ms.setActionHandler("previoustrack", () => this.prevChapter());
    ms.setActionHandler("nexttrack", () => this.nextChapter());
    try { ms.setActionHandler("seekto", e => { audio.currentTime = e.seekTime; }); } catch {}
  },

  play() {
    // Back up a few seconds after a long pause, to find your place again.
    if (this.pausedAt && Date.now() - this.pausedAt > 5 * 60_000) audio.currentTime = Math.max(0, audio.currentTime - 10);
    audio.play().catch(e => {
      if (!auth.token() && !DEMO && !downloaded.has(this.book?.audioFileId)) needSignIn();
      else $("dl-status").textContent = "Couldn't play: " + e.message;
    });
  },
  toggle() { audio.paused ? this.play() : audio.pause(); },
  skip(s) { audio.currentTime = Math.max(0, Math.min((audio.duration || 1e9) - 1, audio.currentTime + s)); this.paint(); },
  prevChapter() {
    const i = this.chapterIndex();
    const [a] = this.chapterBounds(i);
    audio.currentTime = audio.currentTime - a > 3 || i === 0 ? a : this.chapterBounds(i - 1)[0];
    this.paint();
  },
  nextChapter() {
    const i = this.chapterIndex();
    if (i + 1 < (this.book?.chapters?.length || 0)) { audio.currentTime = this.book.chapters[i + 1].start; this.paint(); }
  },

  save(force) {
    const b = this.book;
    if (!b || !isFinite(audio.currentTime) || audio.currentTime < 1) return;
    const entry = { pos: audio.currentTime, at: Date.now() };
    store("ab.pos." + b.bookId, entry);
    if (DEMO || !auth.token()) return;
    if (!force && Date.now() - this.lastRemoteSave < 60_000) return;
    this.lastRemoteSave = Date.now();
    api(`files/${b.metaId}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appProperties: { pos: entry.pos.toFixed(1), posAt: String(entry.at) } }),
    }).catch(() => {});
  },

  checkSleep() {
    if (!this.sleepAt || audio.paused) return;
    if (this.sleepAt === "chapter") {
      const [, z] = this.chapterBounds(this.sleepChapter);
      if (audio.currentTime >= z - 0.5) { audio.pause(); this.setSleep(null); }
    } else if (Date.now() >= this.sleepAt) { audio.pause(); this.setSleep(null); }
  },
  setSleep(v) {
    this.sleepAt = v;
    if (v === "chapter") this.sleepChapter = this.chapterIndex();
    $("sleep-btn").classList.toggle("on", !!v);
    $("sleep-btn").textContent = !v ? "Sleep" : v === "chapter" ? "Sleep: chapter end" : `Sleep: ${Math.ceil((v - Date.now()) / 60000)}m`;
  },
};

let seeking = false;
$("seek").addEventListener("input", () => {
  seeking = true;
  const [a, z] = player.chapterBounds(player.chapterIndex());
  const t = a + (z - a) * ($("seek").value / 1000);
  $("t-pos").textContent = fmt(t - a);
  $("t-left").textContent = "-" + fmt(z - t);
});
$("seek").addEventListener("change", () => {
  const [a, z] = player.chapterBounds(player.chapterIndex());
  audio.currentTime = a + (z - a) * ($("seek").value / 1000);
  seeking = false;
  player.paint();
});

audio.addEventListener("timeupdate", () => { player.paint(); player.checkSleep(); player.save(false); });
audio.addEventListener("play", () => { player.paint(); });
audio.addEventListener("pause", () => { player.pausedAt = Date.now(); player.paint(); player.save(true); });
audio.addEventListener("ratechange", () => player.paint());
audio.addEventListener("ended", () => { player.save(true); player.paint(); });
audio.addEventListener("error", () => {
  if (!player.book) return;
  if (!downloaded.has(player.book.audioFileId) && !DEMO && !auth.token()) needSignIn();
  else $("dl-status").textContent = "Playback problem. Check your connection, or download the book.";
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) player.save(true);
  else renewIfNeeded();          // coming back to the app: renew a low pass while paused
});
audio.addEventListener("pause", () => {
  // A pass that ran out mid-book gets renewed once you pause.
  if (!DEMO && tokenSecondsLeft() < 60) setTimeout(() => renewIfNeeded(), 1500);
});
setInterval(() => { if (player.sleepAt && player.sleepAt !== "chapter") player.setSleep(player.sleepAt); }, 30_000);

// ---------------------------------------------------------------- controls

$("play").onclick = () => player.toggle();
$("mini-play").onclick = e => { e.stopPropagation(); player.toggle(); };
$("mini").onclick = () => player.book && player.open(player.book, true);
$("close-player").onclick = () => { $("player").classList.add("hidden"); renderLibrary(); };
$("back").onclick = () => player.skip(-15);
$("fwd").onclick = () => player.skip(30);
$("prev-ch").onclick = () => player.prevChapter();
$("next-ch").onclick = () => player.nextChapter();

function sheet(title, items) {
  $("sheet-title").textContent = title;
  const body = $("sheet-body");
  body.innerHTML = "";
  for (const it of items) {
    const b = document.createElement("button");
    b.className = "opt" + (it.current ? " current" : "") + (it.danger ? " danger" : "");
    b.innerHTML = `<span>${esc(it.label)}</span><span class="r">${esc(it.right || "")}</span>`;
    b.onclick = () => { closeSheet(); it.action(); };
    body.appendChild(b);
  }
  $("sheet").classList.remove("hidden");
  $("sheet-bg").classList.remove("hidden");
  const cur = body.querySelector(".current");
  if (cur) cur.scrollIntoView({ block: "center" });
}
function closeSheet() { $("sheet").classList.add("hidden"); $("sheet-bg").classList.add("hidden"); }
$("sheet-bg").onclick = closeSheet;

$("chapters-btn").onclick = () => {
  const b = player.book;
  if (!b?.chapters?.length) return;
  const i = player.chapterIndex();
  sheet("Chapters", b.chapters.map((c, k) => ({
    label: c.title, right: fmt(player.chapterBounds(k)[1] - c.start), current: k === i,
    action: () => { audio.currentTime = c.start; player.paint(); },
  })));
};
$("speed-btn").onclick = () => sheet("Playback speed", SPEEDS.map(s => ({
  label: `${s}×`, current: s === audio.playbackRate,
  action: () => { audio.playbackRate = s; store("ab.speed", s); },
})));
$("sleep-btn").onclick = () => sheet("Sleep timer", [
  ...[5, 15, 30, 45, 60].map(m => ({ label: `${m} minutes`, action: () => player.setSleep(Date.now() + m * 60_000) })),
  { label: "End of this chapter", action: () => player.setSleep("chapter") },
  { label: "Off", current: !player.sleepAt, action: () => player.setSleep(null) },
]);
$("dl-btn").onclick = () => {
  const b = player.book;
  if (!b) return;
  if (dl.active?.id === b.audioFileId) return dl.controller.abort();
  if (downloaded.has(b.audioFileId)) {
    return sheet("Saved on this phone", [
      { label: `Remove download (${Math.round((b.audioSize || 0) / 1e6)} MB)`, danger: true, action: () => removeDownload(b) },
    ]);
  }
  download(b);
};
$("refresh-btn").onclick = () => refreshLibrary().catch(handleError);
$("account-btn").onclick = () => sheet(load("ab.email", null) || "Account", [
  { label: "Refresh library", action: () => refreshLibrary().catch(handleError) },
  ...(DEMO ? [] : [{ label: "Sign out", danger: true, action: () => auth.signOut() }]),
]);
$("signin-btn").onclick = () => auth.signIn(false);

// ---------------------------------------------------------------- staying signed in
// A web page only gets a 1-hour pass from Google. Your phone's browser stays
// signed in to Google, though, so when the pass runs low the app quietly
// bounces through Google and back (about a second, nothing to tap). It never
// does this while a book is playing, and tries at most once every 2 minutes.

function tokenSecondsLeft() {
  const t = load("ab.token", null);
  return t ? (t.exp - Date.now()) / 1000 : 0;
}

function canRenewQuietly() {
  return !DEMO && !!load("ab.email", null) && !load("ab.needsInteractive", false)
    && audio.paused && Date.now() - load("ab.silentTried", 0) > 120_000;
}

/** Renew the pass if it has less than `minLeft` seconds; returns true if leaving the page to do it. */
function renewIfNeeded(minLeft = 20 * 60) {
  if (tokenSecondsLeft() >= minLeft || !canRenewQuietly()) return false;
  player.save(true);
  store("ab.silentTried", Date.now());
  auth.signIn(true);
  return true;
}

function needSignIn() {
  if (DEMO) return;
  if (renewIfNeeded(Infinity)) return;
  const tapNeeded = load("ab.needsInteractive", false);
  notice(tapNeeded
    ? `Google needs you to sign in again. <button id="resign">Sign in</button> to stream or update the library. Downloaded books still play.`
    : `Reconnecting to Google when playback pauses… <button id="resign">Reconnect now</button>`);
  $("resign").onclick = () => auth.signIn(!tapNeeded);
}
function handleError(e) {
  if (e instanceof NeedAuth) needSignIn();
  else notice(`Couldn't reach Google Drive (${esc(e.message)}). Downloaded books still play.`);
}

// ---------------------------------------------------------------- start

async function start() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
  auth.handleRedirect();
  if (renewIfNeeded()) return;   // quick trip to Google and back
  if (DEMO) {
    notice("Demo mode: a sample book, no Google account needed.");
  } else if (!auth.token() && !library.length) {
    show("signin");
    return;
  }
  show("library");
  renderLibrary();
  resumeCurrent();
  if (DEMO) { await refreshLibrary(); resumeCurrent(); return; }
  if (auth.token()) {
    try {
      const about = await (await api("about?fields=user(emailAddress)")).json();
      store("ab.email", about.user?.emailAddress || null);
      await refreshLibrary();
      resumeCurrent();
      notice("");
    } catch (e) { handleError(e); }
  } else {
    needSignIn();
  }
}

// Reopen the book you were listening to (paused), shown in the mini player.
function resumeCurrent() {
  if (player.book) return;
  const ret = load("ab.return", {}) || {};
  const cur = ret.book || load("ab.current", null);
  localStorage.removeItem("ab.return");
  const b = library.find(x => x.bookId === cur);
  if (b) player.open(b, !!ret.full);
}
start();
