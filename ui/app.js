/* =========================================================
   All Ears English — Mini App  ·  engine
   - Bundled audio + segment playback
   - SM-2 spaced repetition
   - Dictation (word-level diff) · Shadowing (MediaRecorder)
   - Quiz: MCQ + sentence scramble
   - Progress: XP, streak, mastery, heatmap
   ========================================================= */

/* ---------- lesson globals ----------
   These are filled from the active episode object by loadEpisode().
   Everything below uses them exactly as before. */
let META, LINES, CHUNKS, VOCAB, QUIZ, SCRAMBLE, NOTES, SPEAK_TASKS, DICTATION_MIN;
let EP = null, EPID = 'ep1';

/* ---------- tiny helpers ---------- */
const $  = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/* A note body is a stack of lines, not a paragraph. Escape first, then give
   every line its own bidi context. The page is RTL, so a pure-Latin line that
   ends in "." flips the stop to the visual start of the line ("She looks like
   you." renders as ".She looks like you"). Lines that carry Persian must keep
   the RTL base they inherit — forcing dir="auto" on those would re-order them
   the other way round — so only the lines with no Persian letter at all get an
   explicit LTR direction. */
const RTL_CHAR = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
const noteHTML = (s) => esc(s).split('\n')
  .map(l => RTL_CHAR.test(l) ? `<bdi dir="rtl">${l}</bdi>` : `<bdi dir="ltr">${l}</bdi>`)
  .join('<br>');
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fmtTime = (s) => {
  s = Math.max(0, Math.floor(s));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
};
/* Plain Persian duration for learner-facing copy: «۳۰ ثانیه», «۱۲ دقیقه»,
   «حدود ۱۲ دقیقه», «۱ دقیقه و ۳۱ ثانیه». fmtTime (mm:ss) stays for the player clock. */
const faDur = (sec) => {
  sec = Math.max(0, Math.round(sec));
  const m = Math.floor(sec / 60), r = sec % 60;
  if (sec < 60) return fa(Math.max(1, sec)) + ' ثانیه';
  if (r === 0) return fa(m) + ' دقیقه';
  if (r < 10) return 'حدود ' + fa(m) + ' دقیقه';
  return fa(m) + ' دقیقه و ' + fa(r) + ' ثانیه';
};
const todayKey = () => new Date().toISOString().slice(0, 10);
/* the user's own calendar day, for things that should feel like "today"
   (the daily paywall offer). todayKey() is UTC and flips at 03:30 Tehran. */
const localDay = () => {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0');
};
const addDays = (n) => {
  const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10);
};
const shuffle = (a) => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; };
const fa = (n) => String(n).replace(/\d/g, d => '۰۱۲۳۴۵۶۷۸۹'[d]);
const tapHaptic = (ms = 8) => {
  try { if (navigator && typeof navigator.vibrate === 'function') navigator.vibrate(ms); } catch (e) {}
};
const EMPTY_GLYPH = {
  check: '<span class="empty-ico" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"/></svg></span>',
  audio: '<span class="empty-ico" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M12 3a9 9 0 0 0-9 9v7a2 2 0 0 0 2 2h2v-8H5v-1a7 7 0 0 1 14 0v1h-2v8h2a2 2 0 0 0 2-2v-7a9 9 0 0 0-9-9z"/></svg></span>',
  flag: '<span class="empty-ico" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 21V4m0 0h12l-2 4.5L16 13H4"/></svg></span>',
  award: '<span class="empty-ico" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="12" cy="8.5" r="5.5"/><path d="M9 13.5 7.5 21l4.5-2.5L16.5 21 15 13.5"/></svg></span>'
};

let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('on');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), 2200);
}

/* ---------- line end-times + speaker lookup (per episode) ---------- */
/* The line times in the data are not always on the same clock as the audio
   that ships: episodes gain and lose ads over time, and an ad the transcript
   does not contain pushes every line after it late by its own length. On
   episode 16 half the lines sat 1–32 s away from the voice, which no amount
   of word-level tuning can hide.

   data-timing.js carries the times measured back from the audio, plus the
   word starts that came with them. A line it does not cover keeps the old
   time and the rate model, so a bad measurement can only ever leave a line
   as it was. */
const timingFor = (id) => (typeof TIMING === 'object' && TIMING && TIMING[id]) || null;
function prepEpisode(ep) {
  const ov = timingFor(ep.meta.id);
  ep.lines.forEach((l, i) => {
    l.i = i;
    const o = ov && ov[i];
    if (o && typeof o.t === 'number') l.t = o.t;
    const next = i < ep.lines.length - 1 ? ep.lines[i + 1].t - 0.05 : ep.meta.duration;
    l.end = Math.max(l.t + 0.4, (l.e != null) ? l.e : next);   /* an explicit e wins (e.g. before an ad break) */
    prepWords(l, o && o.wt);
  });
  resolveVocabSegs(ep);
  return ep;
}

/* ---------------------------------------------------------
   WORD-LEVEL TIMES (the karaoke highlight while listening)
   The data carries no per-word timings — but the line window IS exact,
   straight from the ASR. So each line's own window is divided across its
   own words: a word costs roughly its length, and trailing punctuation
   buys a pause. Drift therefore can never leave the line, and the
   highlight always lands on the first word exactly when the line starts.
   --------------------------------------------------------- */
const SEC_PER_COST = 0.072;   /* ≈ 168 wpm once the pause bonuses are counted in */
/* How much longer than the plausible speech a window may be before the words
   stop following it. A line's window is "speech + whatever silence follows",
   and stretching the words over that silence is what made the light trail the
   voice: the last words of a 4 s line with a 2 s pause were painted a second
   late. 1.15 keeps a normal line exact and holds the overflow on the last
   word — which is what a pause looks like anyway. */
const SPAN_SLACK = 1.15;

