// Replays a harness run offline: the same audio as the mic and the model's logged messages (the run's `srv` lines, at
// their logged times), through the CURRENT app code, on a virtual clock (instant, no network, no key). The model's
// answers are the recorded ones, so this measures only the app's own decisions: which replies it plays or mutes, what
// it writes, where the tracker goes. Valid for changes that leave the turn timing alone (cuts, reopen, notes sent);
// a change to when the app cuts or what it tells the model makes the recorded answers stale (the summary says how many
// client messages differ from the live run's, as a check).
// The second ear (EAR=on|observe, for a run logged with one: its `ear` lines): each stretch's second reading comes back
// as logged, the same number of ms after the cut; EAR=observe logs its verdicts (`earWould`) without dropping a «أعِد».
// EAR=on hands the n-th logged reading to the replay's n-th cut: once the replay cuts once more or once less than the
// live run did (a turn held closed by newer code, a stop, an extra dip), every later cut gets another stretch's reading
// (X23 2026-12-06: 702 of 4540 matched cuts in the 260 W20 replays, 85 of 540 «أعِد» decisions with an ear).
// EAR=pin (or observe-pin): each replay cut gets the reading of the logged cut it stands for, found by time: the latest
// logged cut nearest to it, at most EAR_PIN_BACK s before or EAR_PIN_AHEAD s after (after the last one used); none →
// no reading (the app's «audio it did not get»). Its words come at their logged time (never before this cut), and the
// stretches they cover are counted in the replay's own cuts. `earPin` lines say which reading each cut got.
// LINK=1: handovers and reconnects of the replay get a new (fake) connection; see `capture` below.
// FORCE=t1,t2,… (audio seconds): at each, what the app would do with a «أعِد» said then (`force` lines): the guards whyMute
// runs for a «أعد», in its order, then the second ear's opinion (waiting up to EAR_WAIT_MS for its words, as the app
// does). Each one not dropped counts as played for the ones after it (same breath, the guards' window). Used to judge
// the guards and the ear on the moments a real session's «أعد» fell (N1 11-10: his 11-09 phone sessions).
// Build: client/node_modules/.bin/esbuild scripts/live-harness/replay_log.ts --bundle --platform=node --format=esm \
//          --outfile=.build/replay_log.mjs
// Run:   SAMPLE=<sample.json> LOG=<run.jsonl> [OUT=<replay.jsonl>] node .build/replay_log.mjs
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

// ── the virtual clock (before the app code runs) ──
let vnow = 1_800_000_000_000;
const T0 = vnow;
type Timer = { at: number; fn: () => void; every?: number };
const timers = new Map<number, Timer>();
let seq = 0;
const realImmediate = globalThis.setImmediate;
Date.now = () => vnow;
(globalThis as any).setTimeout = (fn: () => void, ms = 0) => (timers.set(++seq, { at: vnow + Math.max(0, ms), fn }), seq);
(globalThis as any).clearTimeout = (id: number) => timers.delete(id);
(globalThis as any).setInterval = (fn: () => void, ms = 0) => (timers.set(++seq, { at: vnow + ms, fn, every: Math.max(1, ms) }), seq);
(globalThis as any).clearInterval = (id: number) => timers.delete(id);
const flush = () => new Promise<void>((r) => realImmediate(() => r()));
async function advance(to: number) {
  for (;;) {
    let id = -1, at = Infinity;
    for (const [k, t] of timers) if (t.at <= to && t.at < at) [id, at] = [k, t.at];
    if (id < 0) break;
    const t = timers.get(id)!;
    vnow = Math.max(vnow, t.at);
    if (t.every) t.at += t.every;
    else timers.delete(id);
    t.fn();
    await flush();
  }
  vnow = Math.max(vnow, to);
}