function prepWords(l, fixed) {
  const words = String(l.en || '').split(/\s+/).filter(Boolean);
  l.words = words;
  /* measured from the audio: the words sit where they are actually said, so a
     pause is a pause instead of four words the speaker has not reached yet */
  if (fixed && fixed.length === words.length) { l.wt = fixed.slice(); return; }
  const win = Math.max(0.4, (l.end != null ? l.end : l.t + 3) - l.t);
  const cost = words.map(w => {
    const letters = w.replace(/[^A-Za-z0-9']/g, '').length || 1;
    let pause = 0;
    if (/[,;:]$/.test(w)) pause = 1.6;
    else if (/[.!?]$/.test(w)) pause = 2.6;
    else if (/[—–-]$/.test(w)) pause = 1.2;
    return Math.max(1, letters) + pause;
  });
  const total = cost.reduce((a, b) => a + b, 0) || 1;
  /* A line's window is its speech PLUS whatever pause follows it — and where
     the transcript has a gap that pause can be minutes long. So spread the
     words over a plausible speaking duration when the window is clearly the
     longer of the two; normal lines keep their exact window. The leftover
     tail simply holds on the last word, which is what a pause looks like. */
  const span = Math.min(win, total * SEC_PER_COST * SPAN_SLACK);
  let acc = 0;
  l.wt = cost.map(c => { const at = l.t + span * acc / total; acc += c; return +at.toFixed(2); });
}

/* every word gets its own span so the tick can light exactly one of them.
   One span per whitespace token is load-bearing: bindWordEls() maps karaoke
   timings onto these by index. */
/* A token is tappable when it holds exactly one English word with nothing but
   punctuation around it. Requiring the WHOLE token to be letters quietly
   excluded ~19% of the transcript — every "Yeah," "right?" "English." and
   "Michelle," — which is precisely the set a learner reaches for. "well-known"
   and a bare "—" stay untappable: they are not one word.
   The punctuation stays inside the span so the karaoke index still lines up. */
const WORD_IN_TOKEN = /^[^A-Za-z]*([A-Za-z][A-Za-z']*)[^A-Za-z]*$/;

const wordsMarkup = (l) => (l.words || []).map(w => {
  const m = WORD_IN_TOKEN.exec(w);
  if (m) {
    const cw = m[1].replace(/[^A-Za-z']/g, '').toLowerCase();
    return `<span class="w cw" data-w="${esc(cw)}">${esc(w)}</span>`;
  }
  return `<span class="w">${esc(w)}</span>`;
}).join(' ');

/* ---------------------------------------------------------
   VOCAB PLAYBACK WINDOW
   A card shows one example sentence; the audio has to be that
   same sentence. The stored `t` was only the word's own
   timestamp, so playing from it ran into the neighbouring
   sentence — the mismatch you hear on some cards.
   Here every card is re-pointed at the real span: we look for
   the example text in the transcript (windows of 1-3 lines,
   because a sentence can be split across lines) and in the
   phrase bank (each phrase already carries a verified t..e),
   and keep whichever window covers the example best.
   --------------------------------------------------------- */
const _norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9'\s]/g, ' ').replace(/\s+/g, ' ').trim();
const _toks = (s) => _norm(s).split(' ').filter(Boolean);
const VSEG_MIN_COV = 0.75;   /* share of the example's words the window must contain */
const VSEG_MAX_WIN = 3;      /* how many transcript lines one example may span */

function resolveVocabSegs(ep) {
  const lineToks = ep.lines.map(l => _toks(l.en));
  ep.vocab.forEach(v => {
    v.t0 = v.t;                              /* the original timestamp, kept for the fallback */
    const ex = _toks(v.ex || '');
    let best = null;
    const consider = (c) => {
      if (!best) { best = c; return; }
      if (c.cov > best.cov + 0.001) { best = c; return; }
      if (c.cov < best.cov - 0.001) return;
      if (c.span !== best.span) { if (c.span < best.span) best = c; return; }
      const dC = Math.abs(c.t - v.t0), dB = Math.abs(best.t - v.t0);
      if (dC !== dB) { if (dC < dB) best = c; return; }
      if (c.src === 'chunk' && best.src !== 'chunk') best = c;   /* a verified clip wins ties */
    };
    if (ex.length) {
      for (let i = 0; i < ep.lines.length; i++) {
        const seen = new Set();
        for (let w = 1; w <= VSEG_MAX_WIN && i + w <= ep.lines.length; w++) {
          for (const tk of lineToks[i + w - 1]) seen.add(tk);
          let hit = 0;
          for (const tk of ex) if (seen.has(tk)) hit++;
          const cov = hit / ex.length;
          if (cov < VSEG_MIN_COV) continue;
          const a = ep.lines[i].t, b = ep.lines[i + w - 1].end;
          consider({ src: 'line', cov, t: a, e: b, span: +(b - a).toFixed(2) });
        }
      }
      for (const c of (ep.chunks || [])) {
        const seen = new Set(_toks(c.en));
        let hit = 0;
        for (const tk of ex) if (seen.has(tk)) hit++;
        const cov = hit / ex.length;
        if (cov < VSEG_MIN_COV) continue;
        const a = c.t, b = (c.e != null ? c.e : c.t + 4);
        consider({ src: 'chunk', cov, t: a, e: b, span: +(b - a).toFixed(2) });
      }
    }
    if (best) { v.t = best.t; v.e = best.e; v.segOk = true; }
    else {
      /* the example is a paraphrase the transcript never spells out —
         play a short window at the original timestamp and say so on the card */
      v.segOk = false;
      v.t = v.t0;
      v.e = (v.e != null ? v.e : v.t0 + 5);
    }
  });
}
const speaker = (k) => META.hosts.find(h => h.key === k) || { fa: k, name: k };

/* =========================================================
   STORE  — global progress (XP, streak, days) + one progress
   bucket per episode (cards, dictation, shadowing, quiz)
   ========================================================= */
const KEY = 'aee_srs_v2';
const OLD_KEY = 'aee_srs_v1';
const EP_DEFAULTS = () => ({
  srs: {}, quiz: { right: 0, wrong: 0 }, prod: { right: 0, wrong: 0 },
  dict: {}, shadow: {}, chunkPlay: {}, visited: {},
  /* listening progress: furthest second heard, the duration it was measured
     against, and when it last played (home's continue card) */
  heardMax: 0, heardDur: 0, lastPlayedAt: 0
});
const DEFAULTS = () => ({
  ep: {}, xp: 0, days: {}, streak: 0, lastDay: '', active: 'a1-10',
  /* No persisted selected-level gate: level is kept null for backwards-compatible
     schema, while levelPrefs stores per-level overrides keyed by the open lesson's level. */
  level: null, levelPrefs: {}, levelLast: {},
  settings: { hideFa: false, hideEn: false, rate: 1, saySrc: 'piper', syncLead: 0.06, promoDay: '' }
});

let S = load();
/* auto-scroll is gone: the transcript no longer follows the audio on its own.
   Old profiles may still carry settings.auto / autoV2 in localStorage; nothing
   reads them any more, so they are simply left to rot. */
function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const p = JSON.parse(raw);
      const st = Object.assign(DEFAULTS(), p);
      /* settings is nested — a flat merge would drop any key added after the
         profile was saved (promoDay, syncLead, autoV2…) */
      st.settings = Object.assign(DEFAULTS().settings, p.settings || {});
      st.level = null;
      st.levelPrefs = (p.levelPrefs && typeof p.levelPrefs === 'object') ? p.levelPrefs : {};
      st.levelLast = (p.levelLast && typeof p.levelLast === 'object') ? p.levelLast : {};
      return st;
    }
    /* migrate a v1 profile: it only ever held episode 1 */
    const old = localStorage.getItem(OLD_KEY);
    if (old) {
      const o = JSON.parse(old);
      const st = DEFAULTS();
      st.ep.ep1 = Object.assign(EP_DEFAULTS(), {
        srs: o.srs || {}, quiz: o.quiz || { right: 0, wrong: 0 },
        dict: o.dict || {}, shadow: o.shadow || {}, chunkPlay: o.chunkPlay || {}
      });
      st.xp = o.xp || 0; st.days = o.days || {}; st.streak = o.streak || 0;
      st.lastDay = o.lastDay || ''; st.settings = Object.assign(st.settings, o.settings || {});
      return st;
    }
  } catch (e) {}
  return DEFAULTS();
}
function save() { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) {} }

/* D = the progress bucket of the episode currently being studied */
let D = EP_DEFAULTS();
function storeFor(id) {
  /* fill in buckets added in later versions without wiping saved progress */
  if (!S.ep[id]) S.ep[id] = EP_DEFAULTS();
  else S.ep[id] = Object.assign(EP_DEFAULTS(), S.ep[id]);
  return S.ep[id];
}

function card(id) {
  if (!D.srs[id]) D.srs[id] = { ease: 2.5, interval: 0, reps: 0, lapses: 0, due: todayKey(), last: '' };
  return D.srs[id];
}
const isDue = (c) => !c.due || c.due <= todayKey();
const isMastered = (c) => c && c.interval >= 21 && c.reps >= 3;

function touchDay() {
  const d = todayKey();
  S.days[d] = (S.days[d] || 0) + 1;
  if (S.lastDay !== d) {
    const y = addDays(-1);
    S.streak = (S.lastDay === y) ? (S.streak || 0) + 1 : 1;
    S.lastDay = d;
  }
  save();
}
function addXp(n) { S.xp = (S.xp || 0) + n; save(); paintXp(); }

function paintXp() { const el = $('#pillXp'); if (el) el.textContent = fa(S.xp || 0); }

/* =========================================================
   EPISODES
   Each data file exposes one lesson object. Adding another
   episode means adding one more file — nothing else changes.
   ========================================================= */
/* One entry per data-epNN.js file that index.html loads. `typeof` keeps a missing
   file from breaking the whole app; the list is just extended as episodes are added.
   (Top-level `const` lives in the global lexical scope, not on `window`, so the
   names have to be spelled out rather than looked up dynamically.) */
const EP_SOURCES = [
  typeof EPISODE_1  !== 'undefined' ? EPISODE_1  : null,
  typeof EPISODE_2  !== 'undefined' ? EPISODE_2  : null,
  typeof EPISODE_3  !== 'undefined' ? EPISODE_3  : null,
  typeof EPISODE_4  !== 'undefined' ? EPISODE_4  : null,
  typeof EPISODE_5  !== 'undefined' ? EPISODE_5  : null,
  typeof EPISODE_6  !== 'undefined' ? EPISODE_6  : null,
  typeof EPISODE_7  !== 'undefined' ? EPISODE_7  : null,
  typeof EPISODE_8  !== 'undefined' ? EPISODE_8  : null,
  typeof EPISODE_9  !== 'undefined' ? EPISODE_9  : null,
  typeof EPISODE_10 !== 'undefined' ? EPISODE_10 : null,
  typeof EPISODE_11 !== 'undefined' ? EPISODE_11 : null,
  typeof EPISODE_12 !== 'undefined' ? EPISODE_12 : null,
  typeof EPISODE_13 !== 'undefined' ? EPISODE_13 : null,
  typeof EPISODE_14 !== 'undefined' ? EPISODE_14 : null,
  typeof EPISODE_15 !== 'undefined' ? EPISODE_15 : null,
  typeof EPISODE_16 !== 'undefined' ? EPISODE_16 : null,
  typeof EPISODE_17 !== 'undefined' ? EPISODE_17 : null,
  typeof EPISODE_18 !== 'undefined' ? EPISODE_18 : null,
  typeof EPISODE_19 !== 'undefined' ? EPISODE_19 : null,
  typeof EPISODE_20 !== 'undefined' ? EPISODE_20 : null,
  typeof EPISODE_21 !== 'undefined' ? EPISODE_21 : null,
  typeof EPISODE_22 !== 'undefined' ? EPISODE_22 : null,
  typeof EPISODE_23 !== 'undefined' ? EPISODE_23 : null,
  typeof EPISODE_24 !== 'undefined' ? EPISODE_24 : null,
  typeof EPISODE_25 !== 'undefined' ? EPISODE_25 : null,
  typeof EPISODE_26 !== 'undefined' ? EPISODE_26 : null,
  typeof EPISODE_27 !== 'undefined' ? EPISODE_27 : null,
  typeof EPISODE_28 !== 'undefined' ? EPISODE_28 : null,
  typeof EPISODE_29 !== 'undefined' ? EPISODE_29 : null,
  typeof EPISODE_30 !== 'undefined' ? EPISODE_30 : null,
  typeof EPISODE_31 !== 'undefined' ? EPISODE_31 : null,
  typeof EPISODE_32 !== 'undefined' ? EPISODE_32 : null,
  typeof EPISODE_33 !== 'undefined' ? EPISODE_33 : null,
  typeof EPISODE_34 !== 'undefined' ? EPISODE_34 : null,
  typeof EPISODE_35 !== 'undefined' ? EPISODE_35 : null,
  typeof EPISODE_36 !== 'undefined' ? EPISODE_36 : null,
  typeof EPISODE_37 !== 'undefined' ? EPISODE_37 : null,
  typeof EPISODE_38 !== 'undefined' ? EPISODE_38 : null,
  typeof EPISODE_39 !== 'undefined' ? EPISODE_39 : null,
  typeof EPISODE_40 !== 'undefined' ? EPISODE_40 : null,
  /* the five-level course: four VOA lessons, one per new level. They are
     listed by constant rather than discovered, because a script tag alone
     does not put anything in the registry — and a lesson that is loaded but
     not registered looks exactly like a level with no lessons. */
  typeof EPISODE_A1_01 !== 'undefined' ? EPISODE_A1_01 : null,
  typeof EPISODE_A1_02 !== 'undefined' ? EPISODE_A1_02 : null,
  typeof EPISODE_A1_03 !== 'undefined' ? EPISODE_A1_03 : null,
  typeof EPISODE_A1_04 !== 'undefined' ? EPISODE_A1_04 : null,
  typeof EPISODE_A1_05 !== 'undefined' ? EPISODE_A1_05 : null,
  typeof EPISODE_A1_06 !== 'undefined' ? EPISODE_A1_06 : null,
  typeof EPISODE_A1_07 !== 'undefined' ? EPISODE_A1_07 : null,
  typeof EPISODE_A1_08 !== 'undefined' ? EPISODE_A1_08 : null,
  typeof EPISODE_A1_09 !== 'undefined' ? EPISODE_A1_09 : null,
  typeof EPISODE_A1_10 !== 'undefined' ? EPISODE_A1_10 : null,
  typeof EPISODE_A1_11 !== 'undefined' ? EPISODE_A1_11 : null,
  typeof EPISODE_A1_12 !== 'undefined' ? EPISODE_A1_12 : null,
  typeof EPISODE_A1_13 !== 'undefined' ? EPISODE_A1_13 : null,
  typeof EPISODE_A1_14 !== 'undefined' ? EPISODE_A1_14 : null,
  typeof EPISODE_A1_15 !== 'undefined' ? EPISODE_A1_15 : null,
  typeof EPISODE_A1_16 !== 'undefined' ? EPISODE_A1_16 : null,
  typeof EPISODE_A1_17 !== 'undefined' ? EPISODE_A1_17 : null,
  typeof EPISODE_A1_18 !== 'undefined' ? EPISODE_A1_18 : null,
  typeof EPISODE_A1_19 !== 'undefined' ? EPISODE_A1_19 : null,
  typeof EPISODE_A1_20 !== 'undefined' ? EPISODE_A1_20 : null,
  typeof EPISODE_A2_01 !== 'undefined' ? EPISODE_A2_01 : null,
  typeof EPISODE_A2_02 !== 'undefined' ? EPISODE_A2_02 : null,
  typeof EPISODE_A2_03 !== 'undefined' ? EPISODE_A2_03 : null,
  typeof EPISODE_A2_04 !== 'undefined' ? EPISODE_A2_04 : null,
  typeof EPISODE_A2_05 !== 'undefined' ? EPISODE_A2_05 : null,
  typeof EPISODE_A2_06 !== 'undefined' ? EPISODE_A2_06 : null,
  typeof EPISODE_A2_07 !== 'undefined' ? EPISODE_A2_07 : null,
  typeof EPISODE_A2_08 !== 'undefined' ? EPISODE_A2_08 : null,
  typeof EPISODE_A2_09 !== 'undefined' ? EPISODE_A2_09 : null,
  typeof EPISODE_A2_10 !== 'undefined' ? EPISODE_A2_10 : null,
  typeof EPISODE_A2_11 !== 'undefined' ? EPISODE_A2_11 : null,
  typeof EPISODE_A2_12 !== 'undefined' ? EPISODE_A2_12 : null,
  typeof EPISODE_A2_13 !== 'undefined' ? EPISODE_A2_13 : null,
  typeof EPISODE_A2_14 !== 'undefined' ? EPISODE_A2_14 : null,
  typeof EPISODE_A2_15 !== 'undefined' ? EPISODE_A2_15 : null,
  typeof EPISODE_A2_16 !== 'undefined' ? EPISODE_A2_16 : null,
  typeof EPISODE_A2_17 !== 'undefined' ? EPISODE_A2_17 : null,
  typeof EPISODE_A2_18 !== 'undefined' ? EPISODE_A2_18 : null,
  typeof EPISODE_A2_19 !== 'undefined' ? EPISODE_A2_19 : null,
  typeof EPISODE_A2_20 !== 'undefined' ? EPISODE_A2_20 : null,
  typeof EPISODE_A2_21 !== 'undefined' ? EPISODE_A2_21 : null,
  typeof EPISODE_A2_22 !== 'undefined' ? EPISODE_A2_22 : null,
  typeof EPISODE_A2_23 !== 'undefined' ? EPISODE_A2_23 : null,
  typeof EPISODE_A2_24 !== 'undefined' ? EPISODE_A2_24 : null,
  typeof EPISODE_A2_25 !== 'undefined' ? EPISODE_A2_25 : null,
  typeof EPISODE_A2_26 !== 'undefined' ? EPISODE_A2_26 : null,
  typeof EPISODE_A2_27 !== 'undefined' ? EPISODE_A2_27 : null,
  typeof EPISODE_A2_28 !== 'undefined' ? EPISODE_A2_28 : null,
  typeof EPISODE_A2_29 !== 'undefined' ? EPISODE_A2_29 : null,
  typeof EPISODE_A2_30 !== 'undefined' ? EPISODE_A2_30 : null,
  typeof EPISODE_A2_31 !== 'undefined' ? EPISODE_A2_31 : null,
  typeof EPISODE_A2_32 !== 'undefined' ? EPISODE_A2_32 : null,
  typeof EPISODE_B1_01 !== 'undefined' ? EPISODE_B1_01 : null,
  typeof EPISODE_B1_02 !== 'undefined' ? EPISODE_B1_02 : null,
  typeof EPISODE_B1_03 !== 'undefined' ? EPISODE_B1_03 : null,
  typeof EPISODE_B1_04 !== 'undefined' ? EPISODE_B1_04 : null,
  typeof EPISODE_B1_05 !== 'undefined' ? EPISODE_B1_05 : null,
  typeof EPISODE_B1_06 !== 'undefined' ? EPISODE_B1_06 : null,
  typeof EPISODE_B1_07 !== 'undefined' ? EPISODE_B1_07 : null,
  typeof EPISODE_B1_09 !== 'undefined' ? EPISODE_B1_09 : null,
  typeof EPISODE_B1_10 !== 'undefined' ? EPISODE_B1_10 : null,
  typeof EPISODE_B1_11 !== 'undefined' ? EPISODE_B1_11 : null,
  typeof EPISODE_B1_12 !== 'undefined' ? EPISODE_B1_12 : null,
  typeof EPISODE_B1_13 !== 'undefined' ? EPISODE_B1_13 : null,
  typeof EPISODE_B1_14 !== 'undefined' ? EPISODE_B1_14 : null,
  typeof EPISODE_B1_15 !== 'undefined' ? EPISODE_B1_15 : null,
  typeof EPISODE_B1_16 !== 'undefined' ? EPISODE_B1_16 : null,
  typeof EPISODE_B1_17 !== 'undefined' ? EPISODE_B1_17 : null,
  typeof EPISODE_B1_18 !== 'undefined' ? EPISODE_B1_18 : null,
  typeof EPISODE_B1_19 !== 'undefined' ? EPISODE_B1_19 : null,
  typeof EPISODE_B1_20 !== 'undefined' ? EPISODE_B1_20 : null,
  typeof EPISODE_B1_21 !== 'undefined' ? EPISODE_B1_21 : null,
  typeof EPISODE_B1_22 !== 'undefined' ? EPISODE_B1_22 : null,
  typeof EPISODE_B1_23 !== 'undefined' ? EPISODE_B1_23 : null,
  typeof EPISODE_B1_24 !== 'undefined' ? EPISODE_B1_24 : null,
  typeof EPISODE_B1_25 !== 'undefined' ? EPISODE_B1_25 : null,
  typeof EPISODE_B1_26 !== 'undefined' ? EPISODE_B1_26 : null,
  typeof EPISODE_B1_27 !== 'undefined' ? EPISODE_B1_27 : null,
  typeof EPISODE_B1_28 !== 'undefined' ? EPISODE_B1_28 : null,
  typeof EPISODE_B1_29 !== 'undefined' ? EPISODE_B1_29 : null,
  typeof EPISODE_B1_30 !== 'undefined' ? EPISODE_B1_30 : null,
  typeof EPISODE_B2_01 !== 'undefined' ? EPISODE_B2_01 : null,
  typeof EPISODE_B2_02 !== 'undefined' ? EPISODE_B2_02 : null,
  typeof EPISODE_B2_03 !== 'undefined' ? EPISODE_B2_03 : null,
  typeof EPISODE_B2_04 !== 'undefined' ? EPISODE_B2_04 : null,
  typeof EPISODE_B2_05 !== 'undefined' ? EPISODE_B2_05 : null,
  typeof EPISODE_B2_06 !== 'undefined' ? EPISODE_B2_06 : null,
  typeof EPISODE_B2_07 !== 'undefined' ? EPISODE_B2_07 : null,
  typeof EPISODE_B2_08 !== 'undefined' ? EPISODE_B2_08 : null,
  typeof EPISODE_B2_09 !== 'undefined' ? EPISODE_B2_09 : null,
  typeof EPISODE_B2_10 !== 'undefined' ? EPISODE_B2_10 : null,
  typeof EPISODE_B2_11 !== 'undefined' ? EPISODE_B2_11 : null,
  typeof EPISODE_B2_12 !== 'undefined' ? EPISODE_B2_12 : null,
  typeof EPISODE_B2_13 !== 'undefined' ? EPISODE_B2_13 : null,
  typeof EPISODE_B2_14 !== 'undefined' ? EPISODE_B2_14 : null,
  typeof EPISODE_B2_15 !== 'undefined' ? EPISODE_B2_15 : null,
  typeof EPISODE_B2_16 !== 'undefined' ? EPISODE_B2_16 : null,
  typeof EPISODE_B2_17 !== 'undefined' ? EPISODE_B2_17 : null,
  typeof EPISODE_B2_18 !== 'undefined' ? EPISODE_B2_18 : null,
  typeof EPISODE_B2_19 !== 'undefined' ? EPISODE_B2_19 : null,
  typeof EPISODE_B2_20 !== 'undefined' ? EPISODE_B2_20 : null,
  typeof EPISODE_B2_21 !== 'undefined' ? EPISODE_B2_21 : null,
  typeof EPISODE_B2_22 !== 'undefined' ? EPISODE_B2_22 : null,
  typeof EPISODE_B2_23 !== 'undefined' ? EPISODE_B2_23 : null,
  typeof EPISODE_B2_24 !== 'undefined' ? EPISODE_B2_24 : null,
  typeof EPISODE_B2_25 !== 'undefined' ? EPISODE_B2_25 : null,
  typeof EPISODE_B2_26 !== 'undefined' ? EPISODE_B2_26 : null,
  typeof EPISODE_B2_27 !== 'undefined' ? EPISODE_B2_27 : null,
  typeof EPISODE_B2_28 !== 'undefined' ? EPISODE_B2_28 : null,
  typeof EPISODE_B2_29 !== 'undefined' ? EPISODE_B2_29 : null,
  typeof EPISODE_B2_30 !== 'undefined' ? EPISODE_B2_30 : null,
  typeof EPISODE_B2_31 !== 'undefined' ? EPISODE_B2_31 : null,
].filter(Boolean);
/* the id comes from the episode number, so it stays stable if a file is ever missing.
   Newer lessons carry an explicit `slug` (a1-01, b1-01…): each is episode 1 of its own
   series, so `ep` + number would make all of them collide on 'ep1'. */
const EPISODES = EP_SOURCES.map(e => Object.assign(
  { id: e.meta.slug || ('ep' + e.meta.episode) },
  prepEpisode(e)
));

/* =========================================================
   LEVELS
   levels.js owns membership; this section only reads it.
   Every helper here tolerates levels.js being absent, because a
   missing script tag would otherwise look to the learner like
   "all my episodes disappeared".
   ========================================================= */
function hasLevels() {
  return typeof LEVELS !== 'undefined' && Array.isArray(LEVELS) && LEVELS.length > 0
      && typeof levelById === 'function';
}
function validLevel(id) {
  if (!hasLevels() || typeof id !== 'string') return null;
  return levelById(id) ? id : null;
}
/* the level a lesson belongs to; falls back to the last level (C1) when the
   manifest is missing, which is where the original forty live */
function levelFor(epId) {
  if (hasLevels() && typeof levelOfEpisode === 'function') {
    const lv = levelOfEpisode(epId);
    if (lv) return lv;
  }
  return null;
}
/* the level currently browsed in Library — purely a view filter, never a
   persisted "selected level" gate. Falls back to the first level (A1). */
let browseLevel = (typeof LEVELS !== 'undefined' && Array.isArray(LEVELS) && LEVELS.length) ? LEVELS[0].id : null;

function currentLevel() {
  if (!hasLevels()) return null;
  return levelById(browseLevel) || levelFor(EPID) || LEVELS[0] || null;
}
/* The free lesson of a level is named by levels.js (`free`, falling back to
   episodes[0]) — the exact rule isFreeLesson()/canOpen() apply, never a
   hard-coded episodes[0] (A1's free lesson is a1-10, not a1-01). */
/* The showcase free lesson of a level — the last entry of its `free` list, so
   A1 keeps putting the full 1:30 dialogue (a1-10) on Home while the short
   a1-01 also stays open. */
function freeLessonId(lv) {
  if (!lv || !lv.episodes || !lv.episodes.length) return null;
  const frees = (typeof freeList === 'function' && freeList(lv).length) ? freeList(lv)
    : (lv.free && lv.episodes.indexOf(lv.free) !== -1 ? [lv.free] : []);
  return frees.length ? frees[frees.length - 1] : lv.episodes[0];
}
/* Which lesson to load when entering a level that does not hold S.active (or
   holds a locked S.active): the level's free lesson when open, else its first
   open lesson, else the free lesson as last resort. */
function levelEntryLesson(lv) {
  if (!lv || !lv.episodes || !lv.episodes.length) return null;
  const freeId = freeLessonId(lv);
  if (canOpen(freeId)) return freeId;
  return lv.episodes.find(id => canOpen(id)) || freeId;
}
/* An open lesson to fall back to when the saved active lesson is locked or
   missing — preferring the current level's free/open lesson over C1's ep1. */
function libraryOpenLesson() {
  const own = levelEntryLesson(currentLevel());
  if (own && canOpen(own)) return own;
  const anyOpen = EPISODES.find(e => e && canOpen(e.id) && isFreeEp(e.id))
    || EPISODES.find(e => e && canOpen(e.id));
  return (anyOpen || EPISODES[0] || {}).id || null;
}

/* =========================================================
   PER-LEVEL SETTINGS
   ---------------------------------------------------------
   A level is a course, so it carries its own presentation
   defaults: A1 opens with the translation visible at 0.85×,
   C1 opens with it hidden at 1×.

   Three layers, read in this order:
     1. S.levelPrefs[level][key]      what this learner changed
     2. LEVELS[level].defaults[key]   what the course asks for
     3. S.settings[key]               the app-wide value

   Layer 1 stays SPARSE. Writing a default into it would freeze
   today's numbers forever: change 0.85 to 0.8 in levels.js
   tomorrow and every existing profile would still say 0.85.
   ========================================================= */
const LEVEL_KEYS = ['hideFa', 'rate', 'dictMode'];

function pref(key) {
  const lv = levelFor(EPID) || currentLevel();
  const lvId = lv ? lv.id : null;
  const lp = (lvId && S.levelPrefs) ? S.levelPrefs[lvId] : null;
  if (lp && Object.prototype.hasOwnProperty.call(lp, key)) return lp[key];
  if (lv && lv.defaults && Object.prototype.hasOwnProperty.call(lv.defaults, key)) {
    return lv.defaults[key];
  }
  return S.settings[key];
}

function setPref(key, value) {
  /* only the three adaptive keys are per lesson level; hideEn stays global,
     because it describes the learner, not the lesson's band */
  const lv = levelFor(EPID) || currentLevel();
  const lvId = lv ? lv.id : null;
  if (lvId && LEVEL_KEYS.indexOf(key) !== -1) {
    if (!S.levelPrefs) S.levelPrefs = {};
    if (!S.levelPrefs[lvId]) S.levelPrefs[lvId] = {};
    S.levelPrefs[lvId][key] = value;
  } else {
    S.settings[key] = value;
  }
  save();
}

/* ---------- level chooser + switcher ---------- */
/* position inside the course, not the episode's own number: each new lesson is
   "episode 1" of its own series, so meta.episode would print 01 four times */
function epNoInLevel(id) {
  const lv = currentLevel();
  const i = lv ? lv.episodes.indexOf(id) : -1;
  if (i >= 0) return i + 1;
  return epNo(id) || 1;
}
/* The number the interface prints for a lesson. It is the lesson's place in
   its own course, not the publisher's episode number: the course list already
   numbers by position, and A2's first lesson is VOA's lesson 21 — so the home
   rail said «۰۱» while the card above it said «درس ۲۱». One number, everywhere. */
function posInLevel(id) {
  const lv = levelFor(id) || currentLevel();
  const i = lv ? lv.episodes.indexOf(id) : -1;
  if (i >= 0) return i + 1;
  return (META && META.episode) || 1;
}
/* The course list the lesson sits in, and its neighbours there. The top bar,
   the lesson bar and the prev/next controls all read this one source, so the
   "درس ۲ از ۴۰" they print can never disagree with each other. */
function lessonNeighbors(id) {
  const lv = levelFor(id) || currentLevel();
  const list = (lv && lv.episodes) ? lv.episodes : [];
  const i = list.indexOf(id);
  return {
    lv, list,
    pos: i >= 0 ? i + 1 : 1,
    total: list.length || 1,
    prev: i > 0 ? list[i - 1] : null,
    next: i >= 0 && i < list.length - 1 ? list[i + 1] : null
  };
}
/* Per-lesson opened-section record kept for data compatibility; section tabs
   are lateral controls now and no longer render visit-based check marks. */
function markSectionSeen(id) {
  if (DESK_IDS.indexOf(id) === -1) return;
  if (typeof D === 'undefined' || !D) return;
  if (!D.visited) D.visited = {};
  if (!D.visited[id]) { D.visited[id] = 1; save(); }
}

/* The lesson a switch into `lv` should land on: the last lesson the learner
   left open in that level (when still allowed), otherwise its free/first open
   lesson. This is what makes «به همان جایی برمی‌گردی» true for lessons too. */
function levelSwitchLesson(lv) {
  if (!lv || !lv.episodes || !lv.episodes.length) return null;
  const last = (S.levelLast && S.levelLast[lv.id]) || null;
  if (last && lv.episodes.indexOf(last) !== -1 && canOpen(last)) return last;
  return levelEntryLesson(lv);
}
function setLevelState(id) {
  if (!validLevel(id)) return false;
  browseLevel = id;
  return true;
}
function resetLibraryFilter() {
  epQuery = ''; epMode = 'all'; epAnchor = false;
  const srch = $('#epSearch');
  if (srch) srch.value = '';
}
/* Library level switch filters ONLY the course list: the open lesson (EPID),
   its audio and any in-progress practice/vocab session stay untouched. */
function filterLibraryLevel(id) {
  if (!validLevel(id)) return;
  const changed = browseLevel !== id;
  setLevelState(id);
  if (changed) resetLibraryFilter();
  renderLevelSwitch();
  if (view === 'episodes') renderEpisodes();
  paintNav(view);
  if (changed) window.scrollTo({ top: 0, behavior: 'instant' });
  tapHaptic(8);
}
function pickLevel(id, opts) {
  if (!validLevel(id)) return;
  const o = opts || {};
  setLevelState(id);
  resetLibraryFilter();
  noteLevelReady();
  renderLevelSwitch();

  if (o.fromSheet) {
    /* noHistBack:true + explicit navigation below keeps browser history clean:
       the modal history entry is replaced rather than popped asynchronously. */
    closeLevelSheet({ noHistBack: true });
    if (view === 'episodes') {
      renderEpisodes();
      paintNav(view);
      window.scrollTo({ top: 0, behavior: 'instant' });
    } else {
      go('episodes', { tabSwitch: true });
    }
    tapHaptic(8);
    return;
  }

  /* Selecting a level from #v-levels opens that level's lesson list so the
     learner immediately picks the lesson they want. */
  if (view === 'levels') {
    go('episodes');
    tapHaptic(8);
    return;
  }

  if (view === 'episodes') filterLibraryLevel(id);
  else go('episodes', { tabSwitch: true });
}

/* Minutes of audio in a level. A card that says "20 lessons" is abstract; the
   same card saying "۱ ساعت و ۵ دقیقه" is a promise a buyer can weigh. Lessons
   that are listed but not loaded yet contribute nothing, which is the honest
   answer — the number can only grow as content lands. */
function levelMinutes(lv) {
  if (!lv || !lv.episodes) return 0;
  let sec = 0;
  lv.episodes.forEach(id => {
    const e = EPISODES.find(x => x.id === id);
    if (e && e.meta && e.meta.duration) sec += e.meta.duration;
  });
  return sec / 60;
}
function fmtMinutes(mins) {
  /* a 29-second lesson rounded to «۰ دقیقه» reads as a bug, not as a short
     lesson — the first lesson of A1 is exactly that long */
  if (mins > 0 && mins < 1) return fa(Math.max(1, Math.round(mins * 60))) + ' ثانیه';
  const m = Math.round(mins);
  if (m < 60) return fa(m) + ' دقیقه';
  const h = Math.floor(m / 60), r = m % 60;
  return r ? fa(h) + ' ساعت و ' + fa(r) + ' دقیقه' : fa(h) + ' ساعت';
}

function renderLevels() {
  const box = $('#lvList');
  if (!box) return;
  if (!hasLevels()) { box.innerHTML = ''; return; }
  const eb = $('#lvEyebrow'), hd = $('#levelsHeading');
  if (eb) eb.textContent = 'سطح‌ها';
  if (hd) hd.textContent = 'سطح مورد نظرت را انتخاب کن';
  box.innerHTML = levelRowsHTML();
  $$('#lvList .lv-row').forEach(b => { b.onclick = () => pickLevel(b.dataset.lv); });
}

function levelRowsHTML() {
  return LEVELS.map((lv, i) => {
    const n = lv.episodes.length;
    const mins = levelMinutes(lv);
    const meta = n ? `${fa(n)} درس · ${fmtMinutes(mins)}` : 'به‌زودی';
    const recTag = i === 0 ? '<span class="lv-rec">پیشنهادی برای شروع</span>' : '';
    return '<li><button class="lv-row" data-lv="' + esc(lv.id) + '">'
      + '<span class="lv-code">' + esc(lv.code) + '</span>'
      + '<span class="lv-body">'
      +   '<span class="lv-name">' + esc(lv.fa) + recTag + '</span>'
      +   '<span class="lv-desc">' + esc(lv.desc) + '</span>'
      +   '<span class="lv-meta">' + meta + '</span>'
      + '</span>'
      + '<svg class="lv-chev" viewBox="0 0 9 14" aria-hidden="true">'
      +   '<path d="M7.5 1L1.5 7l6 6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>'
      + '</svg>'
      + '</button></li>';
  }).join('');
}

function renderLevelSheetRows() {
  const list = $('#lvlSheetList');
  if (!list || !hasLevels()) return;
  list.innerHTML = levelRowsHTML();
  $$('.lv-row', list).forEach(b => { b.onclick = () => pickLevel(b.dataset.lv, { fromSheet: true }); });
}

function renderLevelSwitch() {
  /* the switch lives on the course list, painting every mount point */
  const boxes = $$('[data-lvl-switch]');
  if (!boxes.length) return;
  if (!hasLevels()) { boxes.forEach(b => { b.innerHTML = ''; }); return; }
  const activeLv = currentLevel();
  const activeId = activeLv ? activeLv.id : LEVELS[0].id;
  const idx = Math.max(0, LEVELS.findIndex(lv => lv.id === activeId));
  const html = LEVELS.map((lv, i) =>
    '<button role="tab" data-lv="' + esc(lv.id) + '" data-i="' + i + '"'
    + ' aria-selected="' + (lv.id === activeId) + '">'
    + '<span class="c">' + esc(lv.code) + '</span>'
    + '<span class="n">' + esc(lv.fa) + '</span></button>').join('')
    + '<span class="mark" style="--i:' + idx + '" aria-hidden="true"></span>';
  boxes.forEach(box => {
    box.innerHTML = html;
    const filterOnly = box.hasAttribute('data-filter-only');
    $$('button', box).forEach(b => {
      b.onclick = () => filterOnly ? filterLibraryLevel(b.dataset.lv)
        : pickLevel(b.dataset.lv, {});
    });
  });
}

/* =========================================================
   TRIAL / FULL VERSION
   ---------------------------------------------------------
   The store build is a trial: one free sample lesson per level is free, the
   rest sit behind a one-time store purchase. Which lesson that is comes from
   levels.js (`free`, else `episodes[0]`) — see isFreeEp() below. A1's free
   sample is `a1-10`, never assumed to be the level's first lesson. The browser build has no billing
   bridge at all, so it stays wide open — that is what the preview and the
   standalone file are for. `?trial=1` forces the locked state in a browser
   so the paywall can be reviewed without the app shell.
   ========================================================= */
const BILLING = (() => {
  try {
    if (typeof AndroidHost !== 'undefined' && AndroidHost
        && typeof AndroidHost.isUnlocked === 'function') return AndroidHost;
  } catch (e) { /* not running inside the app shell */ }
  return null;
})();

/* The store name is a property of the build, not of the page: the native
   bridge reports which market this APK came from, so one copy of this file
   serves both store builds. */
const STORE = (() => {
  try {
    if (typeof AndroidHost !== 'undefined' && AndroidHost
        && typeof AndroidHost.storeName === 'function') {
      const n = AndroidHost.storeName();
      if (n) return n;
    }
  } catch (e) { /* not running inside the app shell */ }
  return 'فروشگاه';
})();

const TRIAL = !!BILLING || /(?:^|[?&])trial=1(?:&|$)/.test(location.search);
let UNLOCKED = BILLING ? !!BILLING.isUnlocked() : false;
let PRICE = BILLING ? String(BILLING.price() || '') : '';

function epNo(id) { return parseInt(String(id).replace(/[^0-9]/g, ''), 10) || 0; }
/* A lesson is free when levels.js says so: its `free` id (episodes[0] fallback
   when `free` is absent) via isFreeLesson() — never assumed to be episodes[0]
   in app.js (A1's free lesson is a1-10). */
function isFreeEp(id) {
  return typeof isFreeLesson === 'function' && isFreeLesson(id);
}
function canOpen(id) { return !TRIAL || UNLOCKED || isFreeEp(id); }
/* Full access means the store says the app is bought, or this build has no
   trial gate at all (the web preview). Every "buy the full version" entry
   point checks this: once the learner owns the app there is nothing left to
   sell, so the paywall row, the licence card and the welcome offer disappear
   and the purchase sheet refuses to open. Lessons stay open through canOpen(). */
function hasFullAccess() { return UNLOCKED || !TRIAL; }

function loadEpisode(id, first) {
  /* one gate, here, so the episode list, the drawer and a saved session all
     go through the same check */
  if (!canOpen(id)) { openPaywall(); return; }
  const ep = EPISODES.find(e => e.id === id) || EPISODES.find(e => e.id === libraryOpenLesson()) || EPISODES[0];
  if (!ep) return;
  EPID = ep.id; EP = ep;
  META = ep.meta; LINES = ep.lines; CHUNKS = ep.chunks; VOCAB = ep.vocab;
  QUIZ = ep.quiz; SCRAMBLE = ep.scramble; NOTES = ep.notes;
  SPEAK_TASKS = ep.speak; DICTATION_MIN = ep.dictMin || 75;
  D = storeFor(EPID);
  S.active = EPID;
  /* remember each course's place separately from the one global S.active */
  const lvOfLessonNow = levelFor(EPID);
  if (lvOfLessonNow) {
    browseLevel = lvOfLessonNow.id;
    if (!S.levelLast) S.levelLast = {};
    S.levelLast[lvOfLessonNow.id] = EPID;
  }
  save();

  /* reset every view's transient state */
  nowIdx = -2; vFilter = 'due'; dictPool = []; shIdx = 0; chunkTag = 'همه';
  qIdx = 0; qOrder = []; qMode = 'mcq'; closePractice();
  resetVocabSessions(); buildQueue();

  renderEpisodeChrome();
  renderTranscript(); markNow(0);
  /* the level's own defaults arrive with the lesson: translation visibility and
     rate are per level, so they are re-applied on every load, not just at boot */
  applyLevelSettings();
  renderChunks(); renderNotes(); renderVocab(); renderPractice(); renderHome();
  renderDeskTabs();
  if (view === 'episodes') renderEpisodes();
  if (view === 'progress') renderProgress();
  setEpisodeMedia();
  if (!first) toast(META.epLabel + ' بارگذاری شد');
}

function renderEpisodeChrome() {
  /* the top app bar's subtitle carries the episode, and the drawer needs to
     know which episode row is current — paintNav covers both */
  if (typeof paintNav === 'function') paintNav(view);
  const t = $('#asTitle'), s = $('#asSub');
  if (t) t.textContent = META.titleFa || META.title;
  if (s) s.textContent = META.show + ' · Episode ' + META.episode;
  /* the square badge carries the publisher, and it used to be hard-wired to the
     All Ears English monogram — which then sat on a VOA lesson. Public-domain
     lessons show VOA and the level code; the legacy episodes keep the original. */
  const an = $('#npArtName'), am = $('#npArtMark');
  if (an && am) {
    const voa = META.license === 'public-domain';
    an.textContent = voa ? 'VOA' : 'ALL EARS';
    am.innerHTML = voa ? esc(META.level || 'VOA') : 'AE<span>.</span>';
  }
  const lm = $('#listenMeta');
  if (lm) lm.textContent = `درس ${fa(posInLevel(EPID))} · ${fa(VOCAB.length)} واژه · ${fa(CHUNKS.length)} عبارت`;
  const hk = $('#heroKicker'), ht = $('#heroTitle'), hs = $('#heroSub');
  /* the card's label is the lesson's address, level included: «درس ۱» alone
     cannot tell an A1 learner whether they are looking at the start of the
     course or at lesson 31 of C1 */
  const hkLv = levelFor(EPID);
  if (hk) hk.textContent = (hkLv ? hkLv.code + ' · ' : '') + 'درس ' + fa(posInLevel(EPID));
  if (ht) ht.textContent = META.title;
  if (hs) hs.textContent = META.titleFa || META.title;
  /* the publisher line used to be hard-wired to All Ears English, so a VOA
     lesson on the home screen carried the wrong show name above its title */
  const hsw = $('#heroShow');
  if (hsw) hsw.textContent = META.show || 'All Ears English';
  const hm = $('#homeEpisodeMeta');
  if (hm) hm.innerHTML = `<span>${fmtMinutes(META.duration / 60)}</span><span>${fa(VOCAB.length)} واژه</span><span>${fa(CHUNKS.length)} اصطلاح</span>`;
  document.title = META.epLabel + ' · آموزش انگلیسی با پادکست';
  const about = $('#aboutCard');
  if (about) {
    /* Inside the WebView the link gets no target="_blank": the app has no window
       handler, so the click is dropped and the link looks dead. A plain href
       navigates, and MainActivity hands every non-local URL to the phone's own
       browser instead of loading it here — otherwise the app would be replaced
       by a page with no back button. In a plain browser (standalone.html) a new
       tab is still the right behaviour, so the attribute stays there. */
    const inApp = typeof AndroidHost !== 'undefined';
    about.innerHTML = `
      <p class="sub">${esc(META.about || '')}</p>
      <div class="row mt">${(META.hostChips || []).map(h => `<span class="chip">${esc(h)}</span>`).join('')}</div>
      <div class="row mt">
        <a class="btn sm" href="${META.site}"${inApp ? '' : ' target="_blank" rel="noopener"'}>سایت پادکست ↗</a>
      </div>
      <p class="muted mt-s">${esc(META.credit || '')}</p>`;
  }
}

/* SM-2 lite. grade: 0=again 3=hard 4=good 5=easy */
function srsUpdate(c, grade) {
  if (grade === 0) {
    c.lapses = (c.lapses || 0) + 1; c.reps = 0; c.interval = 1;
    c.ease = Math.max(1.3, c.ease - 0.2);
  } else {
    c.reps = (c.reps || 0) + 1;
    if (c.reps === 1) c.interval = grade === 3 ? 1 : grade === 4 ? 1 : 3;
    else if (c.reps === 2) c.interval = grade === 3 ? 3 : grade === 4 ? 4 : 7;
    else c.interval = Math.round(c.interval * c.ease * (grade === 3 ? 0.8 : grade === 4 ? 1 : 1.3));
    c.ease = clamp(c.ease + (grade === 5 ? 0.12 : grade === 4 ? 0.02 : -0.12), 1.3, 3.0);
  }
  c.interval = clamp(c.interval, 1, 180);
  c.due = addDays(c.interval); c.last = todayKey();
  return c.interval;
}

/* =========================================================
   MEDIA LAYER
   The show's own RSS audio, played by a plain <audio> element.
   That works from file://, inside sandboxed preview iframes and behind
   proxies — which is why the app carries no embedded video player.
   ========================================================= */
const PL = {
  audio: null,
  segEnd: 0, curSeg: null, loop: false, timer: null, seeking: false, loadToken: 0
};

function mediaEl() { return PL.audio; }
function mediaCurrent() {
  return PL.audio ? (PL.audio.currentTime || 0) : 0;
}
function mediaDuration() {
  const d = PL.audio && PL.audio.duration;
  return (d && isFinite(d) && d > 0) ? d : META.duration;
}
function mediaPlaying() {
  return !!(PL.audio && !PL.audio.paused && !PL.audio.ended);
}

/* Keep the phone screen on while an episode is playing.
   In a browser there is nothing to do (the page is only visible when the
   screen is already on); inside the Android shell the host holds
   FLAG_KEEP_SCREEN_ON for as long as we ask it to. */
function setKeepAwake(on) {
  try {
    if (window.AndroidHost && typeof AndroidHost.keepAwake === 'function') {
      AndroidHost.keepAwake(!!on);
    }
  } catch (e) { /* not in the native shell — ignore */ }
}
/* the native side asks this when the app returns to the foreground */
window.appIsPlaying = () => mediaPlaying();

/* =========================================================
   Word pronunciation
   ---------------------------------------------------------
   Each card carries `say` — a URL resolved at build time from Google's
   dictionary CDN (the same recordings the dictionary API serves, fetched
   directly). One request, about half a second, cached for a year.

   Resolving at build time is the whole point. The dictionary API sits behind
   Cloudflare and answers a miss with a 20-second hang and a 522, so probing
   candidate words at runtime is what made this button take 40 seconds.

   A card with no URL — one of the few words Google does not record, or a newly
   added episode — goes straight to the phone's own en-US voice, which is
   instant. There is deliberately no runtime guessing: a failed media load in
   the WebView takes seconds to give up, so probing filenames makes the button
   feel broken even when it eventually succeeds.
   ========================================================= */
function sayBase(en) {
  return String(en).toLowerCase()
    .replace(/\u2019/g, "'")
    .replace(/\.\.\./g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\//g, ' ')
    .replace(/[^a-z' ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(to|a|an|the)\s+/, '');
}

let sayEl = null, sayPre = null, sayToken = 0;
const sayPreloaded = new Set();

function sayAudio() {
  if (!sayEl) { sayEl = new Audio(); sayEl.preload = 'auto'; }
  return sayEl;
}

/* warm the cache the moment a card appears, so the tap itself is instant */
function sayPreload(url) {
  if (!url || sayPreloaded.has(url)) return;
  sayPreloaded.add(url);
  try {
    if (!sayPre) { sayPre = new Audio(); sayPre.preload = 'auto'; }
    sayPre.src = url;
    sayPre.load();
  } catch (e) { /* nothing we can do */ }
}

function sayStop() {
  sayToken++;
  if (sayEl) { try { sayEl.pause(); } catch (e) {} }
}

function saySpeak(text) {
  try {
    if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) return false;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-US'; u.rate = 0.92;
    const vs = speechSynthesis.getVoices() || [];
    const v = vs.find(x => /^en[-_]US/i.test(x.lang)) || vs.find(x => /^en/i.test(x.lang));
    if (v) u.voice = v;
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
    return true;
  } catch (e) { return false; }
}

/* Android loads the voice list asynchronously; touch it once so the first tap
   already knows which American voice to use. */
function warmVoices() {
  try { if (window.speechSynthesis) speechSynthesis.getVoices(); } catch (e) {}
}

/* ---------- where a word's audio actually comes from ----------
   Three layers, tried in order:

     1. `say`  — a human recording baked into the vocabulary card at build
                 time (Google's dictionary CDN). The best quality of the
                 three, but only dictionary headwords have one, and it needs
                 the network.
     2. clip   — a Piper-generated clip shipped inside the app, one per word
                 the bundled episodes actually use. Instant, offline, complete.
     3. device — the phone's own text-to-speech, as a last resort.

   The clip layer is what closes the coverage gap. The CDN alone left about
   half the transcript words with nothing but a synthetic fallback, and the
   runtime filename probe it used for them 404'd more often than it hit. */
function clipKey(text) {
  return String(text).toLowerCase()
    .replace(/[^a-z0-9 ]+/g, '')
    .trim()
    .replace(/\s+/g, '_');
}
function clipUrl(text) {
  const k = clipKey(text);
  if (!k) return null;
  // read the bare identifier, not window.WORD_AUDIO — the index may be
  // declared either way and a top-level `const` never lands on window
  const index = (typeof WORD_AUDIO !== 'undefined') ? WORD_AUDIO : null;
  if (!index || !index.has(k)) return null;
  return 'audio/words/' + k + '.aac';
}
/* The dictionary CDN sounds better than the baked clip, but only when we are
   actually online — offline it is a slow failure, so we skip it entirely
   rather than make the user wait for it to give up. */
function online() { return navigator.onLine !== false; }

/* ---------- which recording the vocabulary cards speak with ----------
   Two of the layers above are real recordings and the user gets to choose
   between them on the cards:

     online — Google's human recording. Better, but needs the network.
     piper  — the clip baked into the app. Instant, works with no connection.

   Whichever is chosen, the other stays in the chain as a fallback, so a card
   is never silent just because the preferred source is unreachable. */
/* Piper is the default: it is the copy that ships inside the app, so it works
   on a plane, in the underground, and with no account. The human recording on
   the CDN is the better-sounding option, but it is the one that can fail. */
const SAY_SRC_DEFAULT = 'piper';
function saySrcPref() {
  const v = S.settings.saySrc;
  return v === 'online' ? 'online' : SAY_SRC_DEFAULT;
}
function setSaySrcPref(v) {
  S.settings.saySrc = v === 'online' ? 'online' : 'piper';
  save();
}
/* ordered candidate list for one word */
function saySourcesFor(en, baked) {
  const clip = clipUrl(en);
  const net = (baked && online()) ? baked : null;
  return saySrcPref() === 'piper' ? [clip, net] : [net, clip];
}

/* Walk the candidate list; the first source that actually decodes wins.
   Every attempt is guarded so a source that both fires `error` and rejects
   `play()` cannot advance the chain twice. Falsy entries are skipped rather
   than treated as the end of the list. */
function sayChain(sources, btn, onFail) {
  const a = sayAudio();
  const token = ++sayToken;
  if (btn) btn.classList.add('busy');

  const finish = (ok) => {
    if (token !== sayToken) return;
    a.onerror = null; a.oncanplay = null;
    if (btn) btn.classList.remove('busy');
    if (!ok) onFail();
  };

  let i = 0;
  const attempt = () => {
    if (token !== sayToken) return;
    let src = null;
    while (i < sources.length && !src) src = sources[i++];
    if (!src) { finish(false); return; }
    let settled = false;
    const next = () => { if (settled) return; settled = true; attempt(); };
    a.onerror = next;
    a.oncanplay = () => { if (settled) return; settled = true; finish(true); };
    a.src = src;
    try { a.currentTime = 0; } catch (e) {}
    const pr = a.play();
    if (pr && pr.catch) pr.catch(next);
  };
  attempt();
}

function sayWord(en, btn, baked) {
  sayChain(saySourcesFor(en, baked), btn, () => {
    if (!saySpeak(sayBase(en))) toast('تلفظ این واژه پیدا نشد');
  });
}

/* ---------- the "online / Piper" switch on the cards ---------- */
function initSaySrc() {
  const box = $('#saySrcBox');
  if (!box) return;

  const paint = () => {
    const cur = saySrcPref();
    $$('#saySrcBox .sss-opt').forEach(b => b.classList.toggle('on', b.dataset.src === cur));
    const note = $('#sssNote');
    if (!note) return;
    if (cur === 'online') {
      note.textContent = online()
        ? 'ضبط انسانی گوگل پخش می‌شود؛ اگر در دسترس نباشد، Piper جایگزین می‌شود.'
        : 'الان آفلاین هستی — خودکار روی Piper می‌افتد.';
    } else {
      note.textContent = 'کلیپ‌های Piper داخل خود اپ — بدون اینترنت و همیشه یکدست.';
    }
  };

  $$('#saySrcBox .sss-opt').forEach(b => {
    b.onclick = () => {
      if (saySrcPref() === b.dataset.src) return;
      setSaySrcPref(b.dataset.src);
      paint();
      toast(b.dataset.src === 'piper' ? 'صدای Piper انتخاب شد' : 'پخش آنلاین انتخاب شد');
    };
  });
  window.addEventListener('online', paint);
  window.addEventListener('offline', paint);
  paint();
}
/* ---------- transcript word popup ---------- */
function lookupVocabWord(word) {
  if (!VOCAB || !word) return null;
  const w = String(word).toLowerCase().trim();
  return VOCAB.find(v => sayBase(v.en) === w)
    || VOCAB.find(v => sayBase(v.en).split(' ').includes(w))
    || null;
}
function initWordMenu() {
  const menu = $('#wordMenu');
  if (!menu) return;
  menu.addEventListener('click', (e) => {
    e.stopPropagation();
    const btn = e.target.closest('button');
    if (!btn) return;
    const word = menu.dataset.word;
    if (!word) return;
    if (btn.dataset.act === 'say') {
      playTranscriptWord(word);
      return;
    }
    if (btn.dataset.act === 'copy') {
      try { navigator.clipboard.writeText(word); toast('کپی شد'); } catch (e) { toast('کپی نشد'); }
      menu.style.display = 'none';
    }
  });
}
function initWordClicks() {
  const handler = (e) => {
    const cw = e.target.closest('.cw');
    if (!cw) return;
    e.stopPropagation();
    tapHaptic(6);
    playTranscriptWord(cw.dataset.w);
    showWordMenu(e, cw.dataset.w);
  };
  $('#trList').addEventListener('click', handler);
  $('#nowLine').addEventListener('click', handler);
}
function showWordMenu(ev, word) {
  const menu = $('#wordMenu');
  if (!menu) return;
  menu.dataset.word = word;
  const v = lookupVocabWord(word);
  const enEl = $('#wpEn'), ipaEl = $('#wpIpa'), faEl = $('#wpFa');
  if (enEl) enEl.textContent = v ? v.en : word;
  if (ipaEl) {
    if (v && v.ipa) { ipaEl.textContent = '/' + v.ipa + '/'; ipaEl.hidden = false; }
    else ipaEl.hidden = true;
  }
  if (faEl) {
    if (v && v.fa) { faEl.textContent = v.fa; faEl.hidden = false; }
    else faEl.hidden = true;
  }
  menu.style.display = 'flex';
  menu.style.left = '0px'; menu.style.top = '0px';

  /* Measure the menu instead of assuming its size, and keep it inside the
     viewport. Opening below a word near the bottom of the screen used to put
     the whole menu off-screen — which looks exactly like a word that has no
     pronunciation at all. Flip above the word when there is no room below. */
  const r = ev.target.getBoundingClientRect();
  const mw = menu.offsetWidth || 180;
  const mh = menu.offsetHeight || 86;

  const left = Math.max(10, Math.min(window.innerWidth - mw - 10, r.left + r.width / 2 - mw / 2));
  let top = r.bottom + 8;
  if (top + mh > window.innerHeight - 10) top = Math.max(10, r.top - mh - 8);

  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
  const hide = (e) => { if (!menu.contains(e.target)) { menu.style.display = 'none'; document.removeEventListener('click', hide); } };
  setTimeout(() => document.addEventListener('click', hide), 10);
}
function playTranscriptWord(word) {
  /* The baked clip comes first: it is instant, offline, and gives every word
     the same voice. The CDN is only worth a try when there is no clip and we
     are actually online. */
  const sources = [];
  const clip = clipUrl(word);
  if (clip) sources.push(clip);
  else if (online()) {
    sources.push('https://ssl.gstatic.com/dictionary/static/sounds/oxford/'
      + encodeURIComponent(clipKey(word)) + '--_us_1.mp3');
  }
  sayChain(sources, null, () => saySpeak(word));
}

function mediaSeek(t) {
  if (PL.audio) { try { PL.audio.currentTime = t; } catch (e) {} }
  syncTranscript();     // the light jumps with the seek instead of a frame later
  npPush(true);
}
/* Jump a fixed number of seconds from the current position. A manual jump
   cancels any sentence stop boundary (and the repeat segment) and keeps the
   play/pause state as it was: playing stays playing, paused stays paused. */
function mediaSkipBy(sec) {
  const d = mediaDuration();
  let t = mediaCurrent() + (Number(sec) || 0);
  if (!isFinite(t) || t < 0) t = 0;
  if (d && t > d - 0.4) t = Math.max(0, d - 0.4);
  PL.segEnd = 0;
  mediaSeek(t);
  paintTimes();
}
function mediaPlay() {
  setKeepAwake(true);
  NP.armed = true;                     // the car only hears about an episode once it is actually playing
  if (PL.audio) {
    try {
      const p = PL.audio.play();
      if (p && p.catch) p.catch(() => {});
    } catch (e) {}
  }
}
function mediaPause() {
  setKeepAwake(false);
  if (PL.audio) { try { PL.audio.pause(); } catch (e) {} }
}
/* A full stop, not a pause: the lesson goes back to its first second and the
   mini player has nothing left to show. Used when the listen screen is left and
   by the mini player's close button. */
function mediaStop() {
  mediaPause();
  PL.segEnd = 0;
  PL.curSeg = null;
  restoreTempRate();
  mediaSeek(0);
  paintTimes();
}
function mediaSetRate(r) {
  if (PL.audio) { try { PL.audio.playbackRate = r; } catch (e) {} }
}

/* =========================================================
   Car / Bluetooth (AVRCP)
   ---------------------------------------------------------
   The audio is played by this WebView, so the phone's Bluetooth stack has no
   idea an episode is running: the head unit would show an empty screen and the
   steering-wheel buttons would do nothing.

   The Android shell keeps a MediaSession that mirrors the player. This side
   pushes the episode up to it and receives the head unit's commands back:

     play / pause        → the same play and pause the on-screen buttons use
     next / previous     → ten seconds forward / back, not another episode

   Every call is guarded: in a plain browser `AndroidHost` does not exist and
   all of this is inert.
   ========================================================= */
const NP = { armed: false, title: '', dur: -1, playing: null, pos: -1 };
const NP_SEEK = 10;

function npHost() {
  const h = window.AndroidHost;
  return (h && typeof h.setNowPlaying === 'function') ? h : null;
}

/* Push the current episode up to the MediaSession.
   `force` re-sends everything; otherwise only a changed title/duration or a
   flipped play state or a position that drifted by 3 s goes over the bridge —
   the head unit interpolates the position on its own in between. */
function npPush(force) {
  const host = npHost();
  if (!host || !NP.armed || !META) return;
  try {
    const dur = Math.round(mediaDuration() * 1000);
    const pos = Math.round(mediaCurrent() * 1000);
    const playing = mediaPlaying();
    if (force || META.title !== NP.title || dur !== NP.dur) {
      host.setNowPlaying(META.title || '', META.show || '', META.epLabel || '', dur);
      NP.title = META.title; NP.dur = dur;
    }
    if (force || playing !== NP.playing || Math.abs(pos - NP.pos) > 3000) {
      host.setPlaybackState(playing, pos);
      NP.playing = playing; NP.pos = pos;
    }
  } catch (e) { /* older shell without the bridge — ignore */ }
}

/* ---- commands arriving from the head unit ---- */
window.nativePlay = () => {
  NP.armed = true;
  PL.segEnd = 0;                     // a car command means "keep going", not "stop at the sentence"
  mediaPlay();
};
window.nativePause = () => {
  PL.segEnd = 0;
  mediaPause();
};
window.nativeSeekBy = (sec) => {
  mediaSkipBy(Number(sec) || 0);   // clamps to the episode and pushes the new position up
};
window.nativeSeekTo = (t) => {
  const at = Number(t) || 0;
  PL.segEnd = 0;
  mediaSeek(at < 0 ? 0 : at);
  paintTimes();
};


const sources = () => [META.audioUrl, META.audioUrlRemote].filter(Boolean);
let srcIdx = 0;

/* Load the audio as a local Blob first. A Blob URL is always fully seekable,
   whereas many simple static servers (python3 -m http.server included) do not
   implement HTTP range requests — and without them, seeking is silently ignored. */
async function loadAudio() {
  const list = sources();
  const token = ++PL.loadToken;
  try {
    const res = await fetch(list[0]);
    if (!res.ok) throw new Error('http ' + res.status);
    const blob = await res.blob();
    if (blob.size < 2048) throw new Error('too small');
    if (token !== PL.loadToken) return;      // a newer episode was picked meanwhile
    if (PL.objectUrl) URL.revokeObjectURL(PL.objectUrl);
    PL.objectUrl = URL.createObjectURL(blob);
    PL.audio.src = PL.objectUrl;
    return;
  } catch (e) {
    /* file:// or a blocked fetch — the plain src still works and is seekable there */
  }
  if (token !== PL.loadToken) return;
  PL.audio.src = list[srcIdx++];
}

/* switch the whole audio source over to the episode now selected */
function setEpisodeMedia() {
  if (!PL.audio) return;
  mediaPause();
  PL.segEnd = 0; PL.curSeg = null; PL.loop = false;
  const lb = $('#btnLoop'); if (lb) lb.classList.remove('primary');
  srcIdx = 0;
  NP.title = '';                       // force the new episode's title out to the head unit
  loadAudio();
  paintTimes();
  setPlayLabel();
}

let activeChunkId = null;
function clearChunkPlaying() {
  if (!activeChunkId) return;
  activeChunkId = null;
  $$('#chunkList .chunk.playing').forEach(el => el.classList.remove('playing'));
}

function initMedia() {
  PL.audio = $('#audioEl');
  if (!PL.audio) return;
  PL.audio.addEventListener('loadedmetadata', () => {
    paintTimes();
    $('#audioWarn').classList.add('hidden');
    npPush(true);                       // the real duration is known only now
    /* assigning .src resets playbackRate to 1, so the level's rate has to be
       re-applied after every load — otherwise A1 plays at 1× and the setting
       looks like it does nothing */
    mediaSetRate(pref('rate') || 1);
  });
  PL.audio.addEventListener('timeupdate', paintTimes);
  PL.audio.addEventListener('play', () => { setPlayLabel(); setWave(true); setKeepAwake(true); npPush(true); updateMini(); });
  PL.audio.addEventListener('pause', () => { noteHeard(); setPlayLabel(); setWave(false); setKeepAwake(false); clearChunkPlaying(); npPush(true); updateMini(); });
  PL.audio.addEventListener('ended', () => { noteHeard(); setPlayLabel(); setWave(false); setKeepAwake(false); clearChunkPlaying(); npPush(true); updateMini(); });
  PL.audio.addEventListener('error', () => {
    const list = sources();
    if (PL.objectUrl) { PL.objectUrl = null; }
    if (srcIdx < list.length) { PL.audio.src = list[srcIdx++]; PL.audio.load(); }
    else audioFailed();
  });
  /* Switching browser tabs ends the lesson completely — whether it was playing
     or paused, the same way: the sound stops, the position goes back to the
     start and the mini player is dismissed. A lesson left open in a background
     tab is not a session to come back to.

     Inside the Android shell the same event fires when the screen is locked
     (or the app is sent to the background). That is how people listen: if the
     Listen tab is the one playing, the sound simply keeps going and the lock
     screen / notification controls take over. Any other case still stops. */
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return;
    if (IN_APP && view === 'listen' && mediaPlaying()) return;
    mediaStop();
    updateMini();
  });
  PL.audio.preload = 'auto';
  loadAudio();
  startTick();
}
/* the transport and the mini bar draw a glyph rather than a word, so the
   play control can read as one shape at any size */
const GLYPH_PLAY = '<svg class="g-play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8.4 6.05 18.7 12 8.4 17.95z" fill="currentColor" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>';
const GLYPH_PAUSE = '<svg class="g-pause" viewBox="0 0 24 24" aria-hidden="true"><rect x="6.9" y="5.5" width="3.8" height="13" rx="1.3" fill="currentColor"/><rect x="13.3" y="5.5" width="3.8" height="13" rx="1.3" fill="currentColor"/></svg>';
function setPlayLabel() {
  const playing = mediaPlaying();
  const b = $('#btnPlay');
  if (b) {
    b.innerHTML = playing ? GLYPH_PAUSE : GLYPH_PLAY;
    b.setAttribute('aria-label', playing ? 'توقف پخش' : 'پخش');
    b.classList.toggle('playing', playing);
  }
  const m = $('#miniPlay'); if (m) m.innerHTML = playing ? GLYPH_PAUSE : GLYPH_PLAY;
}
/* the line in the player carries the "live" cue now that the waveform is gone */
function setWave(on) { const w = $('#nowLine'); if (w) w.classList.toggle('on', !!on); }

function audioFailed() {
  const w = $('#audioWarn');
  if (!w || w.dataset.done === '1') return;
  w.dataset.done = '1';
  w.className = 'empty mt';
  w.innerHTML = `${EMPTY_GLYPH.audio}
    فایل صوتی بارگذاری نشد.<br>
    فایل <b class="ltr">${esc(META.audioUrl)}</b> باید کنار بقیهٔ فایل‌های اپ باشد —
    اگر پوشه را جابه‌جا کرده‌ای، همان‌جا بگذارش.
    <div class="row mt" style="justify-content:center">
      <button class="btn sm primary" id="audioRetry">تلاش دوباره</button>
      <a class="btn sm" href="${META.audioUrlRemote}" target="_blank" rel="noopener">پخش آنلاین ↗</a>
    </div>`;
  $('#audioRetry').onclick = () => {
    w.className = 'hidden'; w.dataset.done = '';
    srcIdx = 0;
    loadAudio();
  };
}

/* --- unified segment playback ---
   `b` is the end of the sentence. Navigation — the previous/next buttons and a
   tap on a transcript line — passes keepGoing, so playback rolls on into the
   following line instead of stopping there. Practice drills and phrase clips
   omit it and still stop at the end of the clip. */
function playSeg(a, b, keepLoop, keepGoing) {
  markNow(a);
  if (!keepLoop) { PL.loop = false; $('#btnLoop').classList.remove('primary'); }
  PL.segEnd = keepGoing ? 0 : (b || 0);
  PL.curSeg = { a, b };
  mediaSeek(a);
  mediaPlay();
}
function togglePlay() {
  if (mediaPlaying()) mediaPause();
  /* resuming must not cancel an active sentence repeat */
  else { PL.segEnd = (PL.loop && PL.curSeg) ? PL.curSeg.b : 0; mediaPlay(); noteLessonEngaged(); }
}
/* painting the rate and remembering it are two different jobs: the boot path
   has to show the level's default without writing it into the profile */
function applyRate(r) {
  $$('#speedBox button').forEach(b => b.classList.toggle('on', +b.dataset.r === r));
  mediaSetRate(r);
}
function setRate(r) {
  setPref('rate', r);
  applyRate(r);
}
/* «آهسته» is a one-off segment preview, not a rate preference: play at 0.6
   temporarily and restore the saved rate when the clip ends or normal play starts. */
function restoreTempRate() {
  if (!PL.tempRate) return;
  PL.tempRate = false;
  applyRate(pref('rate') || 1);
}
function playSlowSeg(a, b) {
  PL.tempRate = true;
  applyRate(0.6);
  playSeg(a, b, true);
}
function noteHeard() { if (D) { D.lastPlayedAt = Date.now(); save(); } }
function paintTimes() {
  const cur = mediaCurrent(), dur = mediaDuration();
  const pct = dur ? clamp(cur / dur * 100, 0, 100) : 0;
  /* furthest second actually heard while playing — the continue card's measure */
  if (D && mediaPlaying()) {
    const heard = Math.floor(cur);
    if (heard > (D.heardMax || 0)) { D.heardMax = heard; D.heardDur = dur || D.heardDur || 0; }
    D.lastPlayedAt = Date.now();
  }
  const durEl = $('#tDur'); if (durEl) durEl.textContent = fmtTime(dur);
  /* while a drag is active the preview owns the current time and both fills;
     this runs every 220 ms and used to snap the time label back to the live
     clock while the finger was still holding the bar */
  if (PL.seeking) return;
  const tc = $('#tCur'); if (tc) tc.textContent = fmtTime(cur);
  const fill = $('#seekFill'); if (fill) fill.style.width = pct + '%';
  const mf = $('#miniFill'); if (mf) mf.style.width = pct + '%';
  const mt = $('#miniTime'); if (mt) mt.textContent = fmtTime(cur) + ' / ' + fmtTime(dur);
}
function startTick() {
  clearInterval(PL.timer);
  PL.timer = setInterval(() => {
    const t = mediaCurrent();
    if (PL.segEnd && t >= PL.segEnd - 0.06) {
      if (PL.loop && PL.curSeg) mediaSeek(PL.curSeg.a);
      else { mediaPause(); PL.segEnd = 0; restoreTempRate(); }
    }
    /* the transcript is driven by the animation-frame loop (syncTranscript),
       which reads the clock with the sync lead — this tick must not touch it,
       or the two would fight over which line is lit at a boundary */
    paintTimes();
    npPush(false);                     // keeps the car's progress bar honest
  }, 220);
  startKaraoke();
}

/* ---------- appearance of the karaoke highlight ----------
   The background pill and the underline are styled separately, so the user
   can recolour each one and switch each one off on its own. */
const KW_DEFAULT = { bgOn: true, bg: '#c3d6b3', lineOn: false, line: '#41573d' };
/* the purple pair was the old default rather than a choice, so a profile still
   carrying it is moved onto the theme's sage — with the underline off, which
   is the calmer new default. A colour the user actually picked is left alone. */
const KW_LEGACY = { bg: '#cfc6fc', line: '#7c6ff5' };
function kw() {
  if (!S.settings.kw || typeof S.settings.kw !== 'object') S.settings.kw = Object.assign({}, KW_DEFAULT);
  else for (const k in KW_DEFAULT) if (S.settings.kw[k] === undefined) S.settings.kw[k] = KW_DEFAULT[k];
  const bg = String(S.settings.kw.bg).toLowerCase();
  const line = String(S.settings.kw.line).toLowerCase();
  if (bg === KW_LEGACY.bg || line === KW_LEGACY.line) {
    if (bg === KW_LEGACY.bg) S.settings.kw.bg = KW_DEFAULT.bg;
    if (line === KW_LEGACY.line) S.settings.kw.line = KW_DEFAULT.line;
    S.settings.kw.lineOn = false;
  }
  return S.settings.kw;
}
/* dark text on a light pill, white on a dark one — otherwise picking a dark
   colour makes the word unreadable */
function readableOn(hex) {
  const c = String(hex).replace('#', '');
  if (c.length !== 6) return '#22301f';
  const r = parseInt(c.slice(0, 2), 16), g = parseInt(c.slice(2, 4), 16), b = parseInt(c.slice(4, 6), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.62 ? '#22301f' : '#ffffff';
}
function applyKwStyle() {
  const k = kw(), rs = document.documentElement.style;
  rs.setProperty('--kw-bg', k.bgOn ? k.bg : 'transparent');
  rs.setProperty('--kw-line', k.lineOn ? k.line : 'transparent');
  rs.setProperty('--kw-text', k.bgOn ? readableOn(k.bg) : '#22301f');
}
function initKwControls() {
  const bgOn = $('#kwBgOn'); if (!bgOn) return;
  const bgC = $('#kwBgColor'), lnOn = $('#kwLineOn'), lnC = $('#kwLineColor');
  const paint = () => {
    const k = kw();
    bgOn.checked = k.bgOn; bgC.value = k.bg;
    lnOn.checked = k.lineOn; lnC.value = k.line;
    $('#kwBgWrap').classList.toggle('off', !k.bgOn);
    $('#kwLineWrap').classList.toggle('off', !k.lineOn);
  };
  const sync = () => {
    const k = kw();
    k.bgOn = bgOn.checked; k.bg = bgC.value;
    k.lineOn = lnOn.checked; k.line = lnC.value;
    paint(); applyKwStyle(); save();
  };
  [bgOn, bgC, lnOn, lnC].forEach(el => { el.addEventListener('input', sync); el.addEventListener('change', sync); });
  $('#kwReset').onclick = () => { S.settings.kw = Object.assign({}, KW_DEFAULT); paint(); applyKwStyle(); save(); };
  paint();
  applyKwStyle();
}

/* =========================================================
   NAV
   ========================================================= */
/* 24dp MD3 glyphs, drawn inline so the app stays offline and dependency-free.
   Emoji were doing this job before; they render differently on every platform
   and never sit on the MD3 grid, which is why a nav bar full of them reads as
   improvised. */
const ICON = {
  home: 'M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z',
  listen: 'M12 3a9 9 0 0 0-9 9v7a2 2 0 0 0 2 2h2a1 1 0 0 0 1-1v-6a1 1 0 0 0-1-1H5v-1a7 7 0 1 1 14 0v1h-2a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2a2 2 0 0 0 2-2v-7a9 9 0 0 0-9-9z',
  vocab: 'M7 2h13a2 2 0 0 1 2 2v13h-2V4H7V2zM4 6h13a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2zm0 2v13h13V8H4z',
  chunks: 'M4 4h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H8l-4 4V5a1 1 0 0 1 1-1zm2 3v2h12V7H6zm0 4v2h8v-2H6z',
  practice: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 3a7 7 0 1 1 0 14 7 7 0 0 1 0-14zm0 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8zm0 3a1 1 0 1 1 0 2 1 1 0 0 1 0-2z',
  episodes: 'M12 6.4C10.2 5.1 7.8 4.4 5 4.4a1 1 0 0 0-1 1v12.2a1 1 0 0 0 1 1c2.5 0 4.7.6 6.3 1.8a1 1 0 0 0 1.4 0c1.6-1.2 3.8-1.8 6.3-1.8a1 1 0 0 0 1-1V5.4a1 1 0 0 0-1-1c-2.8 0-5.2.7-7 2z',
  progress: 'M4 13h3.5v7H4zm6.2-5h3.5v12h-3.5zM16.5 4H20v16h-3.5z',
  notes: 'M6 3h12a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zm2 4v1.8h8V7H8zm0 4v1.8h8v-1.8H8zm0 4v1.8h5v-1.8H8z',
  levels: 'M12 3 1.5 8.5 12 14l10.5-5.5L12 3zm0 15.2-9.7-5.2-1.8 1L12 20.5l11.5-6.3-1.8-1L12 18.2z',
  tune: 'M3 17v2h6v-2H3zM3 5v2h10V5H3zm10 16v-2h8v-2h-8v-2h-2v6h2zM7 9v2H3v2h4v2h2V9H7zm14 4v-2H11v2h10zm-6-4h2V7h4V5h-4V3h-2v6z',
  download: 'M5 20h14v-2H5v2zM19 9h-4V3H9v6H5l7 7 7-7z',
  lock: 'M17 8h-1V6a4 4 0 0 0-8 0v2H7a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V10a2 2 0 0 0-2-2zm-7-2a2 2 0 0 1 4 0v2h-4V6zm2 12.5a2 2 0 1 1 0-4 2 2 0 0 1 0 4z',
  info: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z'
};
const svgIcon = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICON[name]}"/></svg>`;

/* The bar carries only what is true without a lesson: today, the course, the
   practice hub, the report. The four parts of the lesson being studied —
   transcript, words, chunks, notes — are not destinations; they are tabs
   inside the lesson, because none of them means anything on its own. */
const PRIMARY_TABS = [
  { id: 'home',     label: 'خانه' },
  { id: 'episodes', label: 'کتابخانه' },
  { id: 'progress', label: 'پیشرفت' }
];
const SECONDARY_TABS = [];
const TABS = PRIMARY_TABS.concat(SECONDARY_TABS);

/* Everything that belongs to the selected lesson shares one workspace. The
   main bar answers "which part of the app?"; this strip answers "which part
   of this lesson?" — including practice, which used to look unrelated. */
const DESK_TABS = [
  { id: 'listen',   label: 'گوش دادن', icon: 'listen',   sub: 'پخش درس و متن هم‌زمان' },
  { id: 'vocab',    label: 'واژه‌ها',  icon: 'vocab',    sub: 'فلش‌کارت‌های مرور' },
  { id: 'chunks',   label: 'عبارت‌ها', icon: 'chunks',   sub: 'عبارت‌های کلیدی گفت‌وگو' },
  { id: 'practice', label: 'تمرین',   icon: 'practice', sub: 'دیکته، سایه‌گویی و آزمون' },
  { id: 'notes',    label: 'نکته‌ها',  icon: 'notes',    sub: 'نکته‌های گرامری و فرهنگی' }
];
const DESK_IDS = DESK_TABS.map(t => t.id);
const VIEW_TITLE = {};
TABS.concat(DESK_TABS).forEach(t => { VIEW_TITLE[t.id] = t.label; });
VIEW_TITLE.notes = 'نکته‌ها';
VIEW_TITLE.levels = 'سطح‌ها';
VIEW_TITLE.about = 'دربارهٔ اپ';

let view = 'home';

function navButton(t, opts = {}) {
  const sub = opts.sub && t.sub ? `<span class="dsub">${t.sub}</span>` : '';
  return `<button type="button" data-tab="${t.id}"${opts.cls ? ` class="${opts.cls}"` : ''}>`
    + `<span class="nav-ind">${svgIcon(t.id)}</span>`
    + `<span class="nav-lbl">${t.label}</span>${sub}</button>`;
}

/* The drawer used to list the whole library — 152 rows with no level, no lock
   state and three separate numbering runs. That list is the job of the course
   tab, so the menu carries only the things no tab owns: the level, the full
   version, the backup, the settings that are not part of a lesson. */
const MENU_ROWS = [
  { id: 'level',    icon: 'levels',   label: 'سطح‌ها و درس‌ها',        sub: 'مرور پنج سطح A1 تا C1' },
  { id: 'settings', icon: 'tune',     label: 'تنظیمات صدا و متن',      sub: 'هم‌زمانی متن با صدا · رنگ هایلایت' },
  { id: 'paywall',  icon: 'lock',     label: 'نسخهٔ کامل',             sub: 'وضعیت خرید و بازیابی این دستگاه' },
  { id: 'backup',   icon: 'download', label: 'پشتیبان‌گیری و داده‌ها',  sub: 'خروجی فایل · بازیابی · شروع از صفر' },
  { id: 'about',    icon: 'info',     label: 'دربارهٔ اپ',              sub: 'منابع، مجوزها و نسخه' }
];

/* Every drawer row is either a modal action or a modal utility sheet over the
   current view — never a jump to another tab's inline UI. Changing bottom-bar
   tabs stays the bottom bar's own job, and playback is never cut by the menu. */
function runMenu(id) {
  closeDrawer({ keepFocus: true, noHistBack: true });
  if (id === 'paywall') { if (!hasFullAccess()) setTimeout(() => openPaywall(), 240); return; }
  if (id === 'settings') { setTimeout(openSettingsSheet, 240); return; }
  if (id === 'backup') { setTimeout(openDataSheet, 240); return; }
  if (id === 'about') { setTimeout(openAboutSheet, 240); return; }
  if (id === 'level') {
    /* Outside a lesson the row leads to the library with its level switch in
       focus — the same list the home button opens, not a second modal door.
       Inside a lesson it stays a sheet, because the menu never ends a lesson. */
    if (DESK_IDS.indexOf(view) !== -1) { setTimeout(openLevelSheet, 240); return; }
    setTimeout(() => {
      go('episodes', { tabSwitch: true });
      const sw = $('#lvlSwitch');
      if (sw) { sw.classList.add('attn'); setTimeout(() => sw.classList.remove('attn'), 1800); }
    }, 240);
    return;
  }
}

function buildNav() {
  $('#navInner').innerHTML = PRIMARY_TABS.map(t => navButton(t)).join('');
  $('#railNav').innerHTML = '<div class="rail-brand">'
    + '<span class="rail-logo" aria-hidden="true"><svg viewBox="0 0 94 94"><use href="#brandAvatar"/></svg></span>'
    + '<span class="rail-wordmark">Mahdis Cast<small>یادگیری با گفت‌وگو</small></span></div>'
    + PRIMARY_TABS.map(t => navButton(t)).join('');

  /* the full-version row is an offer, not a setting: a buyer never sees it */
  const menuRows = MENU_ROWS.filter(row => row.id !== 'paywall' || !hasFullAccess());
  $('#drawerNav').innerHTML = menuRows.map(row =>
    `<button type="button" class="drawer-item" data-menu="${row.id}">${svgIcon(row.icon)}`
    + `<span class="dtxt">${row.label}<span class="dsub"${row.id === 'level' ? ' id="drawerLevelSub"' : ''}>${row.sub}</span></span></button>`).join('');

  $$('#navInner button, #railNav button').forEach(b => b.onclick = () => go(b.dataset.tab, { tabSwitch: true }));
  $$('#drawerNav .drawer-item').forEach(b => b.onclick = () => runMenu(b.dataset.menu));
}

function renderDeskTabs() {
  $$('[data-desk]').forEach(box => {
    box.setAttribute('role', 'tablist');
    box.setAttribute('aria-label', 'بخش‌های درس فعلی');
    /* Lateral sections of ONE lesson: the active pill shows where you are, and
       tabs never pretend a mere visit was learning progress (no ✓ ticks). */
    box.innerHTML = DESK_TABS.map(t => {
      const on = view === t.id;
      return `<button type="button" role="tab" data-desk-tab="${t.id}" class="${on ? 'on' : ''}"`
        + ` aria-selected="${on}" aria-controls="v-${t.id}" aria-label="${esc(t.label + (on ? ' — بخش فعلی' : ''))}" tabindex="${on ? '0' : '-1'}">`
        + `<span class="lbl">${t.label}</span></button>`;
    }).join('');
    box.querySelectorAll('button').forEach(b => {
      b.onclick = () => go(b.dataset.deskTab);
      b.onkeydown = e => {
        const i = DESK_TABS.findIndex(t => t.id === b.dataset.deskTab);
        let next = i;
        /* The tabs paint right-to-left: Left moves to the next visual tab. */
        if (e.key === 'ArrowLeft') next = (i + 1) % DESK_TABS.length;
        else if (e.key === 'ArrowRight') next = (i - 1 + DESK_TABS.length) % DESK_TABS.length;
        else if (e.key === 'Home') next = 0;
        else if (e.key === 'End') next = DESK_TABS.length - 1;
        else return;
        e.preventDefault();
        const id = DESK_TABS[next].id;
        go(id);
        requestAnimationFrame(() => {
          const fresh = box.querySelector(`[data-desk-tab="${id}"]`);
          if (fresh) fresh.focus({ preventScroll: true });
        });
      };
    });
  });
  renderLessonFoot();
}

/* The end of every section carries the next step, so a lesson reads as a path
   with a finish line instead of dead-ending. On the last section it offers
   the next lesson (or the library at the end of the course). */
function renderLessonFoot() {
  const mounts = $$('[data-lesson-next]');
  if (!mounts.length) return;
  const idx = DESK_TABS.findIndex(t => t.id === view);
  /* a drill is a step inside practice, not the end of the section: its own
     «بازگشت به تمرین‌ها» owns the way out, so the next-step card stays hidden */
  if (idx < 0 || (view === 'practice' && practiceOpen)) {
    mounts.forEach(m => { m.innerHTML = ''; });
    return;
  }
  const nxt = DESK_TABS[idx + 1];
  const chevL = '<svg class="ln-arrow" viewBox="0 0 24 24" aria-hidden="true"><path d="m14 6-6 6 6 6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const lockSvg = '<svg class="ln-arrow" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10.5" width="14" height="9.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M8.5 10.5V8a3.5 3.5 0 1 1 7 0v2.5" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>';
  let html = '';
  if (nxt) {
    html = `<button type="button" class="lesson-next-btn" data-next-desk="${nxt.id}">`
      + `<span class="ln-ico" aria-hidden="true">${svgIcon(nxt.icon)}</span>`
      + `<span class="ln-txt"><span class="ln-kicker">بخش بعدی این درس</span>`
      + `<b class="ln-title">${esc(nxt.label)}</b><span class="ln-sub">${esc(nxt.sub || '')}</span></span>`
      + chevL + '</button>';
  } else {
    const nb = lessonNeighbors(EPID);
    if (nb.next) {
      const ep = EPISODES.find(e => e.id === nb.next);
      const locked = !canOpen(nb.next);
      const title = ep ? ep.meta.title : '';
      const sub = locked ? 'برای ادامه به نسخهٔ کامل نیاز است'
        : (ep && ep.meta.titleFa ? ep.meta.titleFa : 'درس بعدی همین سطح را شروع کن');
      html = `<button type="button" class="lesson-next-btn" data-next-lesson="${esc(nb.next)}">`
        + `<span class="ln-ico" aria-hidden="true">${svgIcon('listen')}</span>`
        + `<span class="ln-txt"><span class="ln-kicker">درس بعدی · درس ${fa(nb.pos + 1)} از ${fa(nb.total)}${locked ? ' · قفل' : ''}</span>`
        + `<b class="ln-title"><bdi dir="ltr" lang="en">${esc(title)}</bdi></b><span class="ln-sub">${esc(sub)}</span></span>`
        + (locked ? lockSvg : chevL) + '</button>';
    } else {
      html = `<button type="button" class="lesson-next-btn" data-next-library>`
        + `<span class="ln-ico" aria-hidden="true">${svgIcon('episodes')}</span>`
        + `<span class="ln-txt"><span class="ln-kicker">پایان این سطح</span>`
        + `<b class="ln-title">به آخرین درس این سطح رسیدی</b>`
        + `<span class="ln-sub">از کتابخانه درس دیگری انتخاب کن</span></span>`
        + chevL + '</button>';
    }
  }
  mounts.forEach(m => {
    m.innerHTML = html;
    const nd = m.querySelector('[data-next-desk]');
    if (nd) nd.onclick = () => go(nd.dataset.nextDesk);
    const nl = m.querySelector('[data-next-lesson]');
    if (nl) nl.onclick = () => openEpisode(nl.dataset.nextLesson);
    const lib = m.querySelector('[data-next-library]');
    if (lib) lib.onclick = () => go('episodes', { tabSwitch: true });
  });
}

function paintNav(id) {
  const onLesson = DESK_IDS.indexOf(id) !== -1;
  /* the level chooser is not the library: nothing is highlighted there, the
     header carries a labelled back button instead */
  const barId = onLesson ? 'listen'
    : id === 'levels' ? null
    : (PRIMARY_TABS.some(t => t.id === id) ? id : 'home');
  $$('#navInner button, #railNav button, #drawerNav .drawer-item')
    .forEach(b => {
      const active = b.dataset.tab === barId;
      b.classList.toggle('on', active);
      if (active) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });
  const t = $('#topTitle'), s = $('#topSub'), subEl = $('#topSubText');
  document.body.dataset.view = id;
  document.body.classList.toggle('on-lesson', onLesson);
  document.body.classList.remove('onboarding');
  /* Inside a lesson the bar names the lesson itself (the section is on the
     active tab right below); everywhere else it keeps the page name. */
  const lessonTitle = (typeof META !== 'undefined' && META) ? (META.titleFa || META.title || '') : '';
  if (t) t.textContent = id === 'home' ? 'خانه'
    : onLesson ? (lessonTitle || VIEW_TITLE[id] || '')
    : (VIEW_TITLE[id] || '');
  const lvBrowse = currentLevel();
  const lvCode = (lvBrowse && lvBrowse.code) || '';
  const lvOfLesson = levelFor(EPID);
  let subText = '';
  if (id === 'home') {
    subText = '';
  } else if (id === 'levels') {
    subText = hasLevels() ? (fa(LEVELS.length) + ' سطح · A1 تا C1') : '';
  } else if (onLesson) {
    const nb = lessonNeighbors(EPID);
    subText = (lvOfLesson ? lvOfLesson.code + ' · ' : '') + 'درس ' + fa(nb.pos) + ' از ' + fa(nb.total);
  } else if (id === 'episodes') {
    subText = lvCode ? ('سطح ' + lvCode) : '';
  } else {
    subText = '';
  }
  /* Lesson bar layout: back button with visible destination label at the RTL
     start (right edge), lesson Persian title + course position in the centre,
     menu button at the end (left edge). Outside a lesson #topSub is hidden and
     #topSubText stays the plain text subtitle. */
  const bar = $('#topBar');
  if (bar && s && s.parentElement !== bar) bar.appendChild(s);
  const drillOpen = onLesson && id === 'practice' && !!practiceOpen;
  const subpage = id === 'levels';
  document.body.classList.toggle('on-subpage', subpage);
  if (s) {
    s.hidden = !(onLesson || subpage);
    if (subpage) {
      const lblEl2 = $('#topSubLabel');
      if (lblEl2) lblEl2.textContent = 'بازگشت به خانه';
      s.setAttribute('aria-label', 'بازگشت به خانه');
    } else if (onLesson) {
      const lblEl = $('#topSubLabel');
      const toLibrary = !!(lessonOrigin && lessonOrigin.view === 'episodes');
      const lbl = drillOpen ? 'تمرین‌ها'
        : toLibrary ? ('درس‌های ' + ((lvOfLesson && lvOfLesson.code) || lvCode || ''))
        : 'خانه';
      if (lblEl) lblEl.textContent = lbl;
      s.setAttribute('aria-label', drillOpen ? 'بازگشت به تمرین‌ها' : (toLibrary ? 'بازگشت به ' + lbl : 'بازگشت به خانه'));
    } else s.removeAttribute('aria-label');
  }
  if (subEl) {
    subEl.hidden = !subText;
    if (subText) subEl.textContent = subText;
  }
  const dls = $('#drawerLevelSub');
  if (dls) dls.textContent = hasLevels() ? (fa(LEVELS.length) + ' سطح · پیشرفت همهٔ درس‌ها حفظ می‌شود') : '';
  const xp = $('#pillXp'), st = $('#pillStreak');
  if (xp) xp.textContent = fa(S.xp || 0);
  if (st) st.textContent = fa(S.streak || 0);
}

/* Where the learner came from, so «بازگشت» means back and not «go home».
   Tab switches are steps too: course → lesson → back lands on the course. */
const VIEW_STACK = [];
let noPush = false;
/* Where «بازگشت» from the lesson workspace returns: captured once on first
   entry into any DESK_IDS section from outside the lesson. */
let lessonOrigin = null;
let histSeq = 0;
let backBusy = false, backBusyTimer = 0;

/* Outside the Android shell the back gesture belongs to the browser. Each
   forward navigation gets a monotonically increasing `hi` index; lateral
   lesson tab switches and in-app back steps use replace/pop instead of pushing
   new entries, so Back never loops forward into the lesson just left. */
const IN_APP = typeof window !== 'undefined' && !!window.AndroidHost;
let histBusy = false;
function pushHistory(id, replace) {
  if (IN_APP || noPush || histBusy) return;
  try {
    const curHi = (history.state && typeof history.state.hi === 'number') ? history.state.hi : histSeq;
    const hi = replace ? curHi : curHi + 1;
    histSeq = hi;
    const st = { v: id, key: 'view', hi: hi };
    if (DESK_IDS.indexOf(id) !== -1 && lessonOrigin) st.origin = lessonOrigin;
    if (replace) history.replaceState(st, '');
    else history.pushState(st, '');
  } catch (e) { /* file:// in some webviews */ }
}

function captureLessonOrigin(tabSwitchEntry) {
  const outsideLesson = view && DESK_IDS.indexOf(view) === -1 && VIEW_TITLE[view] && view !== 'levels';
  return {
    view: outsideLesson && (!tabSwitchEntry || view === 'episodes') ? view : 'home',
    scrollY: Math.round(window.scrollY || 0),
    level: browseLevel,
    epQuery: epQuery,
    epMode: epMode,
    focusEpId: EPID || null
  };
}
function cleanLessonStack(keepView) {
  for (let i = VIEW_STACK.length - 1; i >= 0; i--) {
    if (DESK_IDS.indexOf(VIEW_STACK[i]) !== -1) VIEW_STACK.splice(i, 1);
  }
  while (VIEW_STACK.length && VIEW_STACK[VIEW_STACK.length - 1] === keepView) VIEW_STACK.pop();
}
function restoreOriginFilters(origin) {
  if (!origin) return;
  if (origin.level && validLevel(origin.level) && browseLevel !== origin.level) {
    browseLevel = origin.level;
  }
  if (typeof origin.epQuery === 'string') {
    epQuery = origin.epQuery;
    const srch = $('#epSearch');
    if (srch) srch.value = epQuery;
  }
  if (origin.epMode) epMode = origin.epMode;
}
function afterBackScroll(opts) {
  const sy = (opts && typeof opts.restoreScroll === 'number') ? Math.max(0, opts.restoreScroll) : 0;
  const focusId = opts && opts.focusEpId;
  window.scrollTo({ top: sy, behavior: 'instant' });
  requestAnimationFrame(() => {
    window.scrollTo({ top: sy, behavior: 'instant' });
    if (focusId) {
      const card = document.querySelector('#epList .ep-card[data-ep="' + focusId + '"]');
      if (card) { try { card.focus({ preventScroll: true }); } catch (e) {} }
    }
  });
}

function go(id, o) {
  o = o || {};
  /* «درباره» شیت مودال روی همین صفحه است. */
  if (id === 'about') { openAboutSheet(); return; }
  if (id === 'levels' && !hasLevels()) { id = 'episodes'; }
  const closedUtilForNav = closeOpenUtilitySheets({ keepFocus: true, noHistBack: true });
  const wasLesson = DESK_IDS.indexOf(view) !== -1;
  const isLesson = DESK_IDS.indexOf(id) !== -1;
  const isLessonPeer = wasLesson && isLesson;
  const isTabSwitch = !!o.tabSwitch;

  /* Tapping the already-active bottom/rail tab never wipes Back context; it
     only scrolls the current screen back to its top. */
  if (isTabSwitch && id === view) {
    window.scrollTo({ top: 0, behavior: 'instant' });
    return;
  }
  if (isTabSwitch && !isLessonPeer) VIEW_STACK.length = 0;

  if (id !== view && mediaPlaying()) mediaStop();
  /* Leaving «تمرین» stops live mic capture. Fully leaving the lesson closes
     the open drill too, so it cannot swallow a later visit's first Back. */
  if (view === 'practice' && id !== 'practice') {
    if (rec) stopRec();
    restoreTempRate();
    stopShadowAiSync();
  }

  if (isLesson && !wasLesson) {
    lessonOrigin = captureLessonOrigin(isTabSwitch);
  } else if (!isLesson && wasLesson) {
    if (practiceOpen) closePractice();
    if (welcomeEligible()) scheduleWelcomePaywall(900);
    if (!o.fromBack && !o.fromHistory) lessonOrigin = null;
  }

  /* Sibling lesson tabs are lateral: they never push onto VIEW_STACK. */
  if (!noPush && !o.noStackPush && !isTabSwitch && !isLesson && !wasLesson && id !== view && VIEW_STACK[VIEW_STACK.length - 1] !== view) {
    VIEW_STACK.push(view);
    if (VIEW_STACK.length > 24) VIEW_STACK.shift();
  }
  view = id;
  epAnchor = false;
  markSectionSeen(id);
  $$('.view').forEach(v => v.classList.toggle('on', v.id === 'v-' + id));
  paintNav(id);
  renderDeskTabs();
  window.scrollTo({ top: 0, behavior: 'instant' });
  tapHaptic(6);
  if (id === 'vocab') renderVocab();
  if (id === 'home') renderHome();
  if (id === 'levels') renderLevels();
  if (id === 'episodes') renderEpisodes();
  if (id === 'progress') renderProgress();
  if (id === 'chunks') renderChunks();
  if (id === 'practice') renderPractice();
  if (typeof updateMini === 'function') updateMini();
  if (typeof flushPendingNotice === 'function') setTimeout(flushPendingNotice, 200);
  if (typeof o.restoreScroll === 'number') afterBackScroll(o);
  if (!(o && o.fromHistory)) pushHistory(id, !!(o.replace || isTabSwitch || isLessonPeer) || closedUtilForNav);
}

/* Local (non-browser-history) Back step — used on Android hardware Back and
   on the web when there is no earlier in-app browser entry to pop. Header
   «بازگشت» on Android calls goBack() which lands right here too. */
function performLocalBack(opts) {
  const o = opts || {};
  if (view === 'practice' && practiceOpen) { closePractice(); paintNav(view); return; }
  if (DESK_IDS.indexOf(view) !== -1) {
    const origin = lessonOrigin || { view: 'episodes', scrollY: 0, level: browseLevel, epQuery: epQuery, epMode: epMode, focusEpId: EPID };
    lessonOrigin = null;
    let target = origin.view;
    if (!target || !VIEW_TITLE[target] || target === 'levels' || DESK_IDS.indexOf(target) !== -1) target = 'episodes';
    restoreOriginFilters(origin);
    cleanLessonStack(target);
    go(target, {
      noStackPush: true, fromBack: true, fromHistory: true,
      restoreScroll: origin.scrollY, focusEpId: origin.focusEpId
    });
    if (!IN_APP) {
      try {
        const hi = Math.max(0, ((history.state && history.state.hi) || 0) - 1);
        histSeq = hi;
        history.replaceState({ v: target, key: 'view', hi: hi }, '');
      } catch (e) {}
    }
    return;
  }
  let prev = null;
  while (VIEW_STACK.length) {
    const cand = VIEW_STACK.pop();
    if (!cand || cand === view || DESK_IDS.indexOf(cand) !== -1 || cand === 'about') continue;
    if (!VIEW_TITLE[cand]) continue;
    prev = cand;
    break;
  }
  if (!prev && view !== 'home') prev = 'home';
  if (prev) {
    go(prev, { noStackPush: true, fromBack: true, replace: !IN_APP });
  } else {
    openExit();
  }
}

/* One Back contract shared by the header back button and (on Android) the
   hardware Back gesture: modal → open drill → leave lesson to its origin →
   previous non-lesson screen / home → exit dialog. */
function goBack() {
  if (anyModalOpen()) { closeTopModalOverlay(); return true; }
  if (view === 'practice' && practiceOpen) {
    closePractice();
    paintNav(view);
    if (!IN_APP) {
      try { history.replaceState(Object.assign({}, history.state || {}, { v: 'practice', key: 'view' }), ''); } catch (e) {}
    }
    return true;
  }
  if (!IN_APP) {
    /* Browser Back owns the history stack; our popstate listener performs the
       matching lesson-origin restore and never pushes a replacement entry. */
    if (history.state && typeof history.state.hi === 'number' && history.state.hi > 0) {
      if (!backBusy) {
        backBusy = true;
        clearTimeout(backBusyTimer);
        backBusyTimer = setTimeout(() => { backBusy = false; }, 800);
        try { history.back(); return true; } catch (e) { backBusy = false; }
      } else return true;
    }
  }
  performLocalBack();
  return true;
}

function goBackTo(id) {
  cleanLessonStack(id);
  go(id, { noStackPush: true, fromBack: true, replace: !IN_APP });
}

/* ---------- modal navigation drawer ---------- */
function openDrawer() {
  const d = $('#navDrawer'), sc = $('#navScrim'), b = $('#navMenuBtn');
  if (!d || d.classList.contains('on')) return;
  saveModalOpener('navDrawer');
  closeOtherModals('navDrawer');
  sc.hidden = false;
  requestAnimationFrame(() => sc.classList.add('on'));
  d.classList.add('on');
  setModalAria(d, true);
  syncModalLock();   // the page underneath must not scroll
  if (b) b.setAttribute('aria-expanded', 'true');
  paintNav(view);
  /* the drawer is modal: move focus into it so touch/keyboard input lands here */
  focusModalEntry(d);
  notifyModalOpened('navDrawer');
}
function closeDrawer(opts) {
  const d = $('#navDrawer'), sc = $('#navScrim'), b = $('#navMenuBtn');
  if (!d || !d.classList.contains('on')) return false;
  const hadFocus = d.contains(document.activeElement) || document.activeElement === d;
  d.classList.remove('on');
  setModalAria(d, false);
  syncModalLock();
  sc.classList.remove('on');
  if (b) b.setAttribute('aria-expanded', 'false');
  notifyModalClosed('navDrawer', opts);
  if (hadFocus) restoreModalFocus('navDrawer', b, opts);
  setTimeout(() => { if (!d.classList.contains('on')) sc.hidden = true; }, 400);
  return true;
}
function initNav() {
  /* the header back button and Android hardware Back share goBack(); on a drill
     inside Practice it steps back to the practice hub, otherwise to the place
     the lesson was opened from */
  const sub = $('#topSub');
  if (sub) sub.onclick = () => { goBack(); };
  const b = $('#navMenuBtn'), sc = $('#navScrim');
  if (b) b.onclick = () => ($('#navDrawer').classList.contains('on') ? closeDrawer() : openDrawer());
  const x = $('#drawerClose');
  if (x) x.onclick = closeDrawer;
  if (sc) {
    sc.onclick = closeDrawer;
    /* a drag that starts on the scrim belongs to the modal, not the page */
    sc.addEventListener('touchmove', e => e.preventDefault(), { passive: false });
    sc.addEventListener('wheel', e => e.preventDefault(), { passive: false });
  }

  /* the top app bar gains a surface tint + elevation once the page scrolls,
     which is the MD3 cue that content is passing underneath it */
  const bar = $('#topBar');
  const onScroll = () => bar && bar.classList.toggle('elevated', window.scrollY > 4);
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();
}

/* =========================================================
   BACK
   One handler decides what the system back gesture means, in the order a
   person expects it: an overlay closes, a drill steps back to the practice
   hub it came from, a side screen returns home — and only when there is
   nowhere left to go does the app ask before it closes.

   The Android shell calls window.__handleBack() from onBackPressed and waits
   for onBackHandled(). If this script ever fails to answer, the shell falls
   back to a plain finish(), so a broken page can never trap the user inside.
   ========================================================= */
/* =========================================================
   UTILITY SHEETS
   Settings, backup/data, level switching and about open as modal bottom sheets
   over whatever view the learner is already on. Settings and backup borrow the
   single real DOM node out of its home container (a placeholder comment keeps
   the exact spot) so every id, listener and state stays unique and alive, and
   the node is returned the moment the sheet closes.
   ========================================================= */
let setHome = null;    /* { node, ph, wasOpen } */
let dataHome = null;   /* { node, ph } */

function anyModalOpen() {
  return !!document.querySelector('#navDrawer.on, .utility-sheet.on, #paywall.on, #revSheet.on, #resetDialog.on, #exitDialog.on, #noticeDialog.on');
}
function syncModalLock() {
  document.body.classList.toggle('drawer-open', anyModalOpen());
}
function openUtilitySheetEls() {
  return $$('.utility-sheet.on');
}

/* --- unified modal stack: opener memory, one top dialog, one Escape/Tab owner,
       and browser-history entries for modals on the web build --- */
const modalOpeners = Object.create(null);

function saveModalOpener(key, explicit) {
  let el = explicit || document.activeElement;
  /* If focus currently sits inside another modal that is about to close (drawer
     → settings, data sheet → reset), inherit THAT modal's opener so we never
     try to return focus to a button inside a hidden sheet. */
  for (let hop = 0; hop < 4 && el; hop++) {
    const host = el.closest && el.closest('.sheet.on, .drawer.on');
    if (!host) break;
    const owner = modalOpeners[host.id];
    if (!owner || owner === el) { el = null; break; }
    el = owner;
  }
  if (el && el !== document.body && el.nodeType === 1) modalOpeners[key] = el;
}

function isFocusableVisible(el) {
  if (!el || !el.isConnected || el === document.body || el.disabled) return false;
  if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
  if (el.closest) {
    if (el.closest('[aria-hidden="true"]')) return false;
    if (el.closest('.sheet:not(.on), .drawer:not(.on), .view:not(.on), [hidden]')) return false;
  }
  return el.getClientRects().length > 0 && typeof el.focus === 'function';
}

function restoreModalFocus(key, fallback, opts) {
  if (opts && opts.keepFocus) return;
  if (anyModalOpen()) return;
  const list = [modalOpeners[key], fallback, $('#navMenuBtn')];
  for (let i = 0; i < list.length; i++) {
    if (isFocusableVisible(list[i])) { list[i].focus({ preventScroll: true }); return; }
  }
}

function focusModalEntry(el) {
  if (!el) return;
  try { el.focus({ preventScroll: true }); } catch (e) {}
  requestAnimationFrame(() => {
    if (!el.classList.contains('on')) return;
    const ae = document.activeElement;
    if ((ae === document.body || !ae) && el.getClientRects().length) {
      try { el.focus({ preventScroll: true }); } catch (e) {}
    }
  });
}

function setModalAria(el, on) {
  el.setAttribute('aria-hidden', on ? 'false' : 'true');
  if (el.getAttribute('role') === 'dialog' || el.getAttribute('role') === 'alertdialog') {
    el.setAttribute('aria-modal', on ? 'true' : 'false');
  }
}

function topModalElement() {
  const conf = $$('.sheet.confirm.on');
  if (conf.length) return conf[conf.length - 1];
  const sheets = $$('.utility-sheet.on, #paywall.on, #revSheet.on');
  if (sheets.length) return sheets[sheets.length - 1];
  const dr = $('#navDrawer');
  if (dr && dr.classList.contains('on')) return dr;
  return null;
}
function topModalKey() { const el = topModalElement(); return el ? el.id : null; }

function closeModalByEl(el, opts) {
  if (!el) return false;
  if (el.id === 'navDrawer') return closeDrawer(opts);
  if (el.classList.contains('utility-sheet')) return closeUtilitySheetEl(el, opts);
  if (el.id === 'paywall') return closePaywall(opts);
  if (el.id === 'revSheet') return closeReview(opts);
  if (el.id === 'resetDialog') return closeReset(opts);
  if (el.id === 'exitDialog') return closeExit(opts);
  if (el.id === 'noticeDialog') return closeNotice(opts);
  return false;
}
function closeTopModalOverlay(opts) {
  const el = topModalElement();
  return el ? closeModalByEl(el, opts) : false;
}

/* Opening a second modal retires the first cleanly, so two aria-modal="true"
   dialogs (and their scrims) are never live at the same time. */
function closeOtherModals(exceptId) {
  const opts = { keepFocus: true, noHistBack: true };
  if (exceptId !== 'navDrawer') {
    const dr = $('#navDrawer');
    if (dr && dr.classList.contains('on')) closeDrawer(opts);
  }
  openUtilitySheetEls().forEach(el => { if (el.id !== exceptId) closeUtilitySheetEl(el, opts); });
  ['paywall', 'revSheet', 'resetDialog', 'exitDialog', 'noticeDialog'].forEach(id => {
    const el = document.getElementById(id);
    if (id !== exceptId && el && el.classList.contains('on')) closeModalByEl(el, opts);
  });
}

function notifyModalOpened(id) {
  if (IN_APP || histBusy) return;
  try {
    const hi = (history.state && typeof history.state.hi === 'number') ? history.state.hi : histSeq;
    const st = { v: view, key: 'modal', m: id, hi: hi };
    if (history.state && history.state.key === 'modal') history.replaceState(st, '');
    else history.pushState(st, '');
  } catch (e) {}
}

function notifyModalClosed(id, opts) {
  if (IN_APP || histBusy) return;
  opts = opts || {};
  if (opts.noHistBack || opts.fromHistory) {
    /* a chained modal may be opening shortly: never leave a modal history
       entry stranded on top if none actually opens */
    setTimeout(() => {
      if (!anyModalOpen() && !histBusy && history.state && history.state.key === 'modal') {
        try { history.replaceState({ v: view, key: 'view' }, ''); } catch (e) {}
      }
    }, 600);
    return;
  }
  if (!history.state || history.state.key !== 'modal') return;
  if (anyModalOpen()) {
    try { history.replaceState({ v: view, key: 'modal', m: topModalKey() }, ''); } catch (e) {}
  } else {
    try { history.back(); } catch (e) {}
  }
}

/* One capture-phase listener owns Escape and Tab for whichever modal is on top.
   Previously the drawer, utility sheets, exit and reset each had separate
   listeners, so one Escape could close two stacked layers at once. */
function initModalKeys() {
  document.addEventListener('keydown', (e) => {
    const dlg = topModalElement();
    if (!dlg) return;
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      closeModalByEl(dlg);
      return;
    }
    if (e.key !== 'Tab') return;
    const items = $$('button, [href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])', dlg)
      .filter(el => !el.disabled && el.getClientRects().length && el.getAttribute('aria-hidden') !== 'true');
    if (!items.length) { e.preventDefault(); return; }
    const first = items[0], last = items[items.length - 1];
    const ae = document.activeElement;
    const outside = !dlg.contains(ae);
    if (e.shiftKey && (outside || ae === first || ae === dlg)) {
      e.preventDefault(); e.stopPropagation(); last.focus();
    } else if (!e.shiftKey && (outside || ae === last)) {
      e.preventDefault(); e.stopPropagation(); first.focus();
    }
  }, true);
}

function openUtilSheet(sheet, scrim) {
  if (!sheet || !scrim) return;
  const wasOpen = sheet.classList.contains('on');
  if (!wasOpen) saveModalOpener(sheet.id);
  closeOtherModals(sheet.id);
  scrim.hidden = false;
  requestAnimationFrame(() => scrim.classList.add('on'));
  sheet.classList.add('on');
  setModalAria(sheet, true);
  syncModalLock();
  focusModalEntry(sheet);
  if (!wasOpen) notifyModalOpened(sheet.id);
  else if (!IN_APP && history.state && history.state.key === 'modal') {
    try { history.replaceState({ v: view, key: 'modal', m: sheet.id }, ''); } catch (e) {}
  }
}

function closeUtilSheet(sheet, scrim, restore, opts) {
  if (!sheet || !sheet.classList.contains('on')) return false;
  const hadFocus = sheet.contains(document.activeElement) || document.activeElement === sheet;
  sheet.classList.remove('on');
  setModalAria(sheet, false);
  if (scrim) {
    scrim.classList.remove('on');
    setTimeout(() => { if (!sheet.classList.contains('on')) scrim.hidden = true; }, 400);
  }
  if (restore) restore();
  syncModalLock();
  notifyModalClosed(sheet.id, opts);
  if (hadFocus) restoreModalFocus(sheet.id, $('#navMenuBtn'), opts);
  return true;
}

function closeSettingsSheet(opts) {
  stopSettingsLive();
  return closeUtilSheet($('#setSheet'), $('#setScrim'), () => {
    if (setHome && setHome.ph.parentNode) {
      const det = setHome.node;
      det.classList.remove('in-sheet');
      det.open = setHome.wasOpen;
      setHome.ph.parentNode.replaceChild(det, setHome.ph);
    }
    setHome = null;
  }, opts);
}
function closeDataSheet(opts) {
  return closeUtilSheet($('#dataSheet'), $('#dataScrim'), () => {
    if (dataHome && dataHome.ph.parentNode) {
      const card = dataHome.node;
      card.classList.remove('in-sheet');
      dataHome.ph.parentNode.replaceChild(card, dataHome.ph);
    }
    dataHome = null;
  }, opts);
}
function closeLevelSheet(opts) {
  return closeUtilSheet($('#lvlSheet'), $('#lvlScrim'), null, opts);
}
function closeAboutSheet(opts) {
  return closeUtilSheet($('#aboutSheet'), $('#aboutScrim'), null, opts);
}

function closeUtilitySheetEl(el, opts) {
  if (!el) return false;
  if (el.id === 'setSheet') return closeSettingsSheet(opts);
  if (el.id === 'dataSheet') return closeDataSheet(opts);
  if (el.id === 'lvlSheet') return closeLevelSheet(opts);
  if (el.id === 'aboutSheet') return closeAboutSheet(opts);
  return false;
}

function closeOpenUtilitySheets(opts) {
  const open = openUtilitySheetEls();
  open.forEach(el => closeUtilitySheetEl(el, opts || { keepFocus: true }));
  return open.length > 0;
}

function closeTopUtilitySheet() {
  const open = openUtilitySheetEls();
  if (!open.length) return false;
  closeUtilitySheetEl(open[open.length - 1]);
  return true;
}

function openSettingsSheet() {
  const body = $('#setBody');
  if (!body || !$('#setSheet')) return;
  if (setHome) {
    /* already borrowed by a closing sheet or re-open: detach cleanly first */
    closeSettingsSheet({ keepFocus: true });
  }
  const det = document.querySelector('#v-listen .listen-settings');
  if (det && det.parentNode) {
    const ph = document.createComment('listen-settings-home');
    det.parentNode.replaceChild(ph, det);
    setHome = { node: det, ph: ph, wasOpen: det.open };
    det.open = true;
    det.classList.add('in-sheet');
    body.appendChild(det);
  }
  paintReadMode();
  openUtilSheet($('#setSheet'), $('#setScrim'));
  startSettingsLive();
}

/* Live preview inside #setSheet: shows the current line with its own word
   highlight, translation and transport buttons so sync-lead and read-mode
   tweaks can be judged without closing the sheet. Its controls live inside
   the modal, so Tab trapping and keyboard shortcuts stay consistent. */
let setLiveTimer = 0, setLiveLine = -1, setLiveEp = '', setLivePlaying = null, setLiveBound = false;

function paintSettingsLive() {
  const sheet = $('#setSheet');
  if (!sheet || !sheet.classList.contains('on') || !LINES || !LINES.length) return;
  const t = syncTime();
  let idx = 0;
  for (let i = 0; i < LINES.length; i++) { if (t >= LINES[i].t) idx = i; else break; }
  const l = LINES[idx];
  const enEl = $('#setLiveEn'), faEl = $('#setLiveFa'), meta = $('#setLiveMeta'), play = $('#setLivePlay');
  if (!l || !enEl || !faEl) return;
  if (setLiveLine !== idx || setLiveEp !== EPID || !enEl.querySelector('.w')) {
    enEl.innerHTML = wordsMarkup(l);
    setLiveLine = idx; setLiveEp = EPID;
  }
  const spans = enEl.querySelectorAll('.w');
  let wOn = -1;
  if (l.wt && l.wt.length) {
    for (let j = 0; j < l.wt.length; j++) { if (t >= l.wt[j]) wOn = j; else break; }
  }
  spans.forEach((sp, j) => sp.classList.toggle('w-on', j === wOn));
  faEl.textContent = l.fa || '';
  faEl.hidden = !!pref('hideFa');
  enEl.hidden = !!S.settings.hideEn;
  if (meta) {
    const ms = Math.round(syncLead() * 1000);
    meta.textContent = fmtTime(mediaCurrent()) + ' · ' + (ms > 0 ? '+' : '') + fa(ms) + ' ms';
  }
  if (play) {
    const playing = mediaPlaying();
    if (setLivePlaying !== playing) {
      setLivePlaying = playing;
      play.innerHTML = playing ? GLYPH_PAUSE : GLYPH_PLAY;
      play.setAttribute('aria-label', playing ? 'توقف' : 'پخش');
      play.title = playing ? 'توقف' : 'پخش';
    }
  }
}

function initSettingsLive() {
  if (setLiveBound) return;
  setLiveBound = true;
  const press = (liveId, playerSel) => {
    const b = document.getElementById(liveId);
    if (!b) return;
    b.onclick = () => {
      const p = $(playerSel);
      if (p) p.click();
      syncTranscript();
      paintSettingsLive();
      setTimeout(paintSettingsLive, 60);
    };
  };
  press('setLiveBack5', '#btnBack5');
  press('setLivePrev', '#btnPrev');
  press('setLiveNext', '#btnNext');
  press('setLiveFwd5', '#btnFwd5');
  const play = $('#setLivePlay');
  if (play) play.onclick = () => {
    togglePlay();
    paintSettingsLive();
    setTimeout(paintSettingsLive, 60);
  };
  const body = $('#setBody');
  if (body) body.addEventListener('click', (e) => {
    if (e.target.closest('.set-live')) return;
    /* this bubble listener runs after the button's own onclick, so the new
       preference/lead is already saved and can be painted on the same frame */
    syncTranscript();
    paintSettingsLive();
    setTimeout(paintSettingsLive, 40);
  });
  if (body) body.addEventListener('change', () => {
    syncTranscript();
    paintSettingsLive();
    setTimeout(paintSettingsLive, 20);
  });
}

function startSettingsLive() {
  initSettingsLive();
  setLiveLine = -1; setLivePlaying = null;
  if (setLiveTimer) clearInterval(setLiveTimer);
  syncTranscript();
  paintSettingsLive();
  setLiveTimer = setInterval(() => { syncTranscript(); paintSettingsLive(); }, 80);
}
function stopSettingsLive() {
  if (setLiveTimer) clearInterval(setLiveTimer);
  setLiveTimer = 0;
}

function openDataSheet() {
  if (!$('#dataSheet') || !$('#dataBody')) return;
  if (dataHome) closeDataSheet({ keepFocus: true });
  const btn = $('#btnExport');
  const card = btn && btn.closest('.pg-card');
  if (card && card.parentNode) {
    const ph = document.createComment('data-card-home');
    card.parentNode.replaceChild(ph, card);
    dataHome = { node: card, ph: ph };
    card.classList.add('in-sheet');
    $('#dataBody').appendChild(card);
  }
  openUtilSheet($('#dataSheet'), $('#dataScrim'));
}

function openLevelSheet() {
  if (!hasLevels() || !$('#lvlSheet')) return;
  renderLevelSheetRows();
  openUtilSheet($('#lvlSheet'), $('#lvlScrim'));
}

function openAboutSheet() {
  if (!$('#aboutSheet')) return;
  renderAbout();
  openUtilSheet($('#aboutSheet'), $('#aboutScrim'));
}

function initUtilitySheets() {
  const bind = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = fn; };
  bind('setClose', () => closeSettingsSheet());
  bind('setDone', () => closeSettingsSheet());
  bind('setScrim', () => closeSettingsSheet());
  bind('dataClose', () => closeDataSheet());
  bind('dataDone', () => closeDataSheet());
  bind('dataScrim', () => closeDataSheet());
  bind('lvlSheetClose', () => closeLevelSheet());
  bind('lvlCancel', () => closeLevelSheet());
  bind('lvlScrim', () => closeLevelSheet());
  bind('aboutClose', () => closeAboutSheet());
  bind('aboutDone', () => closeAboutSheet());
  bind('aboutScrim', () => closeAboutSheet());

  ['setScrim', 'dataScrim', 'lvlScrim', 'aboutScrim'].forEach(id => {
    const sc = document.getElementById(id);
    if (!sc) return;
    sc.addEventListener('touchmove', e => e.preventDefault(), { passive: false });
    sc.addEventListener('wheel', e => e.preventDefault(), { passive: false });
  });
}

let exitOpen = false;

let resetOpen = false;
function openReset(explicitOpener) {
  const d = $('#resetDialog'), sc = $('#resetScrim');
  if (!d || resetOpen) return;
  saveModalOpener('resetDialog', explicitOpener);
  closeOtherModals('resetDialog');
  resetOpen = true;
  sc.hidden = false;
  requestAnimationFrame(() => sc.classList.add('on'));
  d.classList.add('on');
  setModalAria(d, true);
  syncModalLock();
  focusModalEntry(d);
  notifyModalOpened('resetDialog');
}
function closeReset(opts) {
  const d = $('#resetDialog'), sc = $('#resetScrim');
  if (!d || !resetOpen) return false;
  const hadFocus = d.contains(document.activeElement) || document.activeElement === document.body;
  resetOpen = false;
  d.classList.remove('on');
  setModalAria(d, false);
  syncModalLock();
  sc.classList.remove('on');
  setTimeout(() => { if (!resetOpen) sc.hidden = true; }, 320);
  notifyModalClosed('resetDialog', opts);
  if (hadFocus) restoreModalFocus('resetDialog', $('#navMenuBtn'), opts);
  return true;
}

function openExit() {
  const d = $('#exitDialog'), sc = $('#exitScrim');
  if (!d || exitOpen) return;
  saveModalOpener('exitDialog');
  closeOtherModals('exitDialog');
  exitOpen = true;
  sc.hidden = false;
  requestAnimationFrame(() => sc.classList.add('on'));
  d.classList.add('on');
  setModalAria(d, true);
  syncModalLock();
  /* the dialog itself takes focus: focusing a button would paint a ring around
     it on touch, which reads as a second border inside the card */
  focusModalEntry(d);
  notifyModalOpened('exitDialog');
}
function closeExit(opts) {
  const d = $('#exitDialog'), sc = $('#exitScrim');
  if (!d || !exitOpen) return false;
  const hadFocus = d.contains(document.activeElement) || document.activeElement === document.body;
  exitOpen = false;
  d.classList.remove('on');
  setModalAria(d, false);
  syncModalLock();
  sc.classList.remove('on');
  setTimeout(() => { if (!exitOpen) sc.hidden = true; }, 320);
  notifyModalClosed('exitDialog', opts);
  if (hadFocus) restoreModalFocus('exitDialog', $('#navMenuBtn'), opts);
  return true;
}
function leaveApp() {
  const h = window.AndroidHost;
  if (h && typeof h.exitApp === 'function') {
    try { h.exitApp(); return; } catch (e) { /* fall through */ }
  }
  /* a tab can only close itself if a script opened it; when that fails the
     honest move is to step back out of the page the way we came in */
  window.close();
  if (!window.closed) history.back();
}