const ROOT = resolve(process.env.ROOT || '.');
const PUB = ROOT + '/client/public';
const sample = JSON.parse(readFileSync(process.env.SAMPLE!, 'utf8'));
const log = readFileSync(process.env.LOG!, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const OUT = process.env.OUT;
if (OUT) writeFileSync(OUT, '');
let audioStart = 0;
const T = () => (audioStart ? (vnow - audioStart) / 1000 : -1);
const lines: string[] = [];
const out = (o: Record<string, unknown>) => {
  const l = JSON.stringify({ t: +T().toFixed(2), ...o });
  if (OUT) appendFileSync(OUT, l + '\n');
  lines.push(l);
};

const { RecitationSession } = await import('../../client/src/live/session');
const { normalizeTranscript } = await import('../../client/src/utils/arabic');
const { riwayaOf } = await import('../../client/src/live/riwayat');
// NOISE='{"on":false}' (any of pauses.ts NOISE's fields): the segmenter's noise rules for this replay
if (process.env.NOISE) Object.assign((await import('../../client/src/live/pauses')).NOISE, JSON.parse(process.env.NOISE));
// SPEED='{"earlyCut":false,"earlyReopen":false}' (session.ts SPEED's fields): the speed knobs for this replay
if (process.env.SPEED) Object.assign((await import('../../client/src/live/session')).SPEED, JSON.parse(process.env.SPEED));

function loadRiwaya(k: string) {
  const dir = `${PUB}/riwayat/${k}/`;
  const j = (f: string) => JSON.parse(readFileSync(dir + f, 'utf8'));
  return { key: k as any, quran: j('quran.json'), surahs: j('surahs.json'), diffs: j('diff.json'), toHafs: j('to_hafs.json') };
}
let mushaf = loadRiwaya(riwayaOf(sample.app_riwaya).key);
const wav = readFileSync(sample.wav);
const pcm = new Int16Array(wav.buffer, wav.byteOffset + 44, (wav.length - 44) >> 1);

// ── browser stubs on the virtual clock ──
const now = () => (vnow - T0) / 1000;
(globalThis as any).document = { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' };
Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
(globalThis as any).requestAnimationFrame = (f: () => void) => setTimeout(f, 50);
(globalThis as any).WebSocket = { OPEN: 1 };
const realFetch = globalThis.fetch;
(globalThis as any).fetch = async (url: any, init?: any) => {
  const u = String(url);
  if (u.startsWith('/')) {
    const f = PUB + u.split('?')[0];
    return existsSync(f) ? new Response(readFileSync(f)) : new Response('not found', { status: 404 });
  }
  return new Response('offline', { status: 503 });
};
void realFetch;
class FakeBuffer {
  constructor(public duration: number, private n = 1) {}
  getChannelData() { return new Float32Array(this.n); }
}
class FakeCtx {
  state = 'running';
  get currentTime() { return now(); }
  destination = {};
  createGain() { return { gain: { value: 0, setTargetAtTime() {} }, connect() { return this; } }; }
  createBuffer(_c: number, n: number, sr: number) { return new FakeBuffer(n / sr, n); }
  createBufferSource() {
    const src: any = {
      buffer: null, onended: null,
      connect(x: any) { return x; },
      stop() { clearTimeout(src.timer); setTimeout(() => src.onended?.(), 0); },
      start(at = 0) { src.timer = setTimeout(() => src.onended?.(), Math.max(0, ((at || now()) + (src.buffer?.duration ?? 0) - now()) * 1000)); },
    };
    return src;
  }
  createMediaElementSource() { return { connect() {} }; }
  decodeAudioData(b: ArrayBuffer) { return Promise.resolve(new FakeBuffer(Math.max(0.5, b.byteLength / 16000))); }
  resume() { return Promise.resolve(); }
  close() {}
}
class FakeAudio {
  crossOrigin = ''; src = ''; currentTime = 0;
  private l: Record<string, (() => void)[]> = {};
  private timer: any;
  addEventListener(t: string, f: () => void) { (this.l[t] ??= []).push(f); }
  private fire(t: string) { for (const f of this.l[t] ?? []) f(); }
  play() {
    const m = this.src.match(/#t=([\d.]+)(?:,([\d.]+))?/);
    const a = m ? +m[1] : 0, b = m && m[2] ? +m[2] : a + 60;
    const t0 = now();
    this.timer = setInterval(() => {
      this.currentTime = a + (now() - t0);
      this.fire('timeupdate');
      if (this.currentTime >= b) { clearInterval(this.timer); this.fire('ended'); }
    }, 250);
    return Promise.resolve();
  }
  pause() { clearInterval(this.timer); this.fire('pause'); }
  removeAttribute() {}
}
(globalThis as any).Audio = FakeAudio;

const counts = { played: 0, aad: 0, muted: 0, mutedAad: 0 };
const isAad = (t: string) => normalizeTranscript(t).startsWith('اعد') || /سبحان الله/.test(t);
const ev: any = {
  onState() {}, onSpeaking() {}, onLevel() {}, onLink() {}, onHeard() {}, onCard() {}, onReciting() {}, onPrayer() {}, onMushafAudio() {},
  onYou: (text: string, done: boolean, m?: string, words?: { t: string; ok: boolean }[]) =>
    done && out({ k: 'you', text, words: words?.map((w) => (w.ok ? w.t : '~' + w.t)).join(' ') }),
  onVerdict: () => {},
  onPosition: (p: string) => out({ k: 'position', p }),
  onTeacher: (text: string) => {
    counts.played++;
    if (isAad(text)) counts.aad++;
    out({ k: 'teacher', text });
  },
  onEvent: (w: string) => {
    if (/^mic max/.test(w)) return;
    if (/^muted/.test(w)) {
      counts.muted++;
      if (isAad(w.replace(/^muted[^:]*:\s*/, ''))) counts.mutedAad++;
    }
    out({ k: 'ev', w });
  },
};
if (sample.mode === 'mushaf') {
  ev.onWords = () => {};
  ev.onMiss = () => {};
  ev.onPlace = (at: { id: number; k: number }) => out({ k: 'place', at: `${at.id}:${at.k}` });
  ev.onShow = () => {};
  ev.onPlayWord = () => {};
}
const st = sample.start ?? { kind: 'cold' };
const deps: any = {
  getToken: async () => ({ token: '', model: '' }),
  getListenToken: () => Promise.reject(new Error('offline')),
  mushaf,
  switchRiwaya: async (k: string) => (mushaf = loadRiwaya(k)),
  fromHafs: async () => null,
  pastSessions: () => '',
  tafsir: async () => ({ error: 'offline' }),
  library: async () => ({ error: 'offline' }),
  nextExamQuestion: async () => { throw new Error('offline'); },
  resume: st.kind === 'resume' ? { riwaya: mushaf.key, s: st.s, a: st.a, w: st.w ?? 0, ago: st.ago ?? 1 } : undefined,
  mode: sample.mode,
};
if (process.env.EAR) {
  const heard = new Map<number, { ms: number; text: string | null; n?: number }>(log.filter((e) => e.k === 'ear').map((e) => [e.i, { ms: e.ms, text: e.text, n: e.n }]));
  let n = 0;
  deps.ear = {
    feed() {}, warm() {}, rest() {}, close() {},
    cut: () => {
      const h = heard.get(++n);
      return new Promise((done) => setTimeout(() => done(h && h.text !== null ? { text: h.text, stretches: h.n ?? 1 } : null), h ? h.ms : 0));
    },
  };
  if (/pin/.test(process.env.EAR)) {
    // the live run's cuts (its `cut` lines; activityEnd in older logs), the i-th with the i-th `ear` line
    let lc: number[] = log.filter((e) => e.k === 'ev' && /^cut /.test(e.w)).map((e) => e.t);
    if (!lc.length) lc = log.filter((e) => e.k === 'activityEnd' && e.t >= 0).map((e) => e.t);
    const at = new Map<number, number>(log.filter((e) => e.k === 'ear').map((e) => [e.i, e.t]));
    const back = +(process.env.EAR_PIN_BACK ?? 4), ahead = +(process.env.EAR_PIN_AHEAD ?? 1);
    const rc: number[] = [];
    let used = 0; // logged cuts (1-based) up to this one are taken
    deps.ear.cut = () => {
      const t = T();
      rc.push(t);
      let i = 0;
      for (let k = used + 1; k <= lc.length && lc[k - 1] <= t + ahead; k++)
        if (lc[k - 1] >= t - back && (!i || Math.abs(lc[k - 1] - t) <= Math.abs(lc[i - 1] - t))) i = k;
      const h = i ? heard.get(i) : undefined;
      let stretches = 0;
      if (h && h.text !== null) {
        // the audio it heard began at the live cut before its first stretch: the replay's stretches since then
        const from = i - (h.n ?? 1) >= 1 ? lc[i - (h.n ?? 1) - 1] : -Infinity;
        stretches = Math.max(1, rc.filter((x) => x > from + 0.3).length);
      }
      out({ k: 'earPin', cut: rc.length, i, live: i ? lc[i - 1] : null, skipped: i ? i - used - 1 : 0, stretches, text: h?.text ?? null });
      if (i) used = i;
      const wait = h ? Math.max(0, ((at.get(i) ?? t + h.ms / 1000) - t) * 1000) : 0;
      return new Promise((done) => setTimeout(() => done(h && h.text !== null ? { text: h.text, stretches } : null), wait));
    };
  }
}
const s: any = new RecitationSession(deps, ev);
if (/observe/.test(process.env.EAR ?? '')) {
  const earMute = s.earMute.bind(s);
  s.earMute = () => {
    const why = earMute();
    if (why) out({ k: 'earWould', why });
    return '';
  };
}
s.outCtx = new FakeCtx();
s.stopped = false;
s.lastActiveAt = Date.now();
s.startedAt = Date.now();
for (const w of ['aad', 'subhan']) s.loadWord(w);
await flush();
// what the app sends: compared with the live run's client lines (activityStart/End, notes, tool responses)
const sent: string[] = [];
const capture = (x: string) => {
  const o = JSON.parse(x).realtimeInput ?? {};
  if (o.activityStart) sent.push('activityStart');
  else if (o.activityEnd) sent.push('activityEnd');
  else if (o.text) sent.push('note');
};
s.ws = { readyState: 1, bufferedAmount: 0, close() {}, send: capture };
// LINK=1: a handover or reconnect of the replayed session gets a new connection (X23 2026-12-06). Without it the stub
// above is no WebSocket constructor: every handover/reconnect fails and the session stays offline to the end, with no
// cut after it (50 of the 260 W20 runs, 2476 s of their audio). Its setup completes when the live run's reconnect or
// handover near then was done (its «… done in Xs» / «reconnected … in Xs»), else after LINK_MS (1000) ms.
if (process.env.LINK) {
  const ups = log.filter((e) => e.k === 'ev' && /^(handover done in|reconnected .*in) [\d.]+s/.test(e.w)).map((e) => e.t as number);
  (globalThis as any).WebSocket = class {
    static OPEN = 1;
    readyState = 1; bufferedAmount = 0; binaryType = '';
    onopen: any = null; onmessage: any = null; onerror: any = null; onclose: any = null;
    constructor() {
      const t = T();
      const up = ups.find((u) => u >= t && u <= t + 3);
      const ms = up !== undefined ? Math.max(100, (up - t) * 1000) : +(process.env.LINK_MS ?? 1000);
      out({ k: 'link', up: +(t + ms / 1000).toFixed(2), live: up !== undefined });
      setTimeout(() => this.onopen?.(), 50);
      setTimeout(() => this.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) }), ms);
    }
    send(x: string) { capture(x); }
    close() {}
  };
}
if (deps.resume) s.resume();
const pageOf = (id: number) => mushaf.quran.find((x: any) => x.id === id)?.p;
if (st.kind === 'page') {
  const id = mushaf.quran.find((x: any) => x.s === st.s && x.a === st.a).id;
  s.openAt(id, st.page ?? pageOf(id), st.how ?? 'turned');
}
// the setup completes: the first turn opens (as connect() does)
s.ready = true;
s.connectedAt = Date.now();
s.closing = true;
s.reopen();