window.__handleBack = function () {
  const h = window.AndroidHost;
  function done() {
    if (h && typeof h.onBackHandled === 'function') { try { h.onBackHandled(); } catch (e) {} }
    return true;
  }
  try {
    /* Android hardware Back runs the exact same local steps as the header
       button (goBack() on Android never touches browser history). */
    if (anyModalOpen()) { closeTopModalOverlay(); return done(); }
    if (view === 'practice' && practiceOpen) { closePractice(); paintNav(view); return done(); }
    performLocalBack();
    return done();
  } catch (e) {
    /* never leave the native 1.5s watchdog unanswered: recover to a safe screen
       and acknowledge the back press so the Activity is not killed */
    try { go('home', { noStackPush: true, replace: true }); } catch (e2) {}
    return done();
  }
};

function initBack() {
  /* Web/PWA only: browser Back closes an open modal first, and when walking
     views it also walks VIEW_STACK so the two histories never disagree. */
  if (!IN_APP) window.addEventListener('popstate', (e) => {
    if (histBusy) return;
    backBusy = false; clearTimeout(backBusyTimer);
    histBusy = true;
    try {
      const st = e.state || {};
      if (typeof st.hi === 'number') histSeq = st.hi;
      if (anyModalOpen()) {
        closeTopModalOverlay({ fromHistory: true });
        if (history.state && history.state.key === 'modal') {
          const m = topModalKey();
          history.replaceState(m ? { v: view, key: 'modal', m, hi: histSeq } : { v: view, key: 'view', hi: histSeq }, '');
        }
        return;
      }
      if (st.key === 'modal') {
        history.replaceState({ v: view, key: 'view', hi: histSeq }, '');
        return;
      }
        let id = st.v || 'home';
        if (!VIEW_TITLE[id] || id === 'about') id = view;
        if (id === 'levels' && !hasLevels()) id = 'episodes';
      const fromLesson = DESK_IDS.indexOf(view) !== -1;
      const toLesson = DESK_IDS.indexOf(id) !== -1;
      if (id === view) {
        if (fromLesson && st.origin) lessonOrigin = st.origin;
        const at = VIEW_STACK.lastIndexOf(view);
        if (at !== -1) VIEW_STACK.length = at;
        return;
      }
      cleanLessonStack(id);
      const at = VIEW_STACK.lastIndexOf(id);
      if (at !== -1) VIEW_STACK.length = at;
      let restoreOpts = {};
      if (fromLesson && !toLesson) {
        const origin = lessonOrigin;
        lessonOrigin = null;
        if (origin && origin.view === id) {
          restoreOriginFilters(origin);
          restoreOpts = { restoreScroll: origin.scrollY, focusEpId: origin.focusEpId };
        }
      } else if (toLesson) {
        lessonOrigin = st.origin || lessonOrigin || captureLessonOrigin(false);
      } else {
        lessonOrigin = null;
      }
      go(id, Object.assign({ fromHistory: true, noStackPush: true }, restoreOpts));
    } finally {
      histBusy = false;
    }
  });

  const stay = $('#exitStay'), leave = $('#exitLeave'), sc = $('#exitScrim');
  if (stay) stay.onclick = closeExit;
  if (leave) leave.onclick = leaveApp;
  if (sc) sc.onclick = closeExit;
}

/* =========================================================
   EPISODE LIBRARY
   ========================================================= */
let epQuery = '', epMode = 'all';
/* set when the library is opened from inside a lesson: the list then scrolls
   its current card into view instead of starting at lesson 1 */
let epAnchor = false;

/* Bring the current lesson's card into view if it sits under the sticky bar
   or below the fold. A card already comfortably on screen is left alone. */
function anchorActiveCard(box) {
  const act = box.querySelector('.ep-card.active');
  if (!act) return;
  const r = act.getBoundingClientRect();
  const bar = $('#topBar');
  const topH = (bar ? bar.getBoundingClientRect().height : 0) + 12;
  if (r.top >= topH && r.bottom <= window.innerHeight - 140) return;
  window.scrollTo({ top: Math.max(0, window.scrollY + r.top - topH), behavior: 'instant' });
}

function epStats(ep) {
  const st = S.ep[ep.id] || EP_DEFAULTS();
  const isMasteredIn = (id) => isMastered(st.srs[id]);
  const isDueIn = (id) => { const c = st.srs[id]; return !c || isDue(c); };
  const vocabMastered = ep.vocab.filter(v => isMasteredIn(v.id)).length;
  const chunksDone = ep.chunks.filter(c => st.shadow[c.id]).length;
  const total = ep.vocab.length + ep.chunks.length;
  const pct = total ? Math.round((vocabMastered + chunksDone) / total * 100) : 0;
  const started = Object.keys(st.srs).length > 0
    || (st.quiz.right + st.quiz.wrong) > 0
    || Object.keys(st.dict).length > 0
    || Object.keys(st.shadow).length > 0;
  const due = ep.vocab.filter(v => isDueIn(v.id)).length;
  return { pct, started, due, mastered: vocabMastered, vocab: ep.vocab.length, chunks: ep.chunks.length };
}

function renderEpisodes() {
  const wantAnchor = epAnchor;
  epAnchor = false;

  const modes = [['all', 'همه'], ['doing', 'در حال یادگیری'], ['new', 'شروع‌نشده'], ['done', 'تمام‌شده']];
  const f = $('#epFilter');
  if (f) {
    f.innerHTML = modes.map(([k, l]) =>
      `<button class="chip ${k === epMode ? 'on' : ''}" data-m="${k}">${l}</button>`).join('');
    $$('#epFilter .chip').forEach(b => b.onclick = () => { epMode = b.dataset.m; renderEpisodes(); });
  }

  renderLevelSwitch();
  /* the manifest order is the course order — walking lv.episodes instead of
     filtering EPISODES keeps a level's sequence under the manifest's control */
  const lv = currentLevel();
  const pool = lv
    ? lv.episodes.map(id => EPISODES.find(e => e.id === id)).filter(Boolean)
    : EPISODES;
  const withStats = pool.map(e => ({ ep: e, s: epStats(e) }));
  /* match both Persian and Latin digits, and the course position shown on the
     badge (posInLevel), not only the publisher's episode number */
  const normDig = (s) => String(s)
    .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
  const q = normDig(epQuery.trim().toLowerCase());
  let list = withStats.filter(({ ep, s }) => {
    if (epMode === 'doing' && !s.started) return false;
    if (epMode === 'new' && s.started) return false;
    if (epMode === 'done' && s.pct < 100) return false;
    if (!q) return true;
    const pos = posInLevel(ep.id);
    const hay = normDig(ep.meta.title + ' ' + (ep.meta.titleFa || '') + ' '
      + ep.meta.epLabel + ' ' + ep.meta.episode + ' ' + pos + ' درس ' + pos).toLowerCase();
    return hay.includes(q);
  });

  const started = withStats.filter(x => x.s.started).length;
  const done = withStats.filter(x => x.s.pct >= 100).length;
  const sum = $('#epSummary');
  if (sum) {
    sum.textContent = (lv ? lv.code + ' · ' : '') + fa(pool.length) + ' درس';
    sum.title = `${fa(started)} شروع‌شده · ${fa(done)} تمام‌شده`;
  }

  const box = $('#epList');
  if (!withStats.length) {
    box.innerHTML = `<div class="ep-empty">این سطح هنوز درسی ندارد.</div>`;
    return;
  }
  if (!list.length) {
    box.innerHTML = `<div class="ep-empty">
      <strong>درسی با این مشخصات پیدا نشد</strong>
      <p>عبارت جستجو یا فیلتر را عوض کن.</p>
      <button type="button" class="btn outlined" id="epClear">پاک‌کردن جستجو و فیلتر</button>
    </div>`;
    $('#epClear').onclick = () => {
      epQuery = '';
      epMode = 'all';
      const input = $('#epSearch');
      if (input) input.value = '';
      renderEpisodes();
    };
    return;
  }
  /* A review station closes every block of five lessons. It is a card in the
     list rather than a separate screen because the point is that the learner
     walks into it: after lesson 5 the next thing on the page is a stop that
     says "you have covered these five — check yourself before going on".
     Only in the unfiltered list: a station that floats into a filtered view
     has no position, and its numbers would not match the cards above it. */
  const withReviews = (epMode === 'all' && !q);
  const cards = [];
  const chevSvg = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14 6-6 6 6 6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const lockSvg = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10.5" width="14" height="9.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M8.5 10.5V8a3.5 3.5 0 1 1 7 0v2.5" fill="none" stroke="currentColor" stroke-width="1.7"/></svg>';
  list.forEach(({ ep, s }, i) => {
    const open = canOpen(ep.id);
    const posNo = posInLevel(ep.id);
    /* Persian title is primary (top, right-aligned), English title sits flush
       right beneath it inside <bdi dir="ltr">, and arrow/lock is at the far left.
       Progress bar renders only once real progress exists, filling from right. */
    const a11yState = (isFreeEp(ep.id) ? ' — رایگان' : '') + (!open ? ' — قفل، برای باز کردن نسخهٔ کامل لازم است' : '');
    const metaBits = [];
    if (ep.id === EPID) metaBits.push('<span class="ep-now">درس فعلی</span>');
    metaBits.push('<span>' + faDur(ep.meta.duration) + '</span>');
    metaBits.push('<span>' + fa(ep.lines.length) + ' جمله</span>');
    if (isFreeEp(ep.id)) metaBits.push('<span class="ep-free-tag">رایگان</span>');
    if (!open) metaBits.push('<span class="ep-lock-tag">قفل</span>');
    if (s.due && ep.id !== EPID && s.pct < 100) metaBits.push('<span class="ep-due">' + fa(s.due) + ' مرور امروز</span>');
    if (s.pct >= 100) metaBits.push('<span class="ep-done">تکمیل‌شده</span>');
    cards.push(`
    <button type="button" class="ep-card ${ep.id === EPID ? 'active' : ''}${open ? '' : ' locked'}" data-ep="${ep.id}" aria-label="درس ${fa(posNo)}، ${esc(ep.meta.titleFa || ep.meta.title)}${a11yState}"${open ? '' : ' aria-haspopup="dialog"'}>
      <span class="ep-row">
        <span class="ep-num" aria-hidden="true">${fa(String(posNo).padStart(2, '0'))}</span>
        <span class="ep-names">
          <span class="ep-name-fa">${esc(ep.meta.titleFa || ep.meta.title)}</span>
          <span class="ep-name"><bdi dir="ltr" lang="en">${esc(ep.meta.title)}</bdi></span>
          <span class="ep-meta-line">${metaBits.join('<span class="ep-sep" aria-hidden="true">·</span>')}</span>
        </span>
        <span class="ep-arrow" aria-hidden="true">${open ? chevSvg : lockSvg}</span>
      </span>
      ${s.pct > 0 ? `<span class="ep-track" aria-hidden="true">
        <span class="ep-bar"><i style="width:${s.pct}%"></i></span>
        <span class="ep-pct">${fa(s.pct)}٪</span>
      </span>` : ''}
    </button>`);
    if (withReviews && i % 5 === 4) cards.push(reviewCardHTML(i));
  });
  box.innerHTML = cards.join('');

  $$('#epList .ep-card').forEach(el => el.onclick = () => openEpisode(el.dataset.ep));
  $$('#epList .rev-card').forEach(el => el.onclick = () => openReview(Number(el.dataset.rev)));
  if (wantAnchor) anchorActiveCard(box);
}

/* ---------- review stations ----------
   One card closes every block of five lessons in the current level. It has no
   audio on purpose: it is a checkpoint, not a lesson. What it carries is the
   grammar notes of the five lessons just finished plus one quiz question from
   each — the same material the learner has already met, asked again after a
   delay, which is the cheapest form of retrieval practice there is.

   It writes nothing to the profile. The SM-2 deck is the app's memory and it
   is fed by the word cards, not by this; a second scheduler writing into the
   same store is how decks rot. */
function reviewBlockAt(index) {
  const lv = currentLevel();
  if (!lv) return null;
  const start = Math.floor(index / 5) * 5;
  const ids = lv.episodes.slice(start, start + 5);
  const eps = ids.map(id => EPISODES.find(e => e.id === id)).filter(Boolean);
  if (eps.length < 5) return null;
  return { no: Math.floor(index / 5) + 1, start: start + 1, end: start + eps.length, eps: eps };
}
/* Review stations share the trial gate with lesson cards: a block whose five
   lessons are all locked renders as a locked card (tapping opens the paywall),
   and a partially open block only ever reads notes/quiz from lessons canOpen()
   allows — so locked-lesson data never leaks on the web trial, and an APK of
   stubs never opens an empty review sheet. */
function reviewOpenEps(b) { return b.eps.filter(e => canOpen(e.id)); }
function reviewCardHTML(index) {
  const b = reviewBlockAt(index);
  if (!b) return '';
  const openEps = reviewOpenEps(b);
  const locked = openEps.length === 0;
  const notesCount = openEps.reduce((n, e) => n + (e.notes || []).length, 0);
  const qCount = openEps.filter(e => e.quiz && e.quiz.length).length;
  const sub = locked
    ? 'درس‌های این بخش در نسخهٔ آزمایشی قفل هستند'
    : fa(notesCount) + ' نکتهٔ گرامری · ' + fa(qCount) + ' پرسش'
      + (openEps.length < b.eps.length ? ' · از ' + fa(openEps.length) + ' درس آزاد' : '');
  return `
    <button type="button" class="rev-card${locked ? ' locked' : ''}" data-rev="${b.no}" aria-label="ایستگاه مرور درس ${fa(b.start)} تا ${fa(b.end)}${locked ? '، قفل' : ''}">
      <span class="rev-top">
        <span class="rev-kicker">ایستگاه مرور</span>
        ${locked
          ? '<span class="ep-lock-tag"><svg viewBox="0 0 24 24" aria-hidden="true" class="rev-lock-ico"><rect x="5" y="10.5" width="14" height="9.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M8.5 10.5V8a3.5 3.5 0 1 1 7 0v2.5" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>قفل</span>'
          : ''}
      </span>
      <span class="rev-title">درس ${fa(b.start)} تا ${fa(b.end)}</span>
      <span class="rev-sub">${sub}</span>
    </button>`;
}
function openReview(no) {
  const lv = currentLevel();
  if (!lv) return;
  const start = (no - 1) * 5;
  const b = reviewBlockAt(start);
  if (!b) return;
  const eps = reviewOpenEps(b);
  /* all five locked → this is a purchase prompt, never a 0-note / 0-question sheet */
  if (!eps.length) { openPaywall(); return; }

  const sheet = $('#revSheet'), scrim = $('#revScrim');
  if (!sheet) return;
  $('#revTitle').textContent = 'مرور درس ' + fa(b.start) + ' تا ' + fa(b.end);
  $('#revLede').textContent = eps.map(e => e.meta.titleFa || e.meta.title).join(' · ');

  const notes = [];
  eps.forEach(e => (e.notes || []).forEach(n => notes.push(n)));
  const qs = [];
  eps.forEach(e => { if (e.quiz && e.quiz.length) qs.push(e.quiz[0]); });

  const body = $('#revBody');
  body.innerHTML = notes.map(n => `
    <div class="rev-note">
      <p class="rev-note-t">${esc(n.title)}</p>
      <p class="rev-note-b">${noteHTML(n.body)}</p>
    </div>`).join('')
    + (qs.length ? '<p class="rev-sep">حالا خودت را امتحان کن</p>' : '')
    + qs.map((q, i) => `
    <div class="rev-q" data-q="${i}">
      <p class="rev-q-term" dir="ltr" lang="en">${esc(q.term)}</p>
      <p class="rev-q-ask">${esc(q.q)}</p>
      <div class="rev-opts">
        ${q.opts.map((o, k) => `<button type="button" class="rev-opt" data-k="${k}">${esc(o)}</button>`).join('')}
      </div>
      <p class="rev-why" hidden>${esc(q.why || '')}</p>
    </div>`).join('');

  body.querySelectorAll('.rev-q').forEach((box, i) => {
    const q = qs[i];
    box.querySelectorAll('.rev-opt').forEach(btn => {
      btn.onclick = () => {
        if (box.dataset.done) return;
        box.dataset.done = '1';
        const k = Number(btn.dataset.k);
        box.querySelectorAll('.rev-opt').forEach((b2, j) => {
          b2.disabled = true;
          if (j === q.a) b2.classList.add('right');
          else if (j === k) b2.classList.add('wrong');
        });
        const why = box.querySelector('.rev-why');
        if (why) why.hidden = false;
        tapHaptic(k === q.a ? 10 : 20);
      };
    });
  });

  saveModalOpener('revSheet');
  closeOtherModals('revSheet');
  scrim.hidden = false;
  requestAnimationFrame(() => scrim.classList.add('on'));
  sheet.classList.add('on');
  setModalAria(sheet, true);
  syncModalLock();
  focusModalEntry(sheet);
  notifyModalOpened('revSheet');
}
function closeReview(opts) {
  const sheet = $('#revSheet'), scrim = $('#revScrim');
  if (!sheet || !sheet.classList.contains('on')) return false;
  const hadFocus = sheet.contains(document.activeElement) || document.activeElement === document.body;
  sheet.classList.remove('on');
  setModalAria(sheet, false);
  syncModalLock();
  scrim.classList.remove('on');
  setTimeout(() => { if (!sheet.classList.contains('on')) scrim.hidden = true; }, 400);
  notifyModalClosed('revSheet', opts);
  if (hadFocus) {
    const back = $('#epList .rev-card');
    restoreModalFocus('revSheet', back, opts);
  }
  return true;
}

function openLessonAt(id, target) {
  if (!canOpen(id)) { openPaywall(); return; }
  if (id !== EPID) loadEpisode(id);
  go(target && DESK_IDS.indexOf(target) !== -1 ? target : 'listen');
  noteLessonEngaged();
}
function openEpisode(id) { openLessonAt(id, 'listen'); }

/* =========================================================
   PAYWALL
   ========================================================= */
/* No price on the button. The number is the store's to show: Bazaar and Myket
   print it in their own payment sheet, in the user's currency and with their
   own formatting, at the moment it actually matters. A price cached in the page
   can also go stale (a panel edit, a currency change, a different account) and
   then the app argues with the store about what the thing costs. */
function payLabel() {
  return 'خرید نسخهٔ کامل';
}
/* One line of feedback under the buy button, and one place that decides how it
   looks. A failure written in the same quiet grey as the caption is read as a
   caption — so anything that went wrong gets the app's existing red, with a
   tinted plate behind it, and everything else stays plain. */
function setPayNote(text, isError) {
  const note = $('#payNote');
  if (!note) return;
  note.textContent = text || '';
  note.classList.toggle('is-error', !!(text && isError));
}

/* True while a store round trip is in flight. The buy and restore buttons are
   locked for that window and the active one carries a spinner — the store is a
   separate app that may need to start, and on a slow build a single call takes
   seconds. A dead-looking button is what makes people tap five times. */
let PAY_BUSY = false;
function setPayBusy(on, which) {
  PAY_BUSY = !!on;
  const buy = $('#payBuy'), restore = $('#payRestore');
  if (buy) {
    buy.disabled = PAY_BUSY || !BILLING;
    buy.classList.toggle('is-busy', PAY_BUSY && which !== 'restore');
  }
  if (restore) {
    restore.disabled = PAY_BUSY;
    restore.classList.toggle('is-busy', PAY_BUSY && which === 'restore');
  }
}

/* The paywall prints counts, and counts drift: every lesson added makes a
   hand-typed "58 lessons" wrong. These are computed from the manifest on every
   paint, so the sheet can never promise something the library does not hold. */
function payFacts() {
  let total = 0, free = 0;
  if (typeof LEVELS !== 'undefined' && Array.isArray(LEVELS)) {
    LEVELS.forEach(lv => {
      total += (lv.episodes || []).length;
      free += (typeof freeList === 'function') ? freeList(lv).length : (lv.free ? 1 : 0);
    });
  }
  const clips = (typeof WORD_AUDIO !== 'undefined' && WORD_AUDIO && WORD_AUDIO.size)
    ? WORD_AUDIO.size : 0;
  return { total: total, free: free, locked: Math.max(0, total - free), clips: clips };
}
function paintPayFacts() {
  const f = payFacts();
  const a = $('#payFactLessons'), b = $('#payFactClips');
  if (a) a.textContent = `${fa(f.locked)} درس دیگر، با متن همزمان و ترجمهٔ فارسی`;
  if (b) b.textContent = `${fa(f.clips)} کلیپ تلفظ، بدون نیاز به اینترنت`;
}
function paintPaywall() {
  const buy = $('#payBuy'), note = $('#payNote'), restore = $('#payRestore');
  paintPayFacts();
  if (buy) { buy.textContent = payLabel(); buy.disabled = PAY_BUSY || !BILLING; }
  if (restore) restore.hidden = !BILLING;
  if (note && !note.textContent) {
    setPayNote(BILLING
      ? 'پرداخت امن از طریق حساب ' + STORE + '. یک بار خرید، برای همیشه.'
      : 'برای خرید، برنامه را از فروشگاه اندروید نصب و اجرا کنید.');
  }
}
function openPaywall(msg) {
  /* bought (or a build with nothing to buy): the purchase sheet stays shut */
  if (hasFullAccess()) return;
  const sheet = $('#paywall'), scrim = $('#payScrim');
  if (!sheet) return;
  saveModalOpener('paywall');
  closeOtherModals('paywall');
  setPayNote(msg || '');
  setPayBusy(false);
  paintPaywall();
  scrim.hidden = false;
  requestAnimationFrame(() => scrim.classList.add('on'));
  sheet.classList.add('on');
  setModalAria(sheet, true);
  syncModalLock();
  focusModalEntry(sheet);
  notifyModalOpened('paywall');
}
function closePaywall(opts) {
  const sheet = $('#paywall'), scrim = $('#payScrim');
  if (!sheet || !sheet.classList.contains('on')) return false;
  setPayBusy(false);
  const hadFocus = sheet.contains(document.activeElement) || document.activeElement === document.body;
  sheet.classList.remove('on');
  setModalAria(sheet, false);
  syncModalLock();
  scrim.classList.remove('on');
  setTimeout(() => { if (!sheet.classList.contains('on')) scrim.hidden = true; }, 400);
  notifyModalClosed('paywall', opts);
  if (hadFocus) {
    const back = $('#epList .ep-card[data-ep="' + EPID + '"]');
    restoreModalFocus('paywall', back, opts);
  }
  return true;
}
function startPurchase() {
  if (!BILLING) { openPaywall('خرید فقط داخل نسخهٔ اندروید ممکن است.'); return; }
  setPayNote('در حال اتصال به ' + STORE + '…');
  setPayBusy(true, 'buy');
  try { BILLING.purchase(); } catch (e) { setPayBusy(false); setPayNote('شروع خرید ممکن نشد.', true); }
}
function restorePurchase() {
  if (!BILLING) return;
  setPayNote('در حال بررسی خرید…');
  setPayBusy(true, 'restore');
  try { BILLING.restore(); } catch (e) { setPayBusy(false); setPayNote('بررسی خرید ممکن نشد.', true); }
}

/* A purchase that lands after the page has booted cannot show its lessons
   yet. Every paid data file was fetched while locked, so what sits in memory
   is the metadata-only stub — an empty transcript — and a top-level
   `const EPISODE_N` cannot be loaded a second time in the same page. The one
   way to get the real files is a reload; by then the native gate has the
   purchase on record and decrypts them. The view the buyer was on is carried
   across so the reload lands back where they were, not on the home screen. */
let unlockReloading = false;
function reloadForUnlock() {
  if (unlockReloading) return;
  unlockReloading = true;
  try {
    sessionStorage.setItem('mh:unlockedView', view || '');
    sessionStorage.setItem('mh:unlockedToast', '1');
  } catch (e) { /* no storage: the reload still fetches the real lessons */ }
  setTimeout(() => location.reload(), 700);
}

/* native → page: { event, unlocked, price, available, message } */
window.onStore = function (s) {
  if (!s) return;
  if (typeof s.price === 'string' && s.price) PRICE = s.price;
  const note = $('#payNote');

  /* the native side may have connected before this script existed; a pulled
     snapshot arrives as event:"state" and must never close an open paywall */
  if (s.event === 'state') {
    if (s.unlocked === true && !UNLOCKED) {
      UNLOCKED = true;
      renderEpisodes(); renderHome(); buildNav(); paintNav(view); if (view === 'progress') renderProgress();
      reloadForUnlock();
    }
    paintPaywall();
    if (note && !note.textContent && s.available === false) {
      setPayNote(STORE + ' روی این دستگاه پیدا نشد.', true);
    }
    return;
  }

  if (s.event === 'unlocked' || s.unlocked === true) {
    const wasLocked = !UNLOCKED;
    UNLOCKED = true;
    setPayBusy(false);
    paintPaywall();
    if (wasLocked) {
      closePaywall();
      toast('خرید انجام شد — همهٔ درس‌ها آزادند');
      renderEpisodes(); renderHome(); buildNav(); paintNav(view); if (view === 'progress') renderProgress();
      reloadForUnlock();
    }
    return;
  }
  if (s.event === 'locked') {
    /* a one-time purchase does not expire; only a refund or a revoked order
       makes the store answer "nothing owned", and only then may we relock */
    setPayBusy(false);
    if (UNLOCKED) {
      UNLOCKED = false;
      renderEpisodes(); renderHome(); buildNav(); paintNav(view); if (view === 'progress') renderProgress();
      toast('خرید فعال نیست — فقط درس رایگان هر سطح آزاد است');
      if (!canOpen(EPID)) { const f = libraryOpenLesson(); if (f) loadEpisode(f, true); }
    }
    paintPaywall();
    return;
  }
  if (s.event === 'price') { paintPaywall(); return; }
  /* cancelling is a decision, not a failure — it stays plain grey */
  if (s.event === 'cancelled') { setPayBusy(false); setPayNote('خرید لغو شد.'); return; }
  if (s.event === 'ready') {
    /* a "store not found" note must not outlive a successful connect: the user
       installs the store and comes back, and the paywall would otherwise keep
       telling them it is missing. paintPaywall() refills the default text. */
    setPayNote('');
    paintPaywall(); return;
  }
  if (s.event === 'connecting') {
    setPayNote(s.message || ('در حال اتصال به ' + STORE + '…'));
    return;
  }
  if (s.event === 'unavailable') {
    setPayBusy(false);
    setPayNote(s.message || (STORE + ' روی این دستگاه پیدا نشد.'), true);
    return;
  }
  if (s.event === 'error') {
    setPayBusy(false);
    setPayNote(s.message || 'خرید ناموفق بود.', true);
  }
};

/* =========================================================
   WELCOME PAYWALL
   ---------------------------------------------------------
   The trial build opens on the paywall at most once per calendar day, and only
   for someone who has not bought it yet — AND only once they have chosen a
   level and had a first taste of the app. It never opens on top of the level
   chooser, and promoDay is stamped only when the sheet actually opens.
   In the app shell it waits for the splash to finish (the native side calls
   window.onSplashDone); a browser opened with ?trial=1 has no splash.
   The stamp uses the LOCAL calendar day, not todayKey() — that one is UTC and
   would roll the offer over at 03:30 in Tehran.
   ========================================================= */
let welcomeShown = false;
let welcomeTimer = null;
let welcomeEngaged = false;    /* opened or started a lesson in this session */
let welcomeReadyAt = Date.now();
let welcomeRetries = 0;

function welcomeEligible() {
  if (welcomeShown || hasFullAccess()) return false;
  if (S.settings.promoDay === localDay()) return false;   // already offered today
  if (view === 'levels') return false;                    // never over level list
  return true;
}
function showWelcomePaywall() {
  if (!welcomeEligible()) return false;
  /* never over a lesson: leaving the lesson schedules the offer again */
  if (DESK_IDS.indexOf(view) !== -1) return false;
  /* Wait until the learner has actually tried at least one lesson (now or in a
     previous visit) so a brand-new visitor is never hit by a paywall before
     experiencing the free lesson. */
  const everTouched = welcomeEngaged || Object.keys(S.ep || {}).some(k => lessonTouched(S.ep[k]));
  if (!everTouched) return false;
  if (anyModalOpen()) {
    /* another sheet/dialog owns the screen: retry quietly, never stack */
    if (welcomeRetries++ < 20) scheduleWelcomePaywall(4000);
    return false;
  }
  const sheet = $('#paywall');
  if (!sheet || sheet.classList.contains('on')) return false;
  welcomeShown = true;
  openPaywall();
  /* stamp only once the sheet is really up, so a no-op open does not burn
     the day's one offer */
  if (sheet.classList.contains('on')) { S.settings.promoDay = localDay(); save(); }
  return sheet.classList.contains('on');
}
function scheduleWelcomePaywall(delay) {
  if (hasFullAccess() || welcomeShown) return;
  if (S.settings.promoDay === localDay()) return;   // nothing to schedule today
  if (BILLING) window.onSplashDone = showWelcomePaywall;
  if (welcomeTimer) clearTimeout(welcomeTimer);
  const ms = typeof delay === 'number' ? delay : (BILLING ? 4200 : 12000);
  welcomeTimer = setTimeout(() => { welcomeTimer = null; showWelcomePaywall(); }, ms);
}
function noteLevelReady() {
  if (!welcomeReadyAt) welcomeReadyAt = Date.now();
  scheduleWelcomePaywall(12000);
}
function noteLessonEngaged() {
  welcomeEngaged = true;   // the offer waits until the learner leaves the lesson
}

/* =========================================================
   HOME
   ========================================================= */