// the live run's timeline: the audio started at t=0 (its lead-in first), the server messages at their logged times
// (before the `connected` line: the setup; after it the clock runs, negative during the lead-in)
const ci = log.findIndex((e) => e.k === 'connected');
const pre = log.slice(0, Math.max(0, ci)).filter((e) => e.k === 'srv');
const live = log.slice(ci + 1).filter((e) => e.k === 'srv');
const fill = (m: any) =>
  JSON.parse(JSON.stringify(m), (k, v) => (k === 'data' && typeof v === 'number' ? 'A'.repeat(v - (v % 4)) : v));
for (const e of pre) s.handle(fill(e.m));
await flush();
const lead = Math.round((sample.lead_s ?? 1.5) * 10);
const frames = Math.floor(pcm.length / 1600);
const tail = Math.round((sample.tail_s ?? 8) * 10);
audioStart = vnow + lead * 100;
let j = 0;
const quiet = new Float32Array(1600);
const force = (process.env.FORCE ?? '').split(',').filter(Boolean).map(Number).sort((a, b) => a - b);
let fi = 0, forcedPlayed = 0;
const recheck: number[] = [];
/** A «أعِد» said now: dropped by which guard, or by the second ear, or played. `again`: its ear words were awaited. */
const forced = (t: number, again = false) => {
  const played = s.redoPlayedAt;
  s.redoPlayedAt = forcedPlayed;
  const g = s.guardFrom();
  let why: string = s.breathNotSlip() ? 'breath' : s.followedNotSlip() ? 'followed' : g && s.tracker.shortRight(g) ? 'short' : s.rereadRight() || s.sameBreath();
  let ear = '';
  // (what the ear made of it even when a guard drops it: FORCE_EAR=1)
  if (why && process.env.FORCE_EAR) {
    const o = s.earOpinion();
    ear = o === 'wait' ? 'wait' : !o ? 'none' : `${o.right ? 'right' : 'not right'} (${o.why}) «${o.heard.slice(-80)}»`;
  }
  if (!why) {
    const o = s.earOpinion();
    if (o === 'wait' && !again) {
      s.redoPlayedAt = played;
      recheck.push(t + 0.5);
      return;
    }
    ear = o === 'wait' ? 'no words in time' : !o ? 'none' : `${o.right ? 'right' : 'not right'} (${o.why}) «${o.heard.slice(-80)}»`;
    if (o && o !== 'wait' && o.right) why = `second ear: ${o.why}`;
  }
  s.redoPlayedAt = played;
  if (!why) forcedPlayed = Date.now();
  s.judgedTo = s.tracker.mark(); // (the app's rule: a «أعد», played or muted, answered the stretches so far)
  out({ k: 'force', at: t, why: why || 'played', ear, waited: again });
};
for (let i = -lead; i < frames + tail; i++) {
  const at = audioStart + i * 100;
  while ((fi < force.length && audioStart + force[fi] * 1000 <= at) || (recheck.length && audioStart + recheck[0] * 1000 <= at)) {
    if (recheck.length && (fi >= force.length || recheck[0] <= force[fi])) forced(recheck.shift()!, true);
    else forced(force[fi++]);
  }
  // server messages due before this frame, each at its own time
  while (j < live.length && audioStart + live[j].t * 1000 <= at) {
    await advance(audioStart + live[j].t * 1000);
    s.handle(fill(live[j].m));
    await flush();
    j++;
  }
  await advance(at);
  if (s.stopped) break;
  if (i < 0 || i >= frames) s.onMic(quiet.slice());
  else {
    const f = pcm.subarray(i * 1600, i * 1600 + 1600);
    const f32 = new Float32Array(1600);
    for (let k = 0; k < 1600; k++) f32[k] = f[k] / 32768;
    s.onMic(f32);
  }
  await flush();
}
const liveSent = log.filter((e) => ['activityStart', 'activityEnd', 'note'].includes(e.k)).map((e) => e.k);
let same = 0;
while (same < Math.min(sent.length, liveSent.length) && sent[same] === liveSent[same]) same++;
const p = s.tracker.position();
out({ k: 'end', pos: p ? `${p.ayah.s}:${p.ayah.a}:${p.word}` : null, tracker: { ...s.tracker.mark(), matched: s.tracker.matched } });
const summary = { sample: sample.id, ...counts, sent: sent.length, liveSent: liveSent.length, sameUntil: same };
out({ k: 'summary', ...summary });
console.log(`REPLAY ${JSON.stringify(summary)}`);
if (process.env.PRINT) console.log(lines.filter((l) => /"k":"(teacher|ev|you)"/.test(l) && !/"w":"(cut|gen) /.test(l)).join('\n'));
process.exit(0);