function dueCount() { return VOCAB.filter(v => isDue(card(v.id))).length; }
function masteredCount() { return VOCAB.filter(v => isMastered(D.srs[v.id])).length; }
function overallPct() {
  const srsP = VOCAB.reduce((s, v) => s + clamp((D.srs[v.id] ? D.srs[v.id].interval : 0) / 21, 0, 1), 0);
  const chP = CHUNKS.reduce((s, c) => s + (D.shadow[c.id] ? 1 : 0) + (D.chunkPlay[c.id] ? .3 : 0), 0);
  const qP = (D.quiz.right + D.quiz.wrong) ? D.quiz.right / (D.quiz.right + D.quiz.wrong) : 0;
  const dP = LINES.reduce((s, l) => s + (D.dict[l.i] || 0) / 100, 0) / LINES.length;
  const total = VOCAB.length + CHUNKS.length * 1.3 + 20 + LINES.length;
  const got = srsP + Math.min(chP, CHUNKS.length * 1.3) + qP * 20 + dP * LINES.length;
  return clamp(Math.round(got / total * 100), 0, 100);
}
function ring(pct, size = 68) {
  const r = size / 2 - 5, c = 2 * Math.PI * r, off = c * (1 - pct / 100);
  return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true">
    <circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="var(--home-line)" stroke-width="4.5"/>
    ${pct > 0 ? `<circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="var(--home-sage-ink)" stroke-width="4.5"
      stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${off}"
      transform="rotate(-90 ${size / 2} ${size / 2})"/>` : ''}
    <text x="50%" y="52%" text-anchor="middle" dominant-baseline="middle"
      font-size="16" fill="var(--home-ink)">${fa(pct)}٪</text>
  </svg>`;
}
function renderHome() {
  /* Home answers three questions top to bottom: where was I (continue card),
     what is today (streak / points / cards due), where do I start (the free
     lesson of the browsed level, or the level chooser). A lesson counts as
     in progress when it was practised OR listened to (lessonTouched). */
  const today = $('#homeToday');
  /* the lesson to continue is the most recently played one the learner has
     really worked on — not merely the "active" one, which may only have been
     opened. Earlier builds keyed the card on the active lesson alone, so a
     learner with real progress could land on the new-learner welcome. */
  const touched = EPISODES.filter(e => S.ep && S.ep[e.id] && lessonTouched(S.ep[e.id]) && canOpen(e.id));
  touched.sort((a, b) => (((S.ep[b.id] && S.ep[b.id].lastPlayedAt) || 0) - ((S.ep[a.id] && S.ep[a.id].lastPlayedAt) || 0))
    || ((b.id === EPID ? 1 : 0) - (a.id === EPID ? 1 : 0)));
  const activeEp = touched[0] || null;
  const activeSt = activeEp && S.ep[activeEp.id];
  const canResume = !!activeEp;

  /* the today strip appears only when there is something to show: a row of
     zeros is not motivation for a brand-new learner */
  if (today) {
    const streak = S.streak || 0;
    /* only the habit lives on Home; points and due cards belong to «پیشرفت» */
    const chips = [];
    if (streak && touched.length) chips.push('<span class="today-chip"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3c1 3-2 4.5-2 7.5A2 2 0 0 0 12 12.5c1.2 0 2-.9 2-2 1.8 1.4 3 3.3 3 5.5a5 5 0 0 1-10 0c0-4.6 4-6 5-13z" fill="currentColor"/></svg>' + fa(streak) + ' روز پیوسته</span>');
    today.innerHTML = chips.join('');
    today.hidden = !chips.length;
  }

  const contEl = $('#homeContinue'), welcomeEl = $('#homeWelcome'), startBtn = $('#homeStartBtn');
  const contBtn = $('#homeContinueBtn'), levelsBtn = $('#homeLevelsBtn'), sec = $('#v-home');
  if (contEl) contEl.hidden = !canResume;
  if (welcomeEl) welcomeEl.hidden = canResume;
  if (startBtn) startBtn.hidden = canResume;
  /* the section is named by the heading that is on screen */
  if (sec) sec.setAttribute('aria-labelledby', canResume ? 'homeContTitle' : 'homeHeading');

  if (canResume) {
    const lv = levelFor(activeEp.id);
    const name = (activeEp.meta && (activeEp.meta.titleFa || activeEp.meta.title)) || '';
    const t = $('#homeContTitle'), l = $('#homeContLevel'), pc = $('#homeContPct'), bar = $('#homeContBar');
    if (t) t.textContent = name;
    if (l) l.textContent = lv ? ('سطح ' + lv.code) : '';
    const dur = (activeEp.meta && activeEp.meta.duration) || activeSt.heardDur || 0;
    const pct = dur ? Math.round(clamp((activeSt.heardMax || 0) / dur * 100, 0, 100)) : 0;
    if (pc) pc.textContent = pct >= 95 ? 'تمرین‌ها مانده'
      : (pct > 0 ? fa(pct) + '٪ شنیده‌شده' : 'گوش دادن را شروع کن');
    if (bar) bar.style.width = pct + '%';
    if (contBtn) contBtn.onclick = () => { tapHaptic(8); openLessonAt(activeEp.id, 'listen'); };
  } else if (contBtn) {
    contBtn.onclick = null;
  }

  /* new learner: one tap to the first second of audio — the free lesson of the
     level being browsed (A1's free lesson is a1-10, named by levels.js), shown
     as a real lesson card so the learner knows what they are starting */
  if (startBtn) {
    let startId = hasLevels() ? freeLessonId(currentLevel() || LEVELS[0]) : null;
    const startEp = startId && EPISODES.find(e => e.id === startId);
    if (startEp) {
      const lv = levelFor(startEp.id);
      const lvEl = $('#homeLessonLv'), tEl = $('#homeLessonTitle'), mEl = $('#homeLessonMeta');
      if (lvEl) lvEl.textContent = (lv ? 'درس رایگان سطح ' + lv.code : 'درس رایگان');
      if (tEl) tEl.textContent = (startEp.meta && (startEp.meta.titleFa || startEp.meta.title)) || '';
      if (mEl) {
        const bits = [];
        if (startEp.meta && startEp.meta.duration) bits.push(faDur(startEp.meta.duration));
        if (startEp.vocab && startEp.vocab.length) bits.push(fa(startEp.vocab.length) + ' واژه');
        if (startEp.lines && startEp.lines.length) bits.push(fa(startEp.lines.length) + ' جمله');
        mEl.innerHTML = bits.map(b => '<span>' + b + '</span>').join('');
      }
    }
    startBtn.onclick = () => {
      tapHaptic(8);
      if (!startId) { go(hasLevels() ? 'levels' : 'episodes'); return; }
      if (canOpen(startId)) openLessonAt(startId, 'listen'); else go('levels');
    };
  }
  if (levelsBtn) levelsBtn.onclick = () => { tapHaptic(8); go(hasLevels() ? 'levels' : 'episodes'); };

  renderLevelSwitch();
}

/* Has this lesson been practised at all? Opening a lesson writes an empty
   store for it, so the store's existence proves nothing — the answer is
   whether any review, dictation, shadowing, quiz or production happened. */
function lessonTouched(st) {
  if (!st) return false;
  /* half a minute of real listening is activity: a learner who only listened
     used to come back to an empty welcome screen */
  if ((st.heardMax || 0) >= 30) return true;
  const srs = st.srs || {};
  if (Object.keys(srs).some(k => srs[k] && srs[k].reps > 0)) return true;
  const any = o => o && Object.keys(o).length > 0;
  if (any(st.dict) || any(st.shadow) || any(st.chunkPlay)) return true;
  if ((st.quiz && (st.quiz.right + st.quiz.wrong) > 0)) return true;
  if (st.prod && (st.prod.right + st.prod.wrong) > 0) return true;
  return false;
}

/* =========================================================
   LISTEN
   ========================================================= */
let nowIdx = -2;
function renderTranscript() {
  nowIdx = -2; kwEls = null; kwIdx = -1;      /* the cached word spans are gone with the old DOM */
  $('#trList').innerHTML = LINES.map(l => `    <div class="tr-item" data-i="${l.i}" role="button" tabindex="0" aria-label="پخش از ${fmtTime(l.t)}">
      <div class="ts">${fmtTime(l.t)}</div>
      <div class="body">
        ${l.sp ? `<span class="sp ${l.sp}">${esc(speaker(l.sp).fa)}</span>` : ''}
        <div class="en">${wordsMarkup(l)}</div>
        <div class="fa">${esc(l.fa)}</div>
      </div>
    </div>`).join('');
  const badge = $('#trBadge');
  if (badge) badge.textContent = fa(LINES.length) + ' جمله';
  $$('#trList .tr-item').forEach(el => {
    const playLine = () => {
      const l = LINES[+el.dataset.i];
      playSeg(l.t, l.end, false, true);
    };
    el.onclick = e => {
      if (e.target.closest('.cw')) return;
      playLine();
    };
    el.onkeydown = e => {
      if (e.target !== el || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      playLine();
    };
  });
}
function markNow(t) {
  /* called on every animation frame now, so the scan starts at the line that
     is already lit; only a backward seek needs the sweep from the top */
  let i = 0;
  if (nowIdx >= 0 && nowIdx < LINES.length && t >= LINES[nowIdx].t) i = nowIdx;
  for (let k = i; k < LINES.length; k++) if (t >= LINES[k].t) i = k; else break;
  if (i === nowIdx) return;
  nowIdx = i;
  const l = LINES[i]; if (!l) return;
  const nl = $('#nowLine'); if (nl) nl.scrollTop = 0;   // a long line starts at its first word
  $('#nowEn').innerHTML = wordsMarkup(l);
  $('#nowFa').textContent = l.fa;
  const ml = $('#miniLine');
  if (ml) ml.textContent = l.en;
  $$('#trList .tr-item').forEach(el => el.classList.toggle('on', +el.dataset.i === i));
  bindWordEls();
  markWords(t);
}

/* --- word-level karaoke ---
   One animation-frame loop drives BOTH halves of the sync: which line is
   current and which word inside it is lit.

   The line used to be picked by the 220 ms tick, while only the word inside
   the line was on the fast loop. That made the highlight late by a systematic
   0–220 ms (never early, because it could only ever fire after the fact) at
   every line boundary — the "the light always trails the voice" feel. Reading
   the clock on every frame costs nothing: markNow() returns immediately when
   the line has not changed. */
let kwEls = null, kwIdx = -1, kwTimer = 0;

/* How far ahead of the audio clock the light is allowed to run.
   `currentTime` is the position handed to the output device, so the sound
   reaches the ear 30–80 ms after it, and the ASR segment starts a hair after
   the real onset. Both push the highlight late; the lead pays them back.
   It is a setting because the output buffer differs between the browser and
   the APK, and the listener can trim it from the listen settings. */
const LEAD_MAX = 0.25;
function syncLead() {
  const v = Number(S.settings.syncLead);
  return isFinite(v) ? clamp(v, -LEAD_MAX, LEAD_MAX) : 0.06;
}
/* the single clock every highlight reads */
function syncTime() { return mediaCurrent() + syncLead(); }

function bindWordEls() {
  /* drop the light from the line we are leaving — its spans are still in the
     DOM (only #nowEn is rewritten), so they would stay lit otherwise */
  if (kwEls) kwEls.forEach(p => {
    if (p[0]) p[0].classList.remove('w-on');
    if (p[1]) p[1].classList.remove('w-on');
  });
  kwIdx = -1;
  const item = $('#trList .tr-item.on');
  const inList = item ? Array.from(item.querySelectorAll('.en .w')) : [];
  const inNow = $('#nowEn') ? Array.from($('#nowEn').querySelectorAll('.w')) : [];
  const n = Math.max(inList.length, inNow.length);
  kwEls = n ? Array.from({ length: n }, (_, k) => [inList[k], inNow[k]]) : null;
}
function markWords(t) {
  const l = LINES[nowIdx];
  if (!l || !l.wt || !l.wt.length || !kwEls) return;
  let k = -1;
  for (let j = 0; j < l.wt.length; j++) { if (t >= l.wt[j]) k = j; else break; }
  if (k === kwIdx) return;
  const prev = kwIdx;
  kwIdx = k;
  const paint = (j, on) => {
    const p = kwEls[j]; if (!p) return;
    if (p[0]) p[0].classList.toggle('w-on', on);
    if (p[1]) p[1].classList.toggle('w-on', on);
  };
  if (prev >= 0) paint(prev, false);
  if (k >= 0) paint(k, true);
}
/* line + word from one reading of the clock, so the two can never disagree */
function syncTranscript() {
  const t = syncTime();
  markNow(t);
  markWords(t);
}
function karaokeTick() {
  kwTimer = 0;
  if (view === 'listen') {
    if (mediaPlaying()) {
      syncTranscript();
      kwTimer = requestAnimationFrame(karaokeTick);
      return;
    }
    /* paused: still follow a seek, just without burning frames */
    syncTranscript();
  }
  kwTimer = setTimeout(karaokeTick, 300);
}
function startKaraoke() { if (!kwTimer) karaokeTick(); }

/* the ± trimmer under the listen settings: 40 ms a press, and the value itself
   resets to the default — a listener can tune the residual without a reload */
function initSyncControls() {
  const val = $('#syncVal');
  if (!val) return;
  const STEP = 0.04;
  const paint = () => {
    const ms = Math.round(syncLead() * 1000);
    val.textContent = (ms > 0 ? '+' : '') + fa(ms) + ' ms';
    val.classList.toggle('off', ms === 0);
  };
  const set = (v) => {
    S.settings.syncLead = clamp(+v.toFixed(2), -LEAD_MAX, LEAD_MAX);
    save(); paint();
    syncTranscript();                 // show the new offset on the line already lit
  };
  $('#syncFwd').onclick = () => set(syncLead() + STEP);
  $('#syncBack').onclick = () => set(syncLead() - STEP);
  /* the number itself is the reset: one tap, no extra button in the row */
  val.onclick = () => { set(0.06); toast('هم‌زمانی به حالت پیش‌فرض برگشت'); };
  paint();
}
function initListen() {
  $('#btnPlay').onclick = togglePlay;
  /* ±5 s: fine jumps inside the episode. They keep the play/pause state and
     cancel a sentence repeat boundary so the jump is not pulled back. */
  $('#btnBack5').onclick = () => { tapHaptic(6); mediaSkipBy(-5); };
  $('#btnFwd5').onclick = () => { tapHaptic(6); mediaSkipBy(5); };
  /* Prev/Next jump the audio only — the page must not move under the learner's
     thumb, so there is no scrollIntoView here (the line is lit by karaoke) */
  $('#btnPrev').onclick = () => {
    const l = LINES[Math.max(0, nowIdx - 1)];
    if (l) playSeg(l.t, l.end, false, true);
  };
  $('#btnNext').onclick = () => {
    const l = LINES[Math.min(LINES.length - 1, nowIdx + 1)];
    if (l) playSeg(l.t, l.end, false, true);
  };
  $('#btnLoop').onclick = (e) => {
    PL.loop = !PL.loop;
    /* currentTarget, not target: the button now holds an SVG icon and a click
       on the glyph would otherwise toggle the class on the icon */
    const btn = e.currentTarget;
    btn.classList.toggle('primary', PL.loop);
    if (PL.loop) {
      const l = LINES[nowIdx];
      if (l) { PL.curSeg = { a: l.t, b: l.end }; PL.segEnd = l.end; }
      else if (PL.curSeg) PL.segEnd = PL.curSeg.b;
    } else {
      PL.segEnd = 0;                 // no boundary left behind when repeat is off
    }
    toast(PL.loop ? 'تکرار جمله روشن شد' : 'تکرار خاموش شد');
  };
  $$('#speedBox button').forEach(b => b.onclick = () => setRate(+b.dataset.r));
  $('#btnHideFa').onclick = () => {
    setPref('hideFa', !pref('hideFa'));
    paintReadMode();
  };
  $('#btnHideEn').onclick = () => {
    S.settings.hideEn = !S.settings.hideEn; save();
    paintReadMode();
  };
  applyLevelSettings();
  initSeek();
  initSyncControls();
}

/* The lesson's starting look: called on boot and again after every lesson
   load, because the level may have changed and the defaults come with it. */
function applyLevelSettings() {
  paintReadMode();
  applyRate(pref('rate') || 1);
}

/* Translation / pure-listening state.
   The classes go on the whole listen view, not only on the transcript: the
   "now playing" line inside the player prints the same translation, and it
   used to keep showing it after the toggle was turned off. */
function paintReadMode() {
  const hideFa = !!pref('hideFa'), hideEn = !!S.settings.hideEn;
  const v = $('#v-listen');
  if (v) { v.classList.toggle('hide-fa', hideFa); v.classList.toggle('hide-en', hideEn); }
  const tl = $('#trList');
  if (tl) { tl.classList.toggle('hide-fa', hideFa); tl.classList.toggle('hide-en', hideEn); }
  const bf = $('#btnHideFa'), be = $('#btnHideEn');
  if (bf) bf.textContent = hideFa ? 'نمایش ترجمه' : 'پنهان‌کردن ترجمه';
  if (be) be.textContent = hideEn ? 'خروج از حالت شنیداری خالص' : 'حالت شنیداری خالص';
}
function initSeek() {
  const bar = $('#seek');
  if (!bar) return;
  const track = bar.querySelector('.seek-track') || bar;
  const fill = $('#seekFill');
  /* Only a press that lands on the thin strip around the track starts a seek
     — the time row, the padding under it and the line above stay inert. Once
     the drag has started it owns the pointer: drifting above or below the
     strip (which every real thumb does) must not cancel it, or the preview
     snaps back and the release commits nothing. The strip is a little taller
     than the bar itself — see .seek-track::before in style.css; keep HIT_UP /
     HIT_DOWN in sync with it. */
  const HIT_UP = 12, HIT_DOWN = 6;
  const onStrip = (ev) => {
    const r = track.getBoundingClientRect();
    return ev.clientY >= r.top - HIT_UP && ev.clientY <= r.bottom + HIT_DOWN;
  };
  /* The bar cannot move during a drag (fixed panel height, touch-action:none
     stops scrolling), so the rect is read once on pointerdown instead of on
     every move — no layout read in the middle of the gesture. */
  let dragId = null, rect = null, lastP = 0;
  const ratioAt = (clientX) => {
    if (!rect || !rect.width) return 0;
    return clamp((clientX - rect.left) / rect.width, 0, 1);
  };
  const preview = (p) => {
    lastP = p;
    if (fill) fill.style.width = (p * 100) + '%';
    const tc = $('#tCur'); if (tc) tc.textContent = fmtTime(p * mediaDuration());
  };
  const stop = () => {
    const id = dragId;
    dragId = null; rect = null;
    PL.seeking = false;
    bar.classList.remove('seeking');
    if (id != null) { try { if (track.releasePointerCapture) track.releasePointerCapture(id); } catch (e) {} }
  };
  const down = (ev) => {
    if (dragId != null || PL.seeking) return;
    if (ev.isPrimary === false) return;
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    if (!onStrip(ev)) return;
    dragId = ev.pointerId;
    rect = bar.getBoundingClientRect();
    PL.seeking = true;
    bar.classList.add('seeking');
    preview(ratioAt(ev.clientX));
    try { if (track.setPointerCapture && ev.pointerId != null) track.setPointerCapture(ev.pointerId); } catch (e) {}
  };
  const move = (ev) => {
    if (dragId == null || ev.pointerId !== dragId) return;
    preview(ratioAt(ev.clientX));
  };
  const up = (ev) => {
    if (dragId == null || ev.pointerId !== dragId) return;
    const p = ev.clientX != null ? ratioAt(ev.clientX) : lastP;
    stop();
    PL.segEnd = 0;
    mediaSeek(p * mediaDuration());
    paintTimes();
  };
  const cancel = (ev) => {
    if (dragId == null) return;
    if (ev && ev.pointerId != null && ev.pointerId !== dragId) return;
    stop();
    paintTimes();
  };
  bar.addEventListener('pointerdown', down);
  window.addEventListener('pointermove', move, { passive: true });
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', cancel);
  window.addEventListener('blur', cancel);   // focus lost mid-drag must not freeze the bar
}

/* ---------- sticky mini player ---------- */
function initMini() {
  if (!$('#miniBar')) return;
  $('#miniPlay').onclick = togglePlay;
  $('#miniPrev').onclick = () => $('#btnPrev').click();
  $('#miniNext').onclick = () => $('#btnNext').click();
  $('#miniLoop').onclick = () => { $('#btnLoop').click(); syncMiniLoop(); };
  const back = () => {
    go('listen');
    setTimeout(() => $('#mediaBox').scrollIntoView({ behavior: 'smooth', block: 'center' }), 60);
  };
  const up = $('#miniUp'); if (up) up.onclick = back;
  const ln = $('#miniLine');
  if (ln) { ln.onclick = back; ln.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); back(); } }; }
  const cls = $('#miniClose');
  /* X means close, not pause: a paused player still counts as "has a lesson"
     in updateMini(), so pausing alone left the bar exactly where it was. */
  if (cls) cls.onclick = () => { mediaStop(); updateMini(); };
  initMiniSeek();
  window.addEventListener('scroll', updateMini, { passive: true });
  window.addEventListener('resize', updateMini);
  updateMini();
}
function syncMiniLoop() {
  const on = $('#btnLoop') && $('#btnLoop').classList.contains('primary');
  const m = $('#miniLoop'); if (m) m.classList.toggle('on', !!on);
}
function updateMini() {
  const bar = $('#miniBar'); if (!bar) return;
  /* The bar belongs to the listen tab and to nothing else. On the practice hub
     it used to sit permanently open, floating a transport over a screen whose
     drills already carry their own play buttons — and covering the last station
     while the page was scrolled to the bottom. */
  const onPlayerTab = view === 'listen';

  const box = $('#mediaBox');
  /* the player is only laid out on the listen tab; on any other view its
     offsetParent is null and there is nothing to scroll past */
  const playerInLayout = !!(box && box.offsetParent !== null);
  const scrolledPast = playerInLayout ? box.getBoundingClientRect().bottom < 10 : true;
  /* Audio outlives navigation only while it is actually playing: a phrase clip
     started from the Phrases tab, or a car command resuming playback, keeps the
     transport on screen. A lesson that was paused on the listen tab and then
     left behind is not "playing in the background" — it is just a saved
     position — so no bar follows the learner to another tab. */
  const hasLesson = mediaPlaying() || mediaCurrent() > 0.2;
  const show = onPlayerTab ? (hasLesson && scrolledPast) : mediaPlaying();
  bar.classList.toggle('on', show);
  document.body.classList.toggle('mini-on', show && !onPlayerTab);

  /* Nothing to push: on the listen tab the transcript scrolls under the bar,
     which is what a sticky mini player is for. Padding it would move the very
     element whose position decides whether the bar is shown, so every scroll
     event would flip the bar on and off. */
  document.documentElement.style.setProperty('--mini-h', '0px');
  syncMiniLoop();
}
function initMiniSeek() {
  const bar = $('#miniSeek');
  if (!bar) return;
  const fill = $('#miniFill');
  /* same rule as the main bar: a press must start on the strip (the 3px line
     plus the 6px invisible extension below it, see .mini-progress::after),
     then the drag keeps tracking the finger wherever it drifts vertically.
     Pressing further down on the lesson line still opens the player. */
  const HIT_UP = 0, HIT_DOWN = 6;
  const onStrip = (ev) => {
    const r = bar.getBoundingClientRect();
    return ev.clientY >= r.top - HIT_UP && ev.clientY <= r.bottom + HIT_DOWN;
  };
  let dragId = null, rect = null, lastP = 0;
  const ratioAt = (clientX) => {
    if (!rect || !rect.width) return 0;
    return clamp((clientX - rect.left) / rect.width, 0, 1);
  };
  const preview = (p) => {
    lastP = p;
    if (fill) fill.style.width = (p * 100) + '%';
    const dur = mediaDuration();
    const mt = $('#miniTime');
    if (mt) mt.textContent = fmtTime(p * dur) + ' / ' + fmtTime(dur);
  };
  const stop = () => {
    const id = dragId;
    dragId = null; rect = null;
    PL.seeking = false;
    bar.classList.remove('seeking');
    if (id != null) { try { if (bar.releasePointerCapture) bar.releasePointerCapture(id); } catch (e) {} }
  };
  const down = (ev) => {
    if (dragId != null || PL.seeking) return;
    if (ev.isPrimary === false) return;
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    if (!onStrip(ev)) return;
    dragId = ev.pointerId;
    rect = bar.getBoundingClientRect();
    PL.seeking = true;
    bar.classList.add('seeking');
    preview(ratioAt(ev.clientX));
    try { if (bar.setPointerCapture && ev.pointerId != null) bar.setPointerCapture(ev.pointerId); } catch (e) {}
  };
  const move = (ev) => {
    if (dragId == null || ev.pointerId !== dragId) return;
    preview(ratioAt(ev.clientX));
  };
  const up = (ev) => {
    if (dragId == null || ev.pointerId !== dragId) return;
    const p = ev.clientX != null ? ratioAt(ev.clientX) : lastP;
    stop();
    PL.segEnd = 0;
    mediaSeek(p * mediaDuration());
    paintTimes();
  };
  const cancel = (ev) => {
    if (dragId == null) return;
    if (ev && ev.pointerId != null && ev.pointerId !== dragId) return;
    stop();
    paintTimes();
  };
  bar.addEventListener('pointerdown', down);
  window.addEventListener('pointermove', move, { passive: true });
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', cancel);
  window.addEventListener('blur', cancel);
}
function paintWave(on) { const w = $('#shadowWave'); if (w) w.classList.toggle('live', on && !!window.__rec); }

/* =========================================================
   CHUNKS
   ========================================================= */
let chunkTag = 'همه';
function renderChunks() {
  const tags = ['همه', ...Array.from(new Set(CHUNKS.map(c => c.tag)))];
  $('#chunkFilter').innerHTML = tags.map(t =>
    `<button class="chip ${t === chunkTag ? 'on' : ''}" data-t="${esc(t)}">${esc(t)}</button>`).join('');
  $$('#chunkFilter .chip').forEach(b => b.onclick = () => { chunkTag = b.dataset.t; renderChunks(); });
  const fl = $('#chunkFilterLabel');
  if (fl) fl.textContent = chunkTag === 'همه' ? 'فیلتر موضوعی · همه' : `فیلتر موضوعی · ${chunkTag}`;

  const list = chunkTag === 'همه' ? CHUNKS : CHUNKS.filter(c => c.tag === chunkTag);
  const cnt = $('#chunkCount');
  if (cnt) cnt.textContent = chunkTag === 'همه'
    ? `${fa(CHUNKS.length)} عبارت از این درس — روی پخش بزن تا همان چند ثانیه را بشنوی.`
    : `${fa(list.length)} عبارت در دستهٔ «${chunkTag}».`;
  if (!list.length) {
    $('#chunkList').innerHTML = '<div class="empty">در این دسته عبارتی نیست.</div>';
    return;
  }
  $('#chunkList').innerHTML = list.map(c => `
    <div class="chunk${activeChunkId === c.id && mediaPlaying() ? ' playing' : ''}" data-id="${c.id}">
      <div class="head">
        <button class="play" data-play="${c.id}" title="پخش این عبارت" aria-label="پخش این عبارت">
          <svg class="g-play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8.4 6.05 18.7 12 8.4 17.95z" fill="currentColor" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>
          <svg class="g-pause" viewBox="0 0 24 24" aria-hidden="true"><rect x="6.9" y="5.5" width="3.8" height="13" rx="1.3" fill="currentColor"/><rect x="13.3" y="5.5" width="3.8" height="13" rx="1.3" fill="currentColor"/></svg>
        </button>
        <span class="tag">${esc(c.tag)}</span>
        <span class="chunk-time">${fmtTime(c.t)}</span>
      </div>
      <div class="en" dir="ltr" lang="en">${esc(c.en)}</div>
      <div class="fa">${esc(c.fa)}</div>
      ${c.note ? `<div class="note">${esc(c.note)}</div>` : ''}
    </div>`).join('');

  $$('#chunkList .play').forEach(b => b.onclick = () => {
    const c = CHUNKS.find(x => x.id === b.dataset.play);
    if (!c) return;
    tapHaptic(6);
    if (activeChunkId === c.id && mediaPlaying()) {
      mediaPause();
      clearChunkPlaying();
      return;
    }
    clearChunkPlaying();
    activeChunkId = c.id;
    const row = b.closest('.chunk');
    if (row) row.classList.add('playing');
    playSeg(c.t, c.e, true);
    D.chunkPlay[c.id] = 1;
    save();
  });
}

/* =========================================================
   VOCAB / SRS
   ========================================================= */
let vFilter = 'due';
let vQueue = [], vIdx = 0, vFlipped = false, vVerdict = '', vChecked = false;
/* Two separate review directions, each with its own session (queue + position):
   - recall  = «انگلیسی به فارسی» (see the English word, recall the Persian meaning)
   - produce = «فارسی به انگلیسی» (see the Persian meaning, write the English word)
   Both feed the same SM-2 card memory, but neither borrows the other's place. */
const vmode = () => (S.settings.vMode === 'produce' ? 'produce' : 'recall');
const VDIRS = {
  recall: {
    title: 'انگلیسی به فارسی', code: 'EN → FA',
    sub: 'واژه را ببین، معنی را بگو',
    hint: 'معنی فارسی را به خاطر بیاور — برای دیدن جواب کارت را برگردان',
    reveal: 'نمایش معنی و مثال'
  },
  produce: {
    title: 'فارسی به انگلیسی', code: 'FA → EN',
    sub: 'معنی را ببین، واژه را بنویس',
    hint: 'واژهٔ انگلیسی را بنویس و «بررسی» را بزن — یا برای دیدن پاسخ، کارت را برگردان.',
    reveal: 'نمایش پاسخ انگلیسی'
  }
};
const vSessions = { recall: null, produce: null };
function saveVSession() {
  vSessions[vmode()] = { queue: vQueue.slice(), idx: vIdx, filter: vFilter };
}
function restoreVSession(m) {
  const s = vSessions[m];
  if (s && s.filter === vFilter && s.queue.length) {
    vQueue = s.queue.slice();
    vIdx = Math.min(s.idx, vQueue.length - 1);
  } else {
    buildQueue();
  }
  vFlipped = false; vVerdict = ''; vChecked = false;
}
function resetVocabSessions() { vSessions.recall = null; vSessions.produce = null; }
function setVDir(m) {
  m = m === 'produce' ? 'produce' : 'recall';
  if (m === vmode()) return;
  saveVSession();
  S.settings.vMode = m; save();
  restoreVSession(m);
  renderVocab();
}

const SESSION_CAP = 20;
function buildQueue() {
  let pool = VOCAB.slice();
  if (vFilter === 'due') pool = pool.filter(v => isDue(card(v.id)));
  else if (vFilter === 'new') pool = pool.filter(v => !D.srs[v.id] || D.srs[v.id].reps === 0);
  else if (vFilter === 'hard') pool = pool.filter(v => D.srs[v.id] && D.srs[v.id].lapses > 0 && !isMastered(D.srs[v.id]));
  else if (vFilter === 'mastered') pool = pool.filter(v => isMastered(D.srs[v.id]));
  pool.sort((a, b) => (card(a.id).due || '').localeCompare(card(b.id).due || ''));
  if (vFilter === 'due' || vFilter === 'new') pool = pool.slice(0, SESSION_CAP);
  vQueue = pool; vIdx = 0; vFlipped = false;
}
function renderVocabDirs() {
  const box = $('#vocabDirs');
  if (!box) return;
  const cur = vmode();
  const metaFor = (k) => {
    if (k === cur) {
      if (!vQueue.length) return 'کارتی در این دسته نیست';
      return `نشست فعال · کارت ${fa(vIdx + 1)} از ${fa(vQueue.length)}`;
    }
    const s = vSessions[k];
    if (s && s.filter === vFilter && s.queue.length) return `ادامه از کارت ${fa(Math.min(s.idx + 1, s.queue.length))} از ${fa(s.queue.length)}`;
    return `${fa(vQueue.length)} کارت در نشست`;
  };
  box.innerHTML = ['recall', 'produce'].map(k => {
    const d = VDIRS[k], on = k === cur;
    return `<button type="button" role="tab" class="vdir-tab ${on ? 'on' : ''}" data-vm="${k}" aria-selected="${on ? 'true' : 'false'}">
      <span class="vdir-head"><span class="vdir-title">${d.title}</span><span class="vdir-code" dir="ltr" lang="en">${k === 'produce' ? 'FA→EN' : 'EN→FA'}</span></span>
      <span class="vdir-sub">${d.sub}</span>
      <span class="vdir-prog">${esc(metaFor(k))}</span>
    </button>`;
  }).join('');
  $$('#vocabDirs .vdir-tab').forEach(b => b.onclick = () => { tapHaptic(6); setVDir(b.dataset.vm); });
}
function renderVocab() {
  const filters = [['due', 'آمادهٔ مرور'], ['new', 'کارت‌های نو'], ['hard', 'دشوارها'], ['all', 'همه'], ['mastered', 'مسلط‌شده‌ها']];
  $('#vocabFilter').innerHTML = filters.map(([k, l]) =>
    `<button class="chip ${k === vFilter ? 'on' : ''}" data-f="${k}">${l}</button>`).join('');
  $$('#vocabFilter .chip').forEach(b => b.onclick = () => { vFilter = b.dataset.f; resetVocabSessions(); buildQueue(); renderVocab(); });

  const produce = vmode() === 'produce';
  const vd = VDIRS[produce ? 'produce' : 'recall'];
  renderVocabDirs();

  const total = VOCAB.length, learned = VOCAB.filter(v => D.srs[v.id] && D.srs[v.id].reps > 0).length;
  const mastered = masteredCount(), due = dueCount();
  $('#vocabBar').style.width = Math.round(mastered / total * 100) + '%';
  $('#vocabCount').textContent = vQueue.length
    ? `${vd.title} · ${fa(vQueue.length)} کارت در این نشست${vFilter === 'due' && due > vQueue.length ? ` · ${fa(due - vQueue.length)} کارت دیگر در صف` : ''}`
    : `${vd.title} · کارتی در این دسته نیست`;
  $('#vocabStats').textContent = `${fa(due)} آمادهٔ مرور · ${fa(learned)} شروع‌شده · ${fa(mastered)} مسلط از ${fa(total)}`;

  /* how far through the words you are */
  const cpNow = $('#cpNow'), cpTotal = $('#cpTotal'), cpFill = $('#cpFill'), cpOf = $('#cpOf');
  if (cpNow) {
    const pos = vQueue.length ? vIdx + 1 : 0;
    cpNow.textContent = fa(pos);
    cpTotal.textContent = fa(vQueue.length);
    cpFill.style.width = (vQueue.length ? Math.round(pos / vQueue.length * 100) : 0) + '%';
    cpOf.textContent = `از ${fa(total)} واژهٔ این درس · ${fa(mastered)} مسلط`;
  }

  if (!vQueue.length) {
    $('#vocabStage').innerHTML = `<div class="empty">${EMPTY_GLYPH.check}
      ${vFilter === 'due' ? 'برای امروز تمام شد! فردا کارت‌های تازه‌ای برمی‌گردند.' : 'در این دسته کارتی نیست.'}
      <div class="mt"><button class="btn primary" data-f2="all">مرور همهٔ کارت‌ها</button>
      <button class="btn" data-f2="new">کارت‌های نو</button></div></div>`;
    $$('#vocabStage [data-f2]').forEach(b => b.onclick = () => { vFilter = b.dataset.f2; resetVocabSessions(); buildQueue(); renderVocab(); });
    saveVSession(); renderVocabDirs();
    return;
  }
  if (vIdx >= vQueue.length) vIdx = 0;

  const v = vQueue[vIdx], c = card(v.id);
  sayStop();                            // never let the last word talk over this one
  vVerdict = ''; vChecked = false;
  const lvl = isMastered(c) ? 'مسلط' : c.reps ? `مرحلهٔ ${fa(c.reps)}` : 'نو';
  const pos = vIdx + 1, qLen = vQueue.length;
  const posPct = qLen ? Math.round(pos / qLen * 100) : 0;
  $('#vocabStage').innerHTML = `
    <div class="card">
      <div class="fc-progress">
        <div class="fcp-top">
          <span class="fcp-now">کارت <b>${fa(pos)}</b> از <b>${fa(qLen)}</b></span>
          <button class="fcp-skip" id="fcSkip" type="button">رد کردن</button>
        </div>
        <div class="fcp-bar"><i style="width:${posPct}%"></i></div>
        <div class="fcp-foot">
          <span>${fa(vIdx)} از ${fa(qLen)} کارتِ این نشست خوانده شد</span>
          <span>${fa(mastered)} از ${fa(total)} واژه مسلط</span>
        </div>
      </div>
      <div class="fc-stage">
        <div class="fc ${vFlipped ? 'flip' : ''}" id="fc">
          <div class="fc-face fc-front">
            <div class="fc-tags">
              <span class="pos">${esc(v.pos)} · ${esc(v.tag)}</span>
              <span class="fc-dir-pill">${vd.title}</span>
            </div>
            ${produce ? `
              <div class="a prompt" dir="rtl" lang="fa">${esc(v.fa)}</div>
              <label class="produce-field">
                <input id="fcAnswer" dir="ltr" lang="en" autocomplete="off" spellcheck="false" autocapitalize="none" placeholder="واژهٔ انگلیسی را بنویس">
              </label>
              <button class="btn sm primary" id="fcCheck" type="button">بررسی</button>
              <div class="hint">${vd.hint}</div>
            ` : `
              <div class="q" dir="ltr" lang="en">${esc(v.en)}</div>
              ${v.ipa ? `<div class="ipa" dir="ltr">/${esc(v.ipa)}/</div>` : ''}
              <button class="say-btn" id="sayFront" type="button" title="تلفظ آمریکایی">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
                <span class="say-lbl">تلفظ آمریکایی</span>
              </button>
              <div class="hint">${vd.hint}</div>
            `}
          </div>
          <div class="fc-face fc-back">
            <div class="fc-tags">
              <span class="pos">${lvl}</span>
              <span class="verdict" id="fcVerdict" hidden></span>
            </div>
            <div class="fc-diff-box" id="fcDiffBox" hidden>
              <span class="fc-lbl">پاسخت</span>
              <div class="recall-diff" id="fcDiff" dir="ltr" lang="en"></div>
            </div>
            ${produce ? `
              <div class="fc-block fc-ans">
                <span class="fc-lbl">پاسخ انگلیسی</span>
                <div class="say-row">
                  <span class="say-word lg" dir="ltr" lang="en">${esc(v.en)}</span>
                  <button class="say-btn sm" id="sayBack" type="button" title="تلفظ آمریکایی" aria-label="تلفظ آمریکایی">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
                  </button>
                </div>
                ${v.ipa ? `<div class="ipa" dir="ltr">/${esc(v.ipa)}/</div>` : ''}
              </div>
              <div class="fc-block fc-sec is-fa">
                <span class="fc-lbl">معنی فارسی</span>
                <div class="fa-val">${esc(v.fa)}</div>
              </div>
            ` : `
              <div class="fc-block fc-ans">
                <span class="fc-lbl">معنی فارسی</span>
                <div class="fa-val lg">${esc(v.fa)}</div>
              </div>
              <div class="fc-block fc-sec is-en" dir="ltr">
                <div class="fc-en-line">
                  <span class="say-word" lang="en">${esc(v.en)}</span>
                  <button class="say-btn sm" id="sayBack" type="button" title="تلفظ آمریکایی" aria-label="تلفظ آمریکایی" dir="ltr">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
                  </button>
                </div>
                ${v.ipa ? `<div class="ipa" dir="ltr">/${esc(v.ipa)}/</div>` : ''}
              </div>
            `}
            <div class="fc-block fc-en-extra" dir="ltr" lang="en">
              <div class="def">${esc(v.def)}</div>
              <div class="ex">${esc(v.ex)}</div>
              <div class="ex-actions" dir="rtl">
                <button class="btn sm primary" id="fcPlay" data-play="1">پخش همین جمله</button>
                ${v.segOk ? '' : '<span class="muted ex-note">صدا تقریبی است.</span>'}
              </div>
            </div>
          </div>
        </div>
      </div>
      <div class="fc-actions">
        <button class="btn filled fc-reveal-btn ${vFlipped ? 'hidden' : ''}" id="fcReveal" type="button">${vd.reveal}</button>
        <div class="grades ${vFlipped ? '' : 'hidden'}" id="fcGrades">
          <button class="g1" data-g="0">فراموش کردم<small>&lt; ۱ روز</small></button>
          <button class="g2" data-g="3">سخت بود<small>کوتاه</small></button>
          <button class="g3" data-g="4">خوب بود<small>معمولی</small></button>
          <button class="g4" data-g="5">آسان بود<small>بلند</small></button>
        </div>
      </div>
      <div class="vocab-foot">
        <span class="vocab-keys">کلیدها: <span class="kbd">1</span> فراموش · <span class="kbd">2</span> سخت · <span class="kbd">3</span> خوب · <span class="kbd">4</span> آسان · <span class="kbd">Space</span> برگرداندن کارت</span>
        <div class="row">
          <button class="btn sm ghost ${vFlipped ? '' : 'hidden'}" id="fcFlip">برگرداندن به روی کارت</button>
        </div>
      </div>
    </div>`;

  const fc = $('#fc');
  const syncFlipUi = () => {
    fc.classList.toggle('flip', vFlipped);
    const rev = $('#fcReveal'), grd = $('#fcGrades'), flp = $('#fcFlip');
    if (rev) rev.classList.toggle('hidden', vFlipped);
    if (grd) grd.classList.toggle('hidden', !vFlipped);
    if (flp) flp.classList.toggle('hidden', !vFlipped);
  };
  const toggleFlip = () => { vFlipped = !vFlipped; tapHaptic(6); syncFlipUi(); };
  /* tap the card to turn it over — and tap it again to turn it back */
  fc.onclick = toggleFlip;
  const revBtn = $('#fcReveal');
  if (revBtn) revBtn.onclick = toggleFlip;
  $$('#vocabStage .grades button').forEach(b => b.onclick = () => grade(+b.dataset.g));
  const pb = $('#fcPlay');
  if (pb) pb.onclick = (e) => { e.stopPropagation(); playSeg(v.t, v.e, true); };
  const sF = $('#sayFront'), sB = $('#sayBack');
  if (sF) sF.onclick = (e) => { e.stopPropagation(); sayWord(v.en, sF, v.say); };
  if (sB) sB.onclick = (e) => { e.stopPropagation(); sayWord(v.en, sB, v.say); };
  // warm whichever recording this user actually hears first
  sayPreload(saySourcesFor(v.en, v.say)[0]);

  const ans = $('#fcAnswer');
  if (ans) {
    const submit = () => {
      if (vChecked) return;                 // one attempt per card
      const typed = ans.value.trim();
      if (!typed) { ans.focus(); return; }
      const r = scoreDict(typed, v.en);
      vVerdict = r.score >= 90 ? 'ok' : r.score >= 60 ? 'near' : 'no';
      vChecked = true;
      if (!D.prod) D.prod = { right: 0, wrong: 0 };
      if (vVerdict === 'ok') D.prod.right++; else D.prod.wrong++;
      save();                               // retrieval accuracy is part of progress
      vFlipped = true;
      syncFlipUi();
      const slot = $('#fcVerdict');
      if (slot) {
        slot.hidden = false;
        slot.className = 'verdict ' + vVerdict;
        slot.textContent = vVerdict === 'ok' ? 'درست نوشتی'
          : vVerdict === 'near' ? 'نزدیک بود · کلمه‌ای کم یا اضافه بود' : 'دوباره ببین';
      }
      const diff = $('#fcDiff'), dbox = $('#fcDiffBox');
      if (diff) diff.innerHTML = r.html;
      /* a correct word already sits right below as the answer — only show the
         diff when the learner actually got something wrong or partial */
      if (dbox) dbox.hidden = vVerdict === 'ok';
      fitCardHeight();
    };
    ans.addEventListener('click', e => e.stopPropagation());
    ans.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
    const wrap = ans.closest('.produce-field');
    if (wrap) wrap.addEventListener('click', e => e.stopPropagation());
    const chk = $('#fcCheck');
    if (chk) chk.onclick = (e) => { e.stopPropagation(); submit(); };
    setTimeout(() => { try { ans.focus(); } catch (e) {} }, 40);
  }
  $('#fcFlip').onclick = (e) => {
    e.stopPropagation();
    toggleFlip();
  };
  $('#fcSkip').onclick = () => { vIdx = (vIdx + 1) % vQueue.length; vFlipped = false; renderVocab(); };
  syncFlipUi();
  saveVSession(); renderVocabDirs();
  fitCardHeight();
}
function fitCardHeight() {
  const fc = $('#fc');
  if (!fc) return;
  if (!fc.offsetParent) { fc.style.height = ''; return; }   /* hidden view: renderVocab on open re-fits */
  fc.style.height = 'auto';
  let need = 360;
  fc.querySelectorAll('.fc-face').forEach(f => { need = Math.max(need, Math.ceil(f.scrollHeight) + 4); });
  fc.style.height = Math.min(720, need) + 'px';
}
window.addEventListener('resize', () => { if (view === 'vocab') fitCardHeight(); });
function grade(g) {
  if (!vFlipped) {
    vFlipped = true;
    const rev = $('#fcReveal');
    if (rev) rev.click();
    else $('#fc').classList.add('flip');
    return;
  }
  tapHaptic(8);
  const v = vQueue[vIdx], c = card(v.id);
  const iv = srsUpdate(c, g);
  touchDay();
  addXp(g === 0 ? 2 : g === 3 ? 6 : g === 4 ? 10 : 12);
  save();
  toast(g === 0 ? `دوباره فردا · ${v.en.split(' ')[0]}` : `مرور بعدی: ${fa(iv)} روز دیگر`);
  vIdx++;
  vFlipped = false;
  if (g === 0 && vQueue.length < 60) vQueue.push(v);      // فراموش‌شده‌ها در همین نشست برمی‌گردند
  if (vIdx >= vQueue.length) { buildQueue(); renderVocab(); return; }
  renderVocab();
}

/* =========================================================
   PRACTICE HUB
   ========================================================= */
/* which station is open, if any — the back gesture reads this */
let practiceOpen = null;
function renderPractice() {
  /* Returning from another tab keeps an open drill open: same phrase index,
     score card and untouched sentence box. Only explicit exit («بازگشت به تمرین‌ها»,
     hardware Back on this tab, or loading another lesson) closes it. */
  if (practiceOpen) {
    if (practiceOpen === 'shadow') startShadowAiSync();
    renderLessonFoot();
    return;
  }
  const ico = {
    dict: '<path d="M4 20h4l10-10-4-4L4 16v4z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
    shadow: '<path d="M12 3a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3zM5 11a7 7 0 0 0 14 0M12 18v3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
    quiz: '<path d="M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM8 12l3 3 5-6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
    speak: '<path d="M4 5h16v11H9l-5 4V5z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>'
  };
  const items = [
    { i: 'dict', t: 'دیکتهٔ شنیداری', s: 'جمله را بشنو و بنویس', m: `${fa(LINES.length)} جمله`, id: 'dict' },
    { i: 'shadow', t: 'تکرار هم‌زمان', s: 'با گوینده بگو و صدایت را مقایسه کن', m: `${fa(CHUNKS.length)} عبارت`, id: 'shadow' },
    { i: 'quiz', t: 'آزمون درس', s: 'به سؤال‌ها پاسخ بده و توضیح را ببین', m: `${fa(QUIZ.length + SCRAMBLE.length)} سؤال`, id: 'quiz' },
    { i: 'speak', t: 'گفتار و نوشتار', s: 'با الگوی آماده، پاسخ خودت را بساز', m: `${fa(SPEAK_TASKS.length)} تمرین`, id: 'speak' }
  ];
  $('#practicePlan').innerHTML = items.map(x => `
    <button type="button" class="plan-item practice-station" data-p="${x.id}">
      <span class="ps-ico" aria-hidden="true"><svg viewBox="0 0 24 24">${ico[x.i]}</svg></span>
      <span class="ps-body">
        <b>${esc(x.t)}</b>
        <span class="ps-sub">${esc(x.s)}</span>
        <span class="ps-meta">${esc(x.m)}</span>
      </span>
      <span class="station-arrow" aria-hidden="true"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14 6-6 6 6 6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
    </button>`).join('');
  $$('#practicePlan .plan-item').forEach(el => el.onclick = () => openPractice(el.dataset.p));
}
function openPractice(id) {
  ['dict', 'shadow', 'quiz', 'speak'].forEach(k => $('#p-' + k).classList.toggle('hidden', k !== id));
  $('#practicePlan').closest('.card').classList.add('hidden');
  practiceOpen = id;
  if (typeof paintNav === 'function') paintNav(view);
  if (id === 'dict') startDict();
  if (id === 'shadow') startShadow();
  if (id === 'quiz') startQuiz();
  if (id === 'speak') renderSpeak();
  renderLessonFoot();
  $('#p-' + id).scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function closePractice() {
  ['dict', 'shadow', 'quiz', 'speak'].forEach(k => $('#p-' + k).classList.add('hidden'));
  $('#practicePlan').closest('.card').classList.remove('hidden');
  practiceOpen = null;
  if (typeof paintNav === 'function') paintNav(view);
  hideMicHelp();
  restoreTempRate();
  stopRec();
  stopShadowAiSync();
  renderLessonFoot();
}
function initPractice() {
  ['dict', 'shadow', 'quiz', 'speak'].forEach(k => $('#' + k + 'Exit').onclick = closePractice);
  initDict(); initShadow(); initQuiz(); initSpeak();
}

/* ---------------- DICTATION ---------------- */
let dictPool = [], dictIdx = 0, dictCur = null, dictTarget = null, dictWordMode = false;

/* FR-010: at A1 the task is one missing word, at A2 and above it is the whole
   sentence. Blanks are never taken from function words — a gap where "the"
   used to be teaches nothing and is guessable from the grammar alone. */
const CLOZE_SKIP = ('a an the and or but so to of in on at for with from by is are was were be '
  + 'been being am do does did not no yes i you he she it we they me him her us them my your '
  + 'his its our their this that these those there here what who whom how why when where '
  + 'can could will would should may might must have has had').split(' ');

function pickCloze(en) {
  const all = [...en.matchAll(/[A-Za-z][A-Za-z']*/g)];
  const content = all.filter(m => m[0].length >= 3
    && CLOZE_SKIP.indexOf(m[0].toLowerCase()) === -1);
  const pool = content.length ? content : all;
  if (!pool.length) return null;
  return pool[Math.floor(Math.random() * pool.length)];
}
function clozeHtml(en, hit) {
  return esc(en.slice(0, hit.index))
    + '<span class="cloze-gap">____</span>'
    + esc(en.slice(hit.index + hit[0].length));
}

function startDict() {
  if (!dictPool.length) dictPool = shuffle(LINES.filter(l => l.sp !== 'N' || l.en.length < 90)).slice(0, 20);
  dictIdx = 0; loadDict();
}
function loadDict() {
  if (dictIdx >= dictPool.length) {
    const avg = Math.round(dictPool.reduce((s, l) => s + (D.dict[l.i] || 0), 0) / dictPool.length);
    $('#dictResult').innerHTML = `<div class="empty">${EMPTY_GLYPH.flag}
      دور تمام شد — میانگین دقت: <b>${fa(avg)}٪</b>
      <div class="mt"><button class="btn primary" id="dictAgain">یک دور دیگر</button></div></div>`;
    $('#dictAgain').onclick = () => { dictPool = []; startDict(); };
    $('#dictProgress').textContent = '';
    return;
  }
  dictCur = dictPool[dictIdx];
  /* the level decides the shape of the task, not a global setting */
  const wordMode = pref('dictMode') === 'word';
  const gap = wordMode ? pickCloze(dictCur.en) : null;
  dictTarget = gap ? gap[0] : dictCur.en;
  /* a flag, not `dictTarget !== dictCur.en`: a one-word sentence ("Thanks!")
     would compare equal and silently fall back to sentence mode */
  dictWordMode = !!gap;
  const cz = $('#dictCloze');
  if (cz) {
    if (gap) { cz.innerHTML = clozeHtml(dictCur.en, gap); cz.hidden = false; }
    else { cz.innerHTML = ''; cz.hidden = true; }
  }
  const ds = $('#dictSub');
  if (ds) {
    ds.textContent = gap
      ? 'جمله را می‌شنوی و واژهٔ جاافتاده را می‌نویسی.'
      : 'جمله را می‌شنوی و می‌نویسی. حساس‌ترین تمرین برای گوش و املا.';
  }
  $('#dictInput').value = '';
  $('#dictResult').innerHTML = '';
  $('#dictProgress').textContent = `جملهٔ ${fa(dictIdx + 1)} از ${fa(dictPool.length)}`;
  $('#dictInput').focus();
}
function initDict() {
  $('#dictPlay').onclick = () => { restoreTempRate(); if (dictCur) playSeg(dictCur.t, dictCur.end, true); };
  $('#dictSlow').onclick = () => { if (dictCur) playSlowSeg(dictCur.t, dictCur.end); };
  $('#dictRepeat').onclick = () => { restoreTempRate(); if (dictCur) playSeg(dictCur.t, dictCur.end, true); };
  $('#dictCheck').onclick = () => {
    if (!dictCur) return;
    const typed = $('#dictInput').value.trim();
    if (!typed) { toast('اول چیزی بنویس'); return; }
    tapHaptic(8);
    const r = scoreDict(typed, dictTarget);
    const wordMode = dictWordMode;
    const best = Math.max(D.dict[dictCur.i] || 0, r.score);
    D.dict[dictCur.i] = best; save(); touchDay(); addXp(Math.round(r.score / 10));
    const cls = r.score >= 90 ? 'good' : r.score >= DICTATION_MIN ? 'mid' : 'bad';
    $('#dictResult').innerHTML = `
      <div class="card tight">
        <div class="spread">
          <div class="score-badge ${cls}">${fa(r.score)}<span style="font-size:12px">٪</span></div>
          <div class="muted">${r.score >= 95 ? 'عالی و بی‌نقص!'
            : r.score >= DICTATION_MIN ? (wordMode ? 'درست بود.' : 'خوب بود — چند کلمه را از دست دادی.')
            : 'دوباره گوش بده و امتحان کن.'}</div>
        </div>
        ${wordMode ? `<div class="mt-s"><b style="font-size:12.5px">واژهٔ جاافتاده:</b>
          <span dir="ltr" class="mono-en">${esc(dictTarget)}</span></div>` : ''}
        <div class="mt-s"><b style="font-size:12.5px">متن اصلی:</b><div class="diff">${r.html}</div></div>
        <div class="mt-s"><b style="font-size:12.5px">ترجمه:</b><div style="font-size:12.5px;color:var(--text-2);line-height:1.9">${esc(dictCur.fa)}</div></div>
        <div class="row mt"><button class="btn primary" id="dictNext">جملهٔ بعد</button>
        <button class="btn" id="dictRetry">دوباره بنویس</button></div>
      </div>`;
    $('#dictNext').onclick = () => { dictIdx++; loadDict(); };
    $('#dictRetry').onclick = () => { $('#dictInput').value = ''; $('#dictResult').innerHTML = ''; $('#dictInput').focus(); };
  };
  $('#dictShow').onclick = () => {
    if (!dictCur) return;
    D.dict[dictCur.i] = D.dict[dictCur.i] || 0;
    const wordMode = dictWordMode;
    $('#dictResult').innerHTML = `<div class="card tight">
      ${wordMode ? `<div class="mt-s"><b style="font-size:12.5px">واژهٔ جاافتاده:</b>
        <span dir="ltr" class="mono-en">${esc(dictTarget)}</span></div>` : ''}
      <div class="diff">${esc(dictCur.en)}</div>
      <div class="mt-s" style="font-size:12.5px;color:var(--text-2);line-height:1.9">${esc(dictCur.fa)}</div>
      <div class="row mt"><button class="btn primary" id="dictNext2">جملهٔ بعد</button></div></div>`;
    $('#dictNext2').onclick = () => { dictIdx++; loadDict(); };
  };
  $('#dictSkip').onclick = () => { dictIdx++; loadDict(); };
  $('#dictInput').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#dictCheck').click(); }
  });
}
function norm(s) {
  return String(s).toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/[^a-z0-9'\s]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}
/* LCS alignment → coloured diff HTML + accuracy score */
function scoreDict(typed, target) {
  const A = norm(typed).split(' ').filter(Boolean);
  const B = norm(target).split(' ').filter(Boolean);
  const n = A.length, m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = []; let i = 0, j = 0, hit = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push(['ok', B[j]]); hit++; i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push(['extra', A[i]]); i++; }
    else { out.push(['miss', B[j]]); j++; }
  }
  while (j < m) { out.push(['miss', B[j]]); j++; }
  while (i < n) { out.push(['extra', A[i]]); i++; }
  const score = m ? Math.round(hit / m * 100) : 0;
  const html = out.map(([k, w]) =>
    k === 'ok' ? `<span class="ok">${esc(w)}</span>`
    : k === 'miss' ? `<span class="miss">${esc(w)}</span>`
    : `<span class="no">${esc(w)}</span>`).join(' ');
  return { score, html };
}

/* ---------------- SHADOWING ---------------- */
let shIdx = 0, rec = null, mediaRec = null, audioUrl = null, bars = [];
let shLastScore = null, shScoringFor = null, shEpoch = 0, shReqSeq = 0, shAiCache = { state: 'missing' };
let shAiTimer = 0, shAiRenderKey = '';
function startShadow() {
  if (!bars.length) {
    $('#shadowWave').innerHTML = Array.from({ length: 28 }, () => '<i></i>').join('');
    bars = $$('#shadowWave i');
  }
  shLastScore = null; shScoringFor = null;
  shIdx = 0; loadShadow();
  startShadowAiSync();
  if (!navigator.mediaDevices || !window.MediaRecorder) {
    $('#shadowHint').textContent = 'ضبط صدا در این مرورگر پشتیبانی نمی‌شود — می‌توانی بلند تکرار کنی.';
  }
}
function loadShadow() {
  const c = CHUNKS[shIdx];
  restoreTempRate();
  shEpoch++;
  shLastScore = null;
  shScoringFor = null;
  $('#shadowEn').textContent = c.en;
  $('#shadowFa').textContent = c.fa;
  $('#shadowCount').textContent = `عبارت ${fa(shIdx + 1)} از ${fa(CHUNKS.length)}`;
  const posFill = $('#shPosFill');
  if (posFill) posFill.style.width = `${CHUNKS.length ? ((shIdx + 1) / CHUNKS.length) * 100 : 0}%`;
  $('#shadowPlayback').innerHTML = '';
  paintShadowAi();
  renderSelfRate();
}
function renderSelfRate() {
  const c = CHUNKS[shIdx], got = D.shadow[c.id];
  let hint = 'خودت را ارزیابی کن';
  if (shLastScore && shLastScore.chunkId === c.id && shLastScore.res && shLastScore.res.ok) {
    const sug = shLastScore.res.suggestedSelfRate || 2;
    const label = sug === 3 ? 'مثل خودش' : sug === 2 ? 'قابل قبول' : 'دوباره لازم دارد';
    hint = `خودت را ارزیابی کن (پیشنهاد: ${label})`;
  }
  $('#shadowRate').innerHTML = `
    <div class="muted center" style="margin-bottom:8px">${esc(hint)}</div>
    <div class="self-rate">
      <button class="btn ${got === 1 ? 'bad' : ''}" data-r="1">دوباره لازم دارم</button>
      <button class="btn ${got === 2 ? 'ok' : ''}" data-r="2">قابل قبول بود</button>
      <button class="btn ${got === 3 ? 'ok' : ''}" data-r="3">مثل خودش گفتم</button>
    </div>`;
  $$('#shadowRate button').forEach(b => b.onclick = () => {
    tapHaptic(8);
    D.shadow[c.id] = +b.dataset.r; save(); touchDay();
    addXp(+b.dataset.r * 5);
    toast(+b.dataset.r === 3 ? 'عالی! ثبت شد' : 'ثبت شد — دوباره تمرین کن');
    renderSelfRate();
  });
}
function initShadow() {
  $('#shadowPlay').onclick = () => { restoreTempRate(); const c = CHUNKS[shIdx]; playSeg(c.t, c.e, true); };
  $('#shadowSlow').onclick = () => { const c = CHUNKS[shIdx]; playSlowSeg(c.t, c.e); };
  $('#shadowNext').onclick = () => { tapHaptic(8); shIdx = (shIdx + 1) % CHUNKS.length; loadShadow(); };
  $('#shadowPrev').onclick = () => { tapHaptic(8); shIdx = (shIdx - 1 + CHUNKS.length) % CHUNKS.length; loadShadow(); };
  $('#shadowMic').onclick = toggleRec;
  const aiBox = $('#shadowAi');
  if (aiBox) aiBox.addEventListener('click', e => {
    const b = e.target && e.target.closest ? e.target.closest('[data-shai]') : null;
    if (!b) return;
    const h = shadowBridge();
    if (!h) return;
    const act = b.dataset.shai;
    tapHaptic(8);
    try {
      if (act === 'dl') { b.disabled = true; h.downloadShadowModel(); startShadowAiSync(); setTimeout(paintShadowAi, 250); }
      else if (act === 'cancel') { h.cancelShadowDownload(); setTimeout(paintShadowAi, 200); }
      else if (act === 'del') {
        if (confirm('بستهٔ ارزیابی خودکار (حدود ۴۵ مگابایت) از حافظه پاک شود؟')) {
          h.deleteShadowModel();
          shLastScore = null; shScoringFor = null;
          setTimeout(paintShadowAi, 150);
        }
      }
    } catch (err) { toast('ارتباط با بخش ارزیابی صوت برقرار نشد.'); }
  });
  /* coming back from the system settings page: the permission may have been
     switched on while the app was in the background */
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (practiceOpen === 'shadow') startShadowAiSync();
    const box = $('#micHelp');
    if (!box || box.hidden) return;
    const h = micHost();
    if (h && h.micState && h.micState() === 'granted') { hideMicHelp(); toast('میکروفون آماده است'); }
  });
}

/* ---------- microphone ----------
   One flat "access was not granted" covered four different failures and told
   the user nothing they could act on. Each path now says what happened, and
   where the app can do something about it, offers that instead of a dead end. */
let micRetry = false;
function micHost() {
  const h = window.AndroidHost;
  return (h && typeof h.micState === 'function') ? h : null;
}
function showMicHelp(text, label, act) {
  const box = $('#micHelp'), t = $('#micHelpText'), b = $('#micHelpAction');
  if (!box) return;
  if (t) t.textContent = text;
  if (b) {
    if (label && act) { b.hidden = false; b.textContent = label; b.onclick = act; }
    else b.hidden = true;
  }
  box.hidden = false;
}
function hideMicHelp() { const b = $('#micHelp'); if (b) b.hidden = true; }

async function micPermissionState() {
  try {
    if (!navigator.permissions || !navigator.permissions.query) return 'unknown';
    const s = await navigator.permissions.query({ name: 'microphone' });
    return s.state;                     // granted · denied · prompt
  } catch (e) { return 'unknown'; }     // Firefox has no microphone descriptor
}

function micFailed(e) {
  const name = (e && e.name) || '';
  const h = micHost();
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    showMicHelp('میکروفونی روی این دستگاه پیدا نشد.');
    return;
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    showMicHelp('میکروفون باز نشد. اگر برنامهٔ دیگری در حال مکالمه یا ضبط است ببندش، و در تنظیمات سریع اندروید مطمئن شو «دسترسی میکروفون» خاموش نمانده باشد.',
      'دوباره امتحان کن', () => { hideMicHelp(); toggleRec(); });
    return;
  }
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
    let native = 'prompt';
    if (h) { try { native = h.micState(); } catch (err) {} }
    if (native === 'blocked') {
      if (h) showMicHelp('دسترسی میکروفون برای این برنامه بسته شده است. از تنظیمات، مجوز میکروفون را روشن کن و برگرد.',
        'تنظیمات برنامه', () => { try { h.openAppSettings(); } catch (err) {} });
      else showMicHelp('میکروفون برای این صفحه بسته شده است. از قفلِ نوار آدرس، دسترسی میکروفون را روی «اجازه» بگذار و صفحه را دوباره باز کن.');
      return;
    }
    micPermissionState().then(state => {
      if (state === 'denied') {
        if (h) showMicHelp('دسترسی میکروفون برای این برنامه بسته شده است. از تنظیمات، مجوز میکروفون را روشن کن و برگرد.',
          'تنظیمات برنامه', () => { try { h.openAppSettings(); } catch (err) {} });
        else showMicHelp('میکروفون برای این صفحه بسته شده است. از قفلِ نوار آدرس، دسترسی میکروفون را روی «اجازه» بگذار و صفحه را دوباره باز کن.');
        return;
      }
      if (h) {
        showMicHelp('برای ضبط صدا اجازهٔ میکروفون را در پنجرهٔ بازشده تأیید کن.',
          'اجازهٔ میکروفون', () => { micRetry = true; try { h.requestMic(); } catch (err) {} });
      } else {
        showMicHelp('مرورگر اجازهٔ میکروفون را نداد. یک بار دیگر بزن و در پنجرهٔ بالا «اجازه دادن» را انتخاب کن.',
          'دوباره امتحان کن', () => { hideMicHelp(); toggleRec(); });
      }
    });
    return;
  }
  showMicHelp('ضبط صدا شروع نشد. یک بار دیگر امتحان کن.');
}

/* native → page, after the Android runtime dialog is answered */
window.onMicPermission = function (state) {
  const again = micRetry;
  micRetry = false;
  if (state === 'granted') {
    hideMicHelp();
    toast('میکروفون آماده است');
    if (again) toggleRec();
  } else {
    micFailed({ name: 'NotAllowedError' });
  }
};

/* ---------- opening the microphone ----------
   `{audio: true}` is not a request the WebView can always satisfy: on some
   phones the first attempt fails with NotReadableError even though nothing
   else holds the mic. Asking for a plainer configuration often succeeds, so
   the capture is tried in a small ladder, simplest last. */
async function openMicStream() {
  const tries = [
    { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } },
    { audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } },
    { audio: { channelCount: 1 } },
    { audio: true }
  ];
  let last = null;
  for (const c of tries) {
    try { return await navigator.mediaDevices.getUserMedia(c); }
    catch (e) {
      last = e;
      /* a refusal will not turn into a grant by asking again */
      if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError' || e.name === 'PermissionDeniedError')) throw e;
    }
  }
  throw last || new Error('mic');
}

/* ---------- recorded-clip player ----------
   `<audio controls>` draws the browser's own player: a grey slab with Chrome's
   overflow menu, in a type system that belongs to no part of this app. What
   follows is the same transport as the listen screen — a clay circle, a
   hairline sage rail, mono times — shrunk to one clip. */
function clipCard(host, url, title, extraHTML) {
  host.innerHTML = `
    <div class="rec-card">
      <div class="rec-head">
        <span class="rec-mark" aria-hidden="true"></span>
        <b>${esc(title)}</b>
      </div>
      <div class="clip">
        <button class="clip-play" aria-label="پخش صدای ضبط‌شده">
          <svg class="g-play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8.5 5.65c0-.82.9-1.33 1.6-.9l9.75 6.35c.63.41.63 1.39 0 1.8l-9.75 6.35c-.7.43-1.6-.08-1.6-.9V5.65z" fill="currentColor"/></svg>
          <svg class="g-pause" viewBox="0 0 24 24" aria-hidden="true"><rect x="6.5" y="5" width="4" height="14" rx="1.4" fill="currentColor"/><rect x="13.5" y="5" width="4" height="14" rx="1.4" fill="currentColor"/></svg>
        </button>
        <div class="clip-main">
          <div class="clip-seek" role="slider" tabindex="0" aria-label="جای پخش">
            <div class="seek-track"><i></i></div>
            <div class="seek-times"><span data-cur>0:00</span><span data-dur>0:00</span></div>
          </div>
        </div>
      </div>
      ${extraHTML || ''}
    </div>`;
  const root = host.querySelector('.rec-card');
  wireClip(root, url);
  return root;
}

function wireClip(root, url) {
  const audio = new Audio();
  audio.preload = 'metadata';
  audio.src = url;

  const btn = root.querySelector('.clip-play');
  const seek = root.querySelector('.clip-seek');
  const fill = root.querySelector('.seek-track i');
  const cur = root.querySelector('[data-cur]');
  const dur = root.querySelector('[data-dur]');

  const paint = () => {
    const d = audio.duration;
    const ok = d && isFinite(d);
    const p = ok ? clamp(audio.currentTime / d, 0, 1) : 0;
    fill.style.width = (p * 100) + '%';
    cur.textContent = fmtTime(audio.currentTime || 0);
    dur.textContent = ok ? fmtTime(d) : '—';
  };

  audio.addEventListener('loadedmetadata', paint);
  audio.addEventListener('timeupdate', paint);
  audio.addEventListener('play', () => btn.classList.add('on'));
  audio.addEventListener('pause', () => btn.classList.remove('on'));
  audio.addEventListener('ended', () => {
    btn.classList.remove('on');
    audio.currentTime = 0;
    paint();
  });

  btn.onclick = () => {
    if (audio.paused) { const p = audio.play(); if (p && p.catch) p.catch(() => {}); }
    else audio.pause();
  };

  const at = (ev) => {
    const r = seek.getBoundingClientRect();
    const x = (ev.touches ? ev.touches[0].clientX : ev.clientX) - r.left;
    const d = audio.duration;
    if (!d || !isFinite(d)) return;
    audio.currentTime = clamp(x / r.width, 0, 1) * d;
    paint();
  };
  seek.addEventListener('pointerdown', (ev) => {
    at(ev);
    /* a synthetic event carries no live pointer; capture must not throw */
    try { if (seek.setPointerCapture && ev.pointerId != null) seek.setPointerCapture(ev.pointerId); } catch (e) {}
  });
  seek.addEventListener('pointermove', (ev) => { if (ev.buttons) at(ev); });
  seek.addEventListener('keydown', (ev) => {
    const d = audio.duration || 0;
    if (ev.key === 'ArrowLeft') { ev.preventDefault(); audio.currentTime = Math.max(0, audio.currentTime - 3); paint(); }
    if (ev.key === 'ArrowRight') { ev.preventDefault(); audio.currentTime = Math.min(d, audio.currentTime + 3); paint(); }
  });

  root.__audio = audio;   // kept for the sequential A/B playback
  paint();
}

function nativeRecAvailable() {
  const h = micHost();
  return !!(h && typeof h.startNativeRec === 'function' && typeof h.stopNativeRec === 'function');
}

function recCard(url) {
  clipCard($('#shadowPlayback'), url, 'صدای تو', `
    <div class="rec-actions">
      <button class="btn sm" id="shModel">صدای اصلی</button>
      <button class="btn sm ghost" id="shBoth">پشت‌سرهم: اصلی ← من</button>
    </div>`);
  $('#shModel').onclick = () => { const c = CHUNKS[shIdx]; playSeg(c.t, c.e, true); };
  $('#shBoth').onclick = () => {
    const c = CHUNKS[shIdx];
    playSeg(c.t, c.e);
    setTimeout(() => { const a = new Audio(url); a.play().catch(() => {}); }, (c.e - c.t) * 1000 + 700);
  };
  toast('ضبط ذخیره شد — با صدای اصلی مقایسه کن');
}

function paintRecOn() {
  hideMicHelp();
  $('#shadowMic').classList.add('rec');
  $('#shadowHint').textContent = 'در حال ضبط... همان جمله را بلند تکرار کن. برای توقف بزن.';
  $('#shadowWave').classList.add('live');
}

/* The shell's own recorder. Used when the WebView cannot open the microphone
   at all — Android still can, because it is the app, not the page, that holds
   the permission. The clip comes back as a URL the page can play. */
function startNativeRec() {
  const h = micHost();
  if (!h) return false;
  rec = { native: true, timer: 0 };
  window.__rec = true;
  paintRecOn();
  rec.timer = setInterval(() => {
    let v = 0;
    try { v = h.recLevel() / 32767; } catch (e) {}
    bars.forEach((b, k) => {
      const wobble = 0.45 + 0.55 * Math.abs(Math.sin((Date.now() / 260) + k));
      b.style.height = (6 + Math.min(1, v * 2.4 * wobble) * 36) + 'px';
    });
  }, 90);
  try { h.startNativeRec(); } catch (e) { stopRec(); return false; }
  return true;
}

window.onNativeRec = function (state, url) {
  if (state === 'failed') {
    if (speakRecTarget) {
      const box = $('#sp-' + speakRecTarget), btn = $(`#speakList [data-speak="${speakRecTarget}"]`);
      if (box) { box.dataset.rec = '0'; box.innerHTML = ''; }
      if (btn) btn.classList.remove('danger');
      speakRecTarget = null;
      toast('ضبط صدا شروع نشد. دسترسی میکروفون را بررسی کن.');
      return;
    }
    if (rec && rec.native) {
      if (rec.timer) clearInterval(rec.timer);
      rec = null; window.__rec = false;
      $('#shadowMic').classList.remove('rec');
      $('#shadowWave').classList.remove('live');
      bars.forEach(b => b.style.height = '8px');
      $('#shadowHint').textContent = 'برای ضبط صدای خودت بزن';
    }
    micFailed({ name: 'NotReadableError' });
    return;
  }
  if (state === 'stopped' && url) {
    if (speakRecTarget) {
      const id = speakRecTarget;
      speakRecTarget = null;
      const box = $('#sp-' + id), btn = $(`#speakList [data-speak="${id}"]`);
      if (btn) btn.classList.remove('danger');
      if (box) {
        box.dataset.rec = '0';
        box.innerHTML = '';
        D.shadow['speak_' + id] = 1; save(); touchDay(); addXp(15);
        clipCard(box, url + '&v=' + Date.now(), 'پاسخ من');
        toast('ضبط شد. با نسخهٔ اصلی مقایسه کن.');
      }
      return;
    }
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    audioUrl = null;
    recCard(url + '&v=' + Date.now());
    maybeScoreShadow();
  }
};

async function toggleRec() {
  if (rec) { stopRec(); return; }
  const h = micHost();
  if (h) {
    /* ask Android first: the page's own prompt is answered by the shell, and a
       permission that was switched off can only come back through settings */
    let st = 'prompt';
    try { st = h.micState(); } catch (e) {}
    if (st === 'blocked') { micFailed({ name: 'NotAllowedError' }); return; }
    if (st === 'prompt') {
      micRetry = true;
      showMicHelp('برای ضبط صدا اجازهٔ میکروفون را در پنجرهٔ بازشده تأیید کن.');
      try { h.requestMic(); } catch (e) { micRetry = false; }
      return;
    }
  }
  /* playback first has to stop: on several OEM builds the output stream keeps
     the input device busy, and capture then fails as if the mic were in use */
  if (mediaPlaying()) { mediaPause(); await new Promise(r => setTimeout(r, 220)); }

  /* When the offline scorer is installed, record natively: its voice.m4a is the
     file the native decoder scores, and it also keeps the playback card. */
  if (shModelState() === 'ready' && startNativeRec()) return;

  let stream = null;
  if (navigator.mediaDevices && window.MediaRecorder) {
    try { stream = await openMicStream(); } catch (e) { stream = null; }
  }
  if (!stream) {
    if (startNativeRec()) return;
    micFailed({ name: navigator.mediaDevices ? 'NotReadableError' : 'NotFoundError' });
    return;
  }
  try {
    /* the recorder comes first: the level meter is decoration and must never
       be the reason a recording fails */
    const mime = (MediaRecorder.isTypeSupported('audio/webm;codecs=opus') && 'audio/webm;codecs=opus')
      || (MediaRecorder.isTypeSupported('audio/webm') && 'audio/webm') || '';
    mediaRec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const parts = [];
    mediaRec.ondataavailable = e => e.data.size && parts.push(e.data);
    mediaRec.onstop = () => {
      const blob = new Blob(parts, { type: mime || 'audio/mp4' });
      if (audioUrl) URL.revokeObjectURL(audioUrl);
      audioUrl = URL.createObjectURL(blob);
      recCard(audioUrl);
    };
    rec = { stream, ctx: null, raf: 0 };
    window.__rec = true;
    paintRecOn();
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      const ctx = new AC();
      const src = ctx.createMediaStreamSource(stream);
      const an = ctx.createAnalyser(); an.fftSize = 64;
      src.connect(an);
      const buf = new Uint8Array(an.frequencyBinCount);
      rec.ctx = ctx;
      const draw = () => {
        an.getByteFrequencyData(buf);
        bars.forEach((b, k) => {
          const v = buf[k % buf.length] / 255;
          b.style.height = (6 + v * 36) + 'px';
        });
        rec.raf = requestAnimationFrame(draw);
      };
      draw();
    } catch (e) { /* no meter, the recording still runs */ }
    mediaRec.start();
  } catch (e) {
    try { stream.getTracks().forEach(t => t.stop()); } catch (err) {}
    if (startNativeRec()) return;
    micFailed(e);
  }
}
function stopRec() {
  if (!rec) return;
  const native = !!rec.native;
  cancelAnimationFrame(rec.raf);
  if (rec.timer) clearInterval(rec.timer);
  if (native) {
    const h = micHost();
    try { h && h.stopNativeRec(); } catch (e) {}
  } else {
    try { mediaRec && mediaRec.state !== 'inactive' && mediaRec.stop(); } catch (e) {}
    try { rec.stream.getTracks().forEach(t => t.stop()); } catch (e) {}
    try { rec.ctx && rec.ctx.close(); } catch (e) {}
  }
  rec = null; window.__rec = false;
  /* only the state class changes: the mic glyph stays in the button */
  $('#shadowMic').classList.remove('rec');
  $('#shadowWave').classList.remove('live');
  bars.forEach(b => b.style.height = '8px');
  $('#shadowHint').textContent = 'برای ضبط صدای خودت بزن';
}

/* ---------------- SHADOWING: OFFLINE AUTO-SCORING ----------------
   Uses AndroidHost.shadow* when present. The model is downloaded once from the
   official sherpa-onnx GitHub release (resumable, SHA-256 verified natively);
   scoring then runs 100% on-device with no network. Manual self-rating stays. */
function shadowBridge() {
  const h = window.AndroidHost;
  return (h && typeof h.shadowModelStatus === 'function') ? h : null;
}
function shModelState() {
  if (shAiCache && shAiCache.state === 'ready') return 'ready';
  try {
    const h = shadowBridge();
    if (h) {
      const s = JSON.parse(h.shadowModelStatus() || '{}');
      if (s && s.state) { shAiCache = s; if (s.state === 'ready') return 'ready'; }
    }
  } catch (e) {}
  return (shAiCache && shAiCache.state) || 'missing';
}
function startShadowAiSync() {
  const h = shadowBridge();
  if (h) {
    try {
      const s = JSON.parse(h.shadowModelStatus() || '{}');
      if (s && s.state) shAiCache = s;
    } catch (e) {}
  }
  paintShadowAi(true);
  clearInterval(shAiTimer);
  shAiTimer = setInterval(() => {
    if (practiceOpen !== 'shadow' || view !== 'practice') { stopShadowAiSync(); return; }
    const h = shadowBridge();
    if (!h) { stopShadowAiSync(); return; }
    try {
      const prev = shAiCache.state;
      const s = JSON.parse(h.shadowModelStatus() || '{}');
      if (s && s.state) shAiCache = s;
      if (prev !== shAiCache.state || shAiCache.state === 'downloading') paintShadowAi();
    } catch (e) {}
  }, 700);
}
function stopShadowAiSync() {
  if (shAiTimer) { clearInterval(shAiTimer); shAiTimer = 0; }
}

window.onShadowEvent = function (ev) {
  if (!ev || typeof ev !== 'object') return;
  if (ev.type === 'status') {
    const prev = shAiCache && shAiCache.state;
    shAiCache = ev;
    if (ev.state === 'ready' && (prev === 'downloading' || prev === 'extracting')) {
      toast('ارزیابی خودکار آماده است');
      tapHaptic(14);
    }
    if (practiceOpen === 'shadow') paintShadowAi();
  } else if (ev.type === 'score') {
    if (!shScoringFor || ev.reqId !== shScoringFor.reqId) return;
    const cur = CHUNKS && CHUNKS[shIdx];
    const lessonNow = META ? META.id : '';
    if (!cur || cur.id !== shScoringFor.chunkId || lessonNow !== shScoringFor.lesson) return;
    if (!ev.ok && ev.code === 'model_missing') {
      shScoringFor = null;
      shAiCache = { state: 'missing' };
      shLastScore = null;
      paintShadowAi(true);
      renderSelfRate();
      return;
    }
    shLastScore = ev.ok
      ? { lesson: lessonNow, chunkId: cur.id, res: ev }
      : { lesson: lessonNow, chunkId: cur.id, error: ev.message || 'ارزیابی انجام نشد.' };
    shScoringFor = null;
    paintShadowAi(true);
    renderSelfRate();
  }
};

function refWpmForChunk(c) {
  let n = 0;
  const span = Math.max(0.6, (c.e - c.t));
  (LINES || []).forEach(l => {
    if (!l.wt || !l.words) return;
    for (let k = 0; k < l.wt.length; k++) {
      if (l.wt[k] >= c.t - 0.04 && l.wt[k] < c.e - 0.08) n++;
    }
  });
  const fallbackN = (norm(c.en).match(/[a-z0-9]+/g) || []).length || 1;
  const count = n >= Math.max(2, Math.floor(fallbackN * 0.4)) ? n : fallbackN;
  const wpm = count * 60 / span;
  return Math.min(230, Math.max(80, Math.round(wpm)));
}

function maybeScoreShadow() {
  const h = shadowBridge();
  if (!h) return;
  if (shModelState() !== 'ready') { shAiRenderKey = ''; paintShadowAi(true); return; }
  const c = CHUNKS[shIdx];
  if (!c) return;
  const lesson = META ? META.id : '';
  const reqId = 'sh' + (++shReqSeq) + '-' + shEpoch;
  shScoringFor = { reqId, lesson, chunkId: c.id, epoch: shEpoch };
  paintShadowAi(true);
  try {
    h.scoreShadowClip(reqId, c.en, refWpmForChunk(c), Math.max(0.6, c.e - c.t));
  } catch (e) {
    shScoringFor = null;
    shLastScore = { chunkId: c.id, error: 'ارتباط با موتور ارزیابی برقرار نشد.' };
    paintShadowAi(true);
  }
}

function paintShadowAi(force) {
  const box = $('#shadowAi');
  if (!box) return;
  const c = CHUNKS[shIdx];
  const h = shadowBridge();
  let key = 'none';
  let html = '';

  if (!h) {
    html = '';
    key = 'web';
  } else {
    const st = (shAiCache && shAiCache.state) || 'missing';
    if (st === 'downloading' || st === 'extracting') {
      const dl = st === 'downloading';
      const pct = dl ? Math.max(0, Math.min(100, shAiCache.pct || 0)) : 100;
      html = `<div class="sh-card">
        <div class="sh-head"><span class="sh-title">${dl ? 'در حال دانلود بستهٔ ارزیابی صوت…' : 'در حال آماده‌سازی بستهٔ صوت…'}</span>${dl ? `<span class="sh-tag warn">${fa(pct)}٪</span>` : ''}</div>
        <div class="sh-prog"><i style="width:${pct}%"></i></div>
        <div class="sh-actions"><button class="btn text sm" type="button" data-shai="cancel">لغو</button></div>
      </div>`;
      key = st + ':' + (dl ? pct : '');
    } else if (st !== 'ready') {
      const errMsg = st === 'error'
        ? (shAiCache.error || 'دانلود بستهٔ ارزیابی کامل نشد. اتصال اینترنت را بررسی کن.')
        : '';
      html = `<div class="sh-card">
        <div class="sh-head"><span class="sh-title">ارزیابی خودکار تلفظ</span><span class="sh-tag">آفلاین</span></div>
        <div class="sh-meta">حجم نهایی روی گوشی: حدود ۴۵ مگابایت</div>
        ${errMsg ? `<div class="sh-err">${esc(errMsg)}</div>` : ''}
        <div class="sh-actions">
          <button class="btn filled" type="button" data-shai="dl">${st === 'error' ? 'تلاش دوباره' : 'دانلود و فعال‌سازی'}</button>
        </div>
      </div>`;
      key = 'need:' + st + ':' + (shAiCache.error || '');
    } else if (shScoringFor && shScoringFor.lesson === (META ? META.id : '') && shScoringFor.chunkId === (c && c.id)) {
      html = `<div class="sh-card">
        <div class="sh-head"><span class="sh-title">در حال بررسی تلفظ…</span><span class="sh-tag">آفلاین</span></div>
      </div>`;
      key = 'scoring:' + shScoringFor.reqId;
    } else if (shLastScore && c && shLastScore.lesson === (META ? META.id : '') && shLastScore.chunkId === c.id) {
      html = renderShadowScoreCard(shLastScore);
      key = 'res:' + c.id + ':' + (shLastScore.res ? shLastScore.res.seq + '-' + shLastScore.res.score : 'err');
    } else {
      html = `<div class="sh-card">
        <div class="sh-head"><span class="sh-title">ارزیابی خودکار فعال است</span><span class="sh-tag">آفلاین</span></div>
        <div class="sh-desc">جمله را ضبط کن؛ نمره و وضعیت کلمات بلافاصله این‌جا نمایش داده می‌شود.</div>
        <div class="sh-actions"><button class="btn text sm" type="button" data-shai="del">حذف بستهٔ صوتی (۴۵ مگابایت)</button></div>
      </div>`;
      key = 'ready';
    }
  }

  if (force || key !== shAiRenderKey) {
    box.innerHTML = html;
    shAiRenderKey = key;
  }
}

function renderShadowScoreCard(st) {
  if (st.error) {
    return `<div class="sh-card">
      <div class="sh-head"><span class="sh-title">ارزیابی انجام نشد</span></div>
      <div class="sh-err">${esc(st.error)}</div>
      <div class="sh-note">دوباره ضبط کن یا از دکمه‌های پایین امتیاز را ثبت کن.</div>
    </div>`;
  }
  const r = st.res;
  const grade = r.score >= 82 ? 3 : r.score >= 55 ? 2 : 1;
  let title, sub;
  if (r.noSpeech || r.totalWords === 0) {
    title = 'صدایی از جمله تشخیص داده نشد';
    sub = 'مطمئن شو در محیط نسبتاً آرام صحبت می‌کنی، میکروفون آزاد است و جمله را با صدای بلند تکرار کرده‌ای.';
  } else if (r.score >= 85 && r.coverage >= 90) {
    title = 'عالی — نزدیک به گوینده';
    sub = 'کلمه‌ها کامل شنیده شدند و ریتم گفتارت هم خوب بود. حالا با سرعت کمی بیشتر هم امتحان کن.';
  } else if (r.score >= 70) {
    title = 'خوب — چند کلمه را دوباره مرور کن';
    sub = 'بیشتر جمله را خوب گفتی؛ کلماتی که کامل تشخیص داده نشدند را با صدای اصلی مرور کن.';
  } else if (r.score >= 50) {
    title = 'قابل قبول — یک بار دیگر بگو';
    sub = 'بخشی از کلمات تشخیص داده نشدند یا گفتار کندتر از مدل بود. اول «آهسته» را بشنو، بعد دوباره ضبط کن.';
  } else {
    title = 'نیاز به یک تمرین دوباره';
    sub = 'کلمه‌های کمی از صدای تو تشخیص داده شدند. جملهٔ اصلی را دوباره بشنو و کمی جداگانه‌تر و بلندتر بگو.';
  }
  const wordsHtml = (r.words || []).map(w =>
    `<span class="sh-w ${w.s === 'ok' ? 'ok' : w.s === 'part' ? 'part' : 'miss'}">${esc(w.w)}</span>`).join('');
  const extraNote = r.extraCount > 1 ? ` · ${fa(r.extraCount)} کلمهٔ اضافه هم در صدایت شنیده شد` : '';
  return `<div class="sh-card">
    <div class="sh-score-grid">
      <div class="sh-score-ring g${grade}"><b>${fa(r.score)}</b><span>امتیاز</span></div>
      <div>
        <div class="sh-score-title">${title}</div>
        <div class="sh-score-sub">${sub}</div>
      </div>
    </div>
    <div class="sh-metrics">
      <div class="sh-metric"><b>${fa(r.coverage)}٪</b><span>کامل بودن کلمات</span></div>
      <div class="sh-metric"><b>${fa(r.fluency)}٪</b><span>روانی گفتار</span></div>
      <div class="sh-metric"><b>${fa(r.userWpm)}</b><span>کلمه/دقیقه · مرجع: ${fa(r.refWpm)}</span></div>
    </div>
    <div class="sh-words-label">کلمات جملهٔ اصلی (شنیده‌شده از صدای تو):${extraNote}</div>
    <div class="sh-words">${wordsHtml}</div>
    <div class="sh-legend">
      <span class="sh-lg"><i class="d1"></i>شنیده شد</span>
      <span class="sh-lg"><i class="d2"></i>بخشی شنیده شد</span>
      <span class="sh-lg"><i class="d3"></i>جا افتاد یا مبهم بود</span>
    </div>
    ${r.transcript ? `<div class="sh-tr-label">متنی که موتور از صدای تو شنید:</div><div class="sh-tr">${esc(r.transcript)}</div>` : ''}
    <div class="sh-note">نمره بر پایهٔ تشخیص خودکار صداست و به سکوت محیط بستگی دارد؛ ثبت نهایی با توست.</div>
  </div>`;
}

/* ---------------- QUIZ ---------------- */
let qMode = 'mcq', qOrder = [], qIdx = 0, qRight = 0, qWrong = 0, qLocked = false;
let scWords = [], scPicked = [], scTarget = null;
function startQuiz() {
  qOrder = qMode === 'mcq' ? shuffle(QUIZ.map((_, i) => i)) : shuffle(SCRAMBLE.map((_, i) => i));
  qIdx = 0; qRight = 0; qWrong = 0;
  renderQuiz();
}
function renderQuiz() {
  if (qIdx >= qOrder.length) {
    const pct = Math.round(qRight / qOrder.length * 100);
    $('#quizStage').innerHTML = `<div class="empty">${EMPTY_GLYPH.award}
      نتیجه: <b>${fa(qRight)}</b> درست از <b>${fa(qOrder.length)}</b> — دقت <b>${fa(pct)}٪</b>
      <div class="mt"><button class="btn primary" id="qAgain">دور جدید</button></div></div>`;
    $('#qAgain').onclick = startQuiz;
    return;
  }
  qLocked = false;
  if (qMode === 'mcq') renderMcq(); else renderScramble();
}
function renderMcq() {
  const q = QUIZ[qOrder[qIdx]];
  const opts = shuffle(q.opts.map((t, i) => ({ t, ok: i === q.a })));
  $('#quizStage').innerHTML = `
    <div class="muted" style="margin-bottom:10px">سؤال ${fa(qIdx + 1)} از ${fa(qOrder.length)}</div>
    ${q.term ? `<div class="q-term">${esc(q.term)}</div>` : ''}
    <div dir="auto" style="font-size:15px;font-weight:700;line-height:1.9;margin-bottom:14px">${esc(q.q)}</div>
    <div id="qOpts">${opts.map((o, i) => `
      <button class="opt ${/[A-Za-z]{3}/.test(o.t) ? 'ltr-opt' : ''}" data-ok="${o.ok ? 1 : 0}">
        <span class="k">${i + 1}</span><span>${esc(o.t)}</span></button>`).join('')}</div>
    <div id="qWhy"></div>
    <div class="row between mt">
      <span class="muted">${fa(qIdx + 1)} / ${fa(qOrder.length)} · درست: ${fa(qRight)} · غلط: ${fa(qWrong)}</span>
      <button class="btn primary hidden" id="qNext">سؤال بعد</button>
    </div>`;
  $$('#qOpts .opt').forEach(b => b.onclick = () => {
    if (qLocked) return; qLocked = true;
    const ok = b.dataset.ok === '1';
    tapHaptic(ok ? 8 : 16);
    $$('#qOpts .opt').forEach(x => {
      x.disabled = true;
      if (x.dataset.ok === '1') x.classList.add('right');
    });
    if (!ok) b.classList.add('wrong');
    ok ? qRight++ : qWrong++;
    D.quiz[ok ? 'right' : 'wrong']++; save(); touchDay();
    if (ok) addXp(8); else addXp(2);
    $('#qWhy').innerHTML = `<div class="why"><b>چرا:</b> ${esc(q.why)}</div>`;
    const nx = $('#qNext'); nx.classList.remove('hidden');
    nx.onclick = () => { qIdx++; renderQuiz(); };
  });
}
function renderScramble() {
  const s = SCRAMBLE[qOrder[qIdx]];
  scTarget = s; scPicked = [];
  scWords = shuffle(s.words.map((w, i) => ({ w, i })));
  drawScramble(s);
}
function drawScramble(s) {
  $('#quizStage').innerHTML = `
    <div class="muted" style="margin-bottom:10px">سؤال ${fa(qIdx + 1)} از ${fa(qOrder.length)} · کلمات را در جای درست بچین</div>
    <div class="slots ${scPicked.length ? 'filled' : ''}" id="slots">
      ${scPicked.map((p, i) => `<button class="word" data-rm="${i}">${esc(p.w)}</button>`).join('') ||
        '<span class="muted" style="padding:8px">کلمه‌ها را از پایین انتخاب کن…</span>'}
    </div>
    <div class="pool" id="pool">
      ${scWords.map((p, i) => `<button class="word ${p.used ? 'used' : ''}" data-add="${i}">${esc(p.w)}</button>`).join('')}
    </div>
    <div class="muted mt-s">معنی: ${esc(s.fa)}</div>
    <div class="row between mt">
      <div class="row">
        <button class="btn primary" id="scCheck" ${scPicked.length ? '' : 'disabled'}>بررسی</button>
        <button class="btn ghost" id="scReset">پاک کردن</button>
      </div>
      <span class="muted">درست: ${fa(qRight)} · غلط: ${fa(qWrong)}</span>
    </div>
    <div id="scWhy"></div>`;
  $$('#pool .word').forEach(b => b.onclick = () => {
    const p = scWords[+b.dataset.add]; if (p.used) return;
    tapHaptic(5);
    p.used = true; scPicked.push(p); drawScramble(s);
  });
  $$('#slots .word').forEach(b => b.onclick = () => {
    tapHaptic(5);
    const p = scPicked.splice(+b.dataset.rm, 1)[0];
    if (p) p.used = false;
    drawScramble(s);
  });
  $('#scReset').onclick = () => { scWords.forEach(p => p.used = false); scPicked = []; drawScramble(s); };
  $('#scCheck').onclick = () => {
    const built = scPicked.map(p => p.w).join(' ').replace(/\s+/g, ' ').trim();
    const ok = norm(built) === norm(scTarget.answer);
    tapHaptic(ok ? 8 : 16);
    ok ? qRight++ : qWrong++;
    D.quiz[ok ? 'right' : 'wrong']++; save(); touchDay();
    addXp(ok ? 10 : 2);
    $('#scWhy').innerHTML = `<div class="why">
      <b>${ok ? 'درست!' : 'پاسخ درست:'}</b> <span class="ltr" style="display:inline-block;font-family:var(--font-en)">${esc(scTarget.answer)}</span>
      <div style="margin-top:6px">${esc(scTarget.fa)}</div></div>
      <div class="row mt"><button class="btn primary" id="scNext">سؤال بعد</button></div>`;
    $('#scCheck').disabled = true;
    $('#scNext').onclick = () => { qIdx++; renderQuiz(); };
  };
}
function initQuiz() {
  $$('#quizModes .chip').forEach(b => b.onclick = () => {
    qMode = b.dataset.mode;
    $$('#quizModes .chip').forEach(x => x.classList.toggle('on', x === b));
    startQuiz();
  });
}

/* ---------------- SPEAK ---------------- */
let speakRecTarget = null;
function renderSpeak() {
  $('#speakList').innerHTML = SPEAK_TASKS.map(t => `
    <div class="chunk">
      <div class="head"><span class="tag">تسک</span><b style="font-size:13.5px">${esc(t.title)}</b></div>
      <div class="fa" style="margin-top:0">${esc(t.fa)}</div>
      <div class="note" style="background:var(--surface-2);border-color:var(--line);color:var(--text-2)">
        <span class="ltr" style="display:block;font-family:var(--font-en);white-space:pre-line">${esc(t.starter)}</span>
      </div>
      <div class="row mt-s">
        ${t.mustUse.map(id => {
          const c = CHUNKS.find(x => x.id === id);
          return c ? `<button class="btn sm ghost" data-cid="${id}">▶ ${esc(c.en.slice(0, 34))}…</button>` : '';
        }).join('')}
        <button class="btn sm" data-speak="${t.id}">ضبط پاسخ من</button>
      </div>
      <div id="sp-${t.id}"></div>
    </div>`).join('');
  $$('#speakList [data-cid]').forEach(b => b.onclick = () => {
    const c = CHUNKS.find(x => x.id === b.dataset.cid); if (c) playSeg(c.t, c.e, true);
  });
  $$('#speakList [data-speak]').forEach(b => b.onclick = () => recordSpeak(b.dataset.speak));
}
function initSpeak() {}
async function recordSpeak(id) {
  const box = $('#sp-' + id);
  if (!box) return;
  const btn = $(`#speakList [data-speak="${id}"]`);

  if (speakRecTarget === id) {
    if (rec && rec.native) {
      const h = micHost();
      if (h) { try { h.stopNativeRec(); } catch (e) {} }
      return;
    }
    if (window.__sr) {
      try { window.__sr.stop(); } catch (e) {}
      return;
    }
  }

  if (speakRecTarget) {
    toast('ابتدا ضبط قبلی را متوقف کن');
    return;
  }

  const h = micHost();
  if (h && typeof h.startNativeRec === 'function') {
    let st = 'prompt';
    try { st = h.micState(); } catch (e) {}
    if (st === 'blocked') { micFailed({ name: 'NotAllowedError' }); return; }
    if (st === 'prompt') {
      showMicHelp('برای ضبط صدا اجازهٔ میکروفون را در پنجرهٔ بازشده تأیید کن.');
      try { h.requestMic(); } catch (e) {}
      return;
    }
    speakRecTarget = id;
    box.dataset.rec = '1';
    if (btn) btn.classList.add('danger');
    box.innerHTML = '<div class="muted mt-s" style="color:var(--danger)">● در حال ضبط... برای توقف دوباره روی دکمه بزن</div>';
    startNativeRec();
    return;
  }

  if (!navigator.mediaDevices || !window.MediaRecorder) { toast('ضبط صدا ممکن نیست'); return; }
  try {
    const stream = await openMicStream();
    const mr = new MediaRecorder(stream); const parts = [];
    window.__sr = mr;
    speakRecTarget = id;
    box.dataset.rec = '1';
    if (btn) btn.classList.add('danger');
    box.innerHTML = '<div class="muted mt-s" style="color:var(--danger)">● در حال ضبط... برای توقف دوباره روی دکمه بزن</div>';
    mr.ondataavailable = e => e.data.size && parts.push(e.data);
    mr.onstop = () => {
      stream.getTracks().forEach(t => t.stop());
      const url = URL.createObjectURL(new Blob(parts, { type: 'audio/webm' }));
      box.dataset.rec = '0';
      if (btn) btn.classList.remove('danger');
      speakRecTarget = null;
      D.shadow['speak_' + id] = 1; save(); touchDay(); addXp(15);
      box.innerHTML = '';
      clipCard(box, url, 'پاسخ من');
      toast('ضبط شد. با نسخهٔ اصلی مقایسه کن.');
    };
    mr.start();
  } catch (e) {
    speakRecTarget = null;
    if (btn) btn.classList.remove('danger');
    micFailed(e);
  }
}

/* =========================================================
   PROGRESS
   ========================================================= */
/* Everything the learner has done, summed over every lesson they touched.
   The report used to read only the active lesson, so changing lessons made a
   finished lesson's mastery look like it had been erased. */
function globalStats() {
  let started = 0, mastered = 0, due = 0;
  Object.keys(S.ep || {}).forEach(id => {
    const b = S.ep[id];
    if (!b) return;
    const cards = b.srs || {};
    const any = Object.keys(cards).length
      || (b.quiz && (b.quiz.right + b.quiz.wrong))
      || Object.keys(b.dict || {}).length
      || Object.keys(b.shadow || {}).length;
    if (any) started++;
    Object.keys(cards).forEach(w => {
      const c = cards[w];
      if (isMastered(c)) mastered++;
      if (isDue(c)) due++;
    });
  });
  return { started, mastered, due };
}

/* ---------- about ---------- */
/* The store build reports its own version through the bridge; the web copy has
   no build number, so it says that instead of inventing one. */
const APP_VERSION = (() => {
  try {
    if (typeof AndroidHost !== 'undefined' && AndroidHost
        && typeof AndroidHost.appVersion === 'function') {
      const v = AndroidHost.appVersion();
      if (v) return String(v);
    }
  } catch (e) { /* not inside the shell */ }
  return '';
})();

function renderAbout() {
  const set = (id, text) => { const el = $('#' + id); if (el) el.textContent = text; };
  set('abLessons', fa(EPISODES.length));
  set('abLevels', fa(typeof LEVELS !== 'undefined' ? LEVELS.length : 0));
  const secs = EPISODES.reduce((s, e) => s + ((e.meta && e.meta.duration) || 0), 0);
  set('abMinutes', fa(Math.round(secs / 60)));
  set('abWords', fa(typeof WORD_AUDIO !== 'undefined' && WORD_AUDIO ? WORD_AUDIO.size : 0));
  set('abVersion', APP_VERSION ? 'نسخهٔ ' + APP_VERSION : 'نسخهٔ وب');
  set('abStore', APP_VERSION ? 'نصب‌شده از ' + STORE : 'نسخهٔ وب — بدون فروشگاه');
  const b = $('#abBackup');
  if (b) b.onclick = () => openDataSheet();
}

function renderProgress() {
  const tot = D.quiz.right + D.quiz.wrong;
  const all = globalStats();
  $('#kXp').textContent = fa(S.xp || 0);
  $('#kStreak').textContent = fa(S.streak || 0);
  $('#kLessons').textContent = fa(all.started);
  $('#kWordsAll').textContent = fa(all.mastered);
  $('#kDueAll').textContent = fa(all.due);
  const lic = $('#pgLicense');
  if (lic) lic.textContent = UNLOCKED
    ? 'نسخهٔ کامل روی این دستگاه فعال است. همهٔ درس‌ها باز هستند.'
    : 'نسخهٔ آزمایشی: یک درس از هر سطح باز است. با خرید نسخهٔ کامل، هر ' + fa(EPISODES.length) + ' درس باز می‌شود.';
  /* the licence/upgrade card belongs to the trial only: a buyer has nothing
     to restore or upgrade, so the card leaves the report entirely */
  const licCard = $('#licenseCard');
  if (licCard) licCard.hidden = hasFullAccess();
  $('#kDue').textContent = fa(dueCount());
  $('#kLearned').textContent = fa(VOCAB.filter(v => D.srs[v.id] && D.srs[v.id].reps > 0).length);
  $('#kMastered').textContent = fa(masteredCount());
  $('#kAcc').textContent = tot ? fa(Math.round(D.quiz.right / tot * 100)) + '٪' : '—';
  const ptot = (D.prod ? D.prod.right + D.prod.wrong : 0);
  $('#kProd').textContent = ptot ? fa(Math.round(D.prod.right / ptot * 100)) + '٪' : '—';

  const tags = Array.from(new Set(VOCAB.map(v => v.tag)));
  $('#barsVocab').innerHTML = tags.map(t => {
    const items = VOCAB.filter(v => v.tag === t);
    const m = items.filter(v => isMastered(D.srs[v.id])).length;
    const p = Math.round(m / items.length * 100);
    return `<div class="bar-row"><span>${esc(t)}</span>
      <div class="bar-track"><i style="width:${p}%"></i></div>
      <span class="n">${fa(m)}/${fa(items.length)}</span></div>`;
  }).join('');

  $('#barsChunk').innerHTML = [
    { l: 'سایه‌گویی انجام‌شده', v: CHUNKS.filter(c => D.shadow[c.id]).length, t: CHUNKS.length },
    { l: 'سایه‌گویی «مثل خودش»', v: CHUNKS.filter(c => D.shadow[c.id] === 3).length, t: CHUNKS.length },
    { l: 'کلیپ شنیده‌شده', v: CHUNKS.filter(c => D.chunkPlay[c.id]).length, t: CHUNKS.length },
    { l: 'جملهٔ دیکته‌شده (≥۷۵٪)', v: LINES.filter(l => (D.dict[l.i] || 0) >= DICTATION_MIN).length, t: LINES.length }
  ].map(x => {
    const p = Math.round(x.v / x.t * 100);
    return `<div class="bar-row"><span>${esc(x.l)}</span>
      <div class="bar-track"><i style="width:${p}%"></i></div>
      <span class="n">${fa(x.v)}/${fa(x.t)}</span></div>`;
  }).join('');

  const cells = [];
  const max = Math.max(1, ...Object.values(S.days));
  for (let d = 29; d >= 0; d--) {
    const k = addDays(-d), c = S.days[k] || 0;
    const lv = c === 0 ? '' : c <= max * .25 ? 'l1' : c <= max * .5 ? 'l2' : c <= max * .75 ? 'l3' : 'l4';
    cells.push(`<i class="${lv}" title="${k} · ${c}"></i>`);
  }
  $('#heat').innerHTML = cells.join('');
}
/* =========================================================
   PROGRESS BACKUP
   ---------------------------------------------------------
   Two paths, because the two builds are not the same place.
   In a browser an <a download> and an <input type=file> are
   exactly right. Inside the app shell neither works: a WebView
   has no DownloadListener, and a file input only opens a picker
   when the shell implements onShowFileChooser — so the button
   looked alive and did nothing. The shell is asked instead, and
   it hands the job to the system document picker: no storage
   permission, and the file lands wherever the user points.
   ========================================================= */
const BACKUP = (() => {
  try {
    if (typeof AndroidHost !== 'undefined' && AndroidHost
        && typeof AndroidHost.exportProgress === 'function') return AndroidHost;
  } catch (e) { /* a browser, or a shell from before this bridge */ }
  return null;
})();

function backupName() { return 'mahdis-cast-progress-' + todayKey() + '.json'; }

function exportProgress() {
  const json = JSON.stringify(S, null, 2);
  if (BACKUP) { BACKUP.exportProgress(json, backupName()); return; }
  const blob = new Blob([json], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = backupName();
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast('فایل پیشرفت دانلود شد');
}

/* Both paths end here, so a file is validated in one place. A backup is a
   whole profile: without this check a random .json would be merged over the
   real one and wipe it with defaults. */
function applyBackup(text) {
  let p;
  try { p = JSON.parse(text); } catch (e) { toast('این فایل خوانده نشد'); return; }
  if (!p || typeof p !== 'object' || Array.isArray(p)
      || !(p.ep || p.days || p.settings || typeof p.xp === 'number')) {
    toast('این فایل، پشتیبان پیشرفت نیست');
    return;
  }
  S = Object.assign(DEFAULTS(), p);
  /* settings is nested: a flat merge drops every key added after the backup
     was written, and the app then reads undefined for syncLead and rate */
  S.settings = Object.assign(DEFAULTS().settings, p.settings || {});
  S.level = null;
  S.levelPrefs = (p.levelPrefs && typeof p.levelPrefs === 'object') ? p.levelPrefs : {};
  S.levelLast = (p.levelLast && typeof p.levelLast === 'object') ? p.levelLast : {};
  save();
  closeOpenUtilitySheets({ keepFocus: true });
  const id = canOpen(S.active) ? S.active : libraryOpenLesson();
  if (id) loadEpisode(id, true);
  renderLevelSwitch();
  if (view === 'episodes') renderEpisodes();
  paintNav(view);
  refreshAll();
  toast('پیشرفت بازیابی شد');
}

function importProgress() {
  if (BACKUP) { BACKUP.importProgress(); return; }
  const inp = document.createElement('input');
  inp.type = 'file'; inp.accept = '.json,application/json';
  inp.onchange = () => {
    const f = inp.files && inp.files[0]; if (!f) return;
    const r = new FileReader();
    r.onload = () => applyBackup(String(r.result || ''));
    r.readAsText(f);
  };
  inp.click();
}

/* shell → page. onBackupText carries the bytes of the picked file; the save
   callback only reports whether the write landed, because the picker already
   told the user where it went. */
window.onBackupText = function (text) { if (text) applyBackup(text); };
window.onBackupSaved = function (ok, message) {
  toast(ok ? 'فایل پیشرفت ذخیره شد' : (message || 'ذخیرهٔ فایل ممکن نشد'));
};

function initProgress() {
  const bl = $('#btnLicense');
  if (bl) bl.onclick = () => { if (!hasFullAccess()) openPaywall(); };
  $('#btnExport').onclick = exportProgress;
  $('#btnImport').onclick = importProgress;
  $('#btnReset').onclick = () => {
    /* reset confirmation is its own dialog (z-90): close the borrowed data
       sheet first so two modals and two body locks never stack */
    const dataOpener = modalOpeners.dataSheet || $('#btnReset');
    closeDataSheet({ keepFocus: true, noHistBack: true });
    openReset(dataOpener);
  };
  const rOk = $('#resetConfirm'), rNo = $('#resetCancel'), rSc = $('#resetScrim');
  if (rNo) rNo.onclick = closeReset;
  if (rSc) rSc.onclick = closeReset;
  if (rOk) rOk.onclick = () => {
    closeReset({ keepFocus: true });
    tapHaptic(14);
    S = DEFAULTS();
    S.lastDay = todayKey(); S.streak = 1;
    save();
    welcomeShown = false; welcomeEngaged = false; welcomeRetries = 0; welcomeReadyAt = Date.now();
    if (welcomeTimer) { clearTimeout(welcomeTimer); welcomeTimer = null; }
    closeOpenUtilitySheets({ keepFocus: true });
    browseLevel = hasLevels() ? LEVELS[0].id : null;
    resetLibraryFilter();
    const first = libraryOpenLesson();
    if (first && canOpen(first)) loadEpisode(first, true);
    renderLevelSwitch();
    VIEW_STACK.length = 0;
    lessonOrigin = null;
    go('home', { noStackPush: true, replace: true });
    refreshAll();
    toast('همه‌چیز از صفر شروع شد');
    const menuBtn = $('#navMenuBtn');
    if (menuBtn) menuBtn.focus({ preventScroll: true });
  };
}

/* =========================================================
   NOTES
   ========================================================= */
function renderNotes() {
  $('#noteList').innerHTML = NOTES.map((n, i) => `
    <div class="note-card">
      <div class="head"><div class="num">${fa(i + 1)}</div><b>${esc(n.title)}</b></div>
      <div class="body">${noteHTML(n.body)}</div>
    </div>`).join('');
}
function initNotes() {}

/* =========================================================
   KEYBOARD
   ========================================================= */
function initKeys() {
  document.addEventListener('click', (e) => {
    const el = e.target.closest && e.target.closest('[data-go]');
    if (el) { e.preventDefault(); go(el.dataset.go); }
  });
  document.addEventListener('keydown', e => {
    /* While any drawer or modal sheet is open, Space / arrows / L belong to the
       dialog, not to playback or flashcards underneath it. */
    if (document.body.classList.contains('drawer-open') || document.querySelector('#navDrawer.on')) return;
    const ae = document.activeElement;
    if (ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return;
    if (view === 'vocab') {
      if (e.key === ' ') {
        e.preventDefault();
        const f = $('#fc');
        if (f) f.click();
        return;
      }
      if (['1', '2', '3', '4'].includes(e.key)) { grade([0, 3, 4, 5][+e.key - 1]); return; }
    }
    if (view === 'listen') {
      if (e.key === ' ') { e.preventDefault(); togglePlay(); }
      if (e.key === 'ArrowLeft') $('#btnNext').click();
      if (e.key === 'ArrowRight') $('#btnPrev').click();
      if (e.key === 'l' || e.key === 'L') $('#btnLoop').click();
    }
  });
}

/* =========================================================
   BOOT
   ========================================================= */
function refreshAll() {
  paintXp(); renderHome();
  if (view === 'vocab') { resetVocabSessions(); buildQueue(); renderVocab(); }
  if (view === 'progress') renderProgress();
  if (view === 'chunks') renderChunks();
}
function initPaywall() {
  const buy = $('#payBuy'), restore = $('#payRestore'), close = $('#payClose'), scrim = $('#payScrim');
  if (buy) buy.onclick = startPurchase;
  if (restore) restore.onclick = restorePurchase;
  if (close) close.onclick = closePaywall;
  if (scrim) scrim.onclick = closePaywall;
  paintPaywall();
  pullBillingState();
}
function initReview() {
  const close = $('#revClose'), scrim = $('#revScrim');
  if (close) close.onclick = closeReview;
  if (scrim) scrim.onclick = closeReview;
}

/* The service may already be connected by the time this runs — the native side
   emits its events into a page that does not exist yet. Ask once for the truth. */
function pullBillingState() {
  if (!BILLING || typeof BILLING.billingState !== 'function') return;
  try {
    const raw = BILLING.billingState();
    if (!raw || raw === '{}') return;
    const s = JSON.parse(raw);
    if (typeof s.price === 'string' && s.price) PRICE = s.price;
    if (s.unlocked === true) UNLOCKED = true;
    paintPaywall();
  } catch (e) { /* older shell without billingState */ }
}

function boot() {
  if (!S.lastDay) { S.lastDay = todayKey(); S.streak = 1; save(); }
  /* The gate can open while this page is still fetching its data files: the
     store answers the silent restore a moment after the WebView has asked for
     data-ep2…40.js, so those arrive as the locked stubs (empty lines) even
     though the purchase is already on record and UNLOCKED is true. A reload
     fetches the real files; the session flag keeps that from ever looping. */
  if (TRIAL && UNLOCKED && EPISODES.some(e => e.lines.length === 0)) {
    let tried = false;
    try { tried = sessionStorage.getItem('mh:stubReload') === '1'; } catch (e) {}
    if (!tried) {
      try { sessionStorage.setItem('mh:stubReload', '1'); } catch (e) {}
      location.reload();
      return;
    }
  } else {
    try { sessionStorage.removeItem('mh:stubReload'); } catch (e) {}
  }
  buildNav();
  /* a profile saved before the trial build may point at a locked episode.
     Fallback to an open free lesson (starting from A1's free lesson). */
  const startId = S.active && canOpen(S.active) ? S.active : libraryOpenLesson();
  loadEpisode(startId, true);   /* sets the lesson globals */
  /* ?view=listen opens a destination directly — used by the visual audit and
     handy for sharing a screen; without the parameter the app always starts
     on Home (no mandatory selected-level onboarding gate). */
  const asked = new URLSearchParams(location.search).get('view');
  /* coming back from reloadForUnlock(): reopen the view the buyer was on and
     confirm the unlock now that the real lessons have loaded */
  let unlockedView = '', unlockedToast = false;
  try {
    unlockedView = sessionStorage.getItem('mh:unlockedView') || '';
    unlockedToast = sessionStorage.getItem('mh:unlockedToast') === '1';
    sessionStorage.removeItem('mh:unlockedView');
    sessionStorage.removeItem('mh:unlockedToast');
  } catch (e) { /* no storage: land on home as usual */ }
  const initialView = VIEW_TITLE[asked] ? asked : (VIEW_TITLE[unlockedView] ? unlockedView : 'home');
  VIEW_STACK.length = 0;
  go(initialView, { noStackPush: true, replace: true });
  initListen();
  initPaywall();
  initReview();
  initKwControls();
  initWordMenu(); initWordClicks(); initSaySrc();
  initPractice(); initProgress(); initUtilitySheets(); initNotes(); initKeys(); initBack(); initModalKeys();
  initNotice();
  paintXp(); renderHome();
  initMedia(); initMini(); setPlayLabel(); warmVoices();

  initNav();
  /* Off-app links (Instagram) open in a new tab on the web. Inside the Android
     WebView a target="_blank" click is dropped — the shell has no window
     handler — so the plain href stays and MainActivity hands the URL to the
     phone's browser. Tapping the drawer link also closes the drawer, so the
     app is back to normal when the learner returns from Instagram. */
  if (!IN_APP) $$('a[data-ext]').forEach(a => { a.target = '_blank'; a.rel = 'noopener'; });
  $$('#navDrawer a[data-ext]').forEach(a => a.addEventListener('click', closeDrawer));
  paintNav(view);
  if (unlockedToast) toast('خرید انجام شد — همهٔ درس‌ها آزادند');
  const srch = $('#epSearch');
  if (srch) srch.oninput = () => { epQuery = srch.value; renderEpisodes(); };
  scheduleWelcomePaywall();
}
/* =========================================================
   IN-APP ANNOUNCEMENT MODAL (notice.json on GitHub)
   Pulled once per cold start via AndroidHost.fetchNotice() — native Java
   does the HTTP GET with a 3s timeout so the WebView asset interceptor never
   touches it, and offline / bad JSON simply delivers null. Plain web never
   calls the bridge and stays untouched.
   Fields in notice.json:
     id (required), title (required), body, buttonText, dismissText,
     minVersionCode, maxVersionCode (inclusive range for this APK),
     force: true (show on every launch even after closing),
     url ("https://...") or action: "store" (default when buttonText is set).
   ========================================================= */
const NOTICE_SEEN_KEY = 'mh:noticeSeen';
let noticeOpen = false;
let activeNotice = null;
let pendingNotice = null;

function readNoticeSeen() {
  try {
    const raw = localStorage.getItem(NOTICE_SEEN_KEY);
    const m = raw ? JSON.parse(raw) : {};
    return (m && typeof m === 'object' && !Array.isArray(m)) ? m : {};
  } catch (e) { return {}; }
}
function markNoticeSeen(id) {
  try {
    const m = readNoticeSeen();
    m[id] = Date.now();
    const keys = Object.keys(m);
    if (keys.length > 40) {
      keys.sort((a, b) => (m[a] || 0) - (m[b] || 0))
        .slice(0, keys.length - 40)
        .forEach(k => { delete m[k]; });
    }
    localStorage.setItem(NOTICE_SEEN_KEY, JSON.stringify(m));
  } catch (e) { /* private mode / full storage: showing again is harmless */ }
}
function currentNoticeVersionCode() {
  try {
    const h = window.AndroidHost;
    if (h && typeof h.appVersionCode === 'function') return Number(h.appVersionCode()) || 0;
  } catch (e) {}
  const m = /\((\d+)\)/.exec(APP_VERSION || '');
  return m ? Number(m[1]) : 0;
}
window.onAppNotice = function (raw) {
  try {
    const n = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!n || typeof n !== 'object') return;
    const id = String(n.id || '').trim();
    const title = String(n.title || '').trim();
    if (!id || !title) return;
    const vc = currentNoticeVersionCode();
    if (n.minVersionCode != null && n.minVersionCode !== '' && vc < Number(n.minVersionCode)) return;
    if (n.maxVersionCode != null && n.maxVersionCode !== '' && vc > Number(n.maxVersionCode)) return;
    if (!n.force && readNoticeSeen()[id]) return;
    if (view === 'levels' || DESK_IDS.indexOf(view) !== -1 || anyModalOpen()) {
      pendingNotice = { n, id, title };
      return;
    }
    openNotice(n, id, title);
  } catch (e) { /* malformed payload: never disturb the learner */ }
};
function flushPendingNotice() {
  if (!pendingNotice || noticeOpen) return;
  if (view === 'levels' || DESK_IDS.indexOf(view) !== -1 || anyModalOpen()) return;
  const p = pendingNotice;
  pendingNotice = null;
  if (!p.n.force && readNoticeSeen()[p.id]) return;
  openNotice(p.n, p.id, p.title);
}
function openNotice(n, id, title) {
  const d = $('#noticeDialog'), sc = $('#noticeScrim');
  const titleEl = $('#noticeTitle'), textEl = $('#noticeText');
  const btn = $('#noticeBtn'), closeBtn = $('#noticeClose');
  if (!d || !sc || !titleEl || !textEl || !btn || !closeBtn || noticeOpen) return;
  activeNotice = {
    id: id,
    force: !!n.force,
    action: String(n.action || '').trim(),
    url: String(n.url || '').trim(),
    hasButton: !!String(n.buttonText || '').trim()
  };
  titleEl.textContent = title;
  textEl.textContent = String(n.body || '');
  textEl.hidden = !n.body;
  btn.textContent = String(n.buttonText || '').trim();
  btn.hidden = !activeNotice.hasButton;
  closeBtn.textContent = String(n.dismissText || '').trim() || (activeNotice.hasButton ? 'بعداً' : 'بستن');
  saveModalOpener('noticeDialog');
  closeOtherModals('noticeDialog');
  noticeOpen = true;
  sc.hidden = false;
  requestAnimationFrame(() => sc.classList.add('on'));
  d.classList.add('on');
  setModalAria(d, true);
  syncModalLock();
  focusModalEntry(d);
  notifyModalOpened('noticeDialog');
}
function closeNotice(opts) {
  opts = opts || {};
  const d = $('#noticeDialog'), sc = $('#noticeScrim');
  if (!d || !noticeOpen) return false;
  const hadFocus = d.contains(document.activeElement) || document.activeElement === document.body;
  if (!opts.keepUnseen && activeNotice && !activeNotice.force) markNoticeSeen(activeNotice.id);
  noticeOpen = false;
  d.classList.remove('on');
  setModalAria(d, false);
  syncModalLock();
  if (sc) {
    sc.classList.remove('on');
    setTimeout(() => { if (!noticeOpen) sc.hidden = true; }, 320);
  }
  notifyModalClosed('noticeDialog', opts);
  if (hadFocus) restoreModalFocus('noticeDialog', $('#navMenuBtn'), opts);
  return true;
}
function runNoticePrimary() {
  const a = activeNotice;
  if (!a || !a.hasButton) { closeNotice(); return; }
  if (!a.force) markNoticeSeen(a.id);
  closeNotice({ keepUnseen: true });
  const h = window.AndroidHost;
  if (!h) return;
  try {
    if (a.url && a.action !== 'store') {
      if (typeof h.openNoticeUrl === 'function') h.openNoticeUrl(a.url);
    } else if (typeof h.openStorePage === 'function') {
      h.openStorePage();
    }
  } catch (e) { /* never trap the dialog on a failed intent */ }
}
function initNotice() {
  const btn = $('#noticeBtn'), closeBtn = $('#noticeClose'), sc = $('#noticeScrim');
  if (!btn || !closeBtn) return;
  btn.onclick = runNoticePrimary;
  closeBtn.onclick = () => closeNotice();
  if (sc) {
    sc.onclick = () => closeNotice();
    sc.addEventListener('touchmove', e => e.preventDefault(), { passive: false });
  }
  const h = window.AndroidHost;
  if (h && typeof h.fetchNotice === 'function') {
    /* small head-start for first paint; response usually lands as splash fades */
    setTimeout(() => { try { h.fetchNotice(); } catch (e) {} }, 600);
  }
}

document.addEventListener('DOMContentLoaded', boot);
