// Streams a reciter's recording, as the reciter's mic, through the app's REAL RecitationSession (its turn logic,
// tracker, guards, prompt and tools, client/src/live) against gemini-3.8-live, in real time, and logs everything the
// session does: every cut and generation, every teacher utterance played or muted, every tool call, the tracker's
// place after each transcript chunk, the raw input transcript. One JSON line per event; the last line is a summary.
// Built on archive/scratch-2026-11-06/replay/replay2.ts (the browser stubbed: audio contexts, document, Audio).
//
// Build (on the VM, from the repo root):
//   client/node_modules/.bin/esbuild scripts/live-harness/harness.ts --bundle --platform=node --format=esm \
//     --external:@google/genai --outfile=.build/harness.mjs
// Run:  KEY=~/.config/musammi-test-keys/key1 SAMPLE=<sample.json> OUT=<run.jsonl> node .build/harness.mjs
// SAMPLE (written by tools/make_samples.py): { id, wav, app_riwaya, start: {kind: resume|cold|page|announce, s, a, w},
//   mode?: 'mushaf', lead_s?, tail_s? } — the ground truth stays in the sample file for the analysis.
// One Live connection per key at a time (the free tier): never run two harnesses on one key.
// EAR=on: the second ear (client/src/live/ear.ts) on the live transcription model, with the app's own token setup
// (mintEarToken), on the same key unless EARKEY names another key file (probe 2026-11-10: one free-tier key held the
// teacher's session and two transcription sessions at once). Every stretch's second reading is logged (`ear` lines: the
// cut's number, the ms from the cut to its words, the words). EAR=observe: it listens and its verdicts are logged
// (`earWould`), but no «أعِد» is dropped for it, so the run stays comparable with one that has no ear.
import { readFileSync, appendFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { RecitationSession, SPEED } from '../../client/src/live/session';
import { SALAT_GAIN } from '../../client/src/live/quiet';
import { NOISE } from '../../client/src/live/pauses';
import { mintEarToken, mintToken } from '../../client/src/live/token';
import { LiveEar } from '../../client/src/live/ear';
import { normalizeTranscript } from '../../client/src/utils/arabic';
import { riwayaOf, type RiwayaKey } from '../../client/src/live/riwayat';

const ROOT = resolve(process.env.ROOT || '.');
const PUB = ROOT + '/client/public';
const key = readFileSync(process.env.KEY!.replace(/^~/, process.env.HOME!), 'utf8').trim();
const sample = JSON.parse(readFileSync(process.env.SAMPLE!, 'utf8'));
const OUT = process.env.OUT!;
writeFileSync(OUT, '');
const MODEL = process.env.MODEL || 'gemini-3.8-live';
// NOISE='{"on":false}' (or any of pauses.ts NOISE's fields): the segmenter's noise rules for this run
if (process.env.NOISE) Object.assign(NOISE, JSON.parse(process.env.NOISE));
// SPEED='{"earlyCut":false,"earlyReopen":false}' (session.ts SPEED's fields): the speed knobs for this run
if (process.env.SPEED) Object.assign(SPEED, JSON.parse(process.env.SPEED));

function loadRiwaya(k: string) {
  const dir = `${PUB}/riwayat/${k}/`;
  const j = (f: string) => JSON.parse(readFileSync(dir + f, 'utf8'));
  return { key: k as RiwayaKey, quran: j('quran.json'), surahs: j('surahs.json'), diffs: j('diff.json'), toHafs: j('to_hafs.json') };
}
let mushaf = loadRiwaya(riwayaOf(sample.app_riwaya).key);
const hafs = loadRiwaya('hafs');

const wav = readFileSync(sample.wav);
const pcm = new Int16Array(wav.buffer, wav.byteOffset + 44, (wav.length - 44) >> 1);

// ── the clock: seconds since the first audio frame (negative while connecting) ──
let audioStart = 0;
const T = () => (audioStart ? (Date.now() - audioStart) / 1000 : -1);
const out = (o: Record<string, unknown>) => appendFileSync(OUT, JSON.stringify({ t: +T().toFixed(2), ...o }) + '\n');

// ── browser stubs ──
const T0 = Date.now();
const now = () => (Date.now() - T0) / 1000;
(globalThis as any).document = { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' };
Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
(globalThis as any).requestAnimationFrame = (f: () => void) => setTimeout(f, 50);
const realFetch = globalThis.fetch;
(globalThis as any).fetch = async (url: any, init?: any) => {
  const u = String(url);
  if (u.startsWith('/')) {
    const f = PUB + u.split('?')[0];
    if (!existsSync(f)) return new Response('not found', { status: 404 });
    return new Response(readFileSync(f));
  }
  return realFetch(url, init);
};
class FakeBuffer {
  constructor(public duration: number, private n = 1) {}
  getChannelData() {
    return new Float32Array(this.n);
  }
}
class FakeCtx {
  state = 'running';
  get currentTime() {
    return now();
  }
  destination = {};
  createGain() {
    return { gain: { value: 0, setTargetAtTime() {} }, connect() { return this; } };
  }
  createBuffer(_c: number, n: number, sr: number) {
    return new FakeBuffer(n / sr, n);
  }
  createBufferSource() {
    const src: any = {
      buffer: null,
      onended: null,
      connect(x: any) { return x; },
      stop() { clearTimeout(src.timer); setTimeout(() => src.onended?.(), 0); },
      start(at = 0) { src.timer = setTimeout(() => src.onended?.(), Math.max(0, ((at || now()) + (src.buffer?.duration ?? 0) - now()) * 1000)); },
    };
    return src;
  }
  createMediaElementSource() {
    // (connect() returns what it is given, as a Web Audio node does: the session chains .connect(gain).connect(destination),
    // and with nothing returned every play_recitation was refused here with a TypeError, agent U, 2026-11-21)
    return { connect(x: any) { return x; } };
  }
  decodeAudioData(b: ArrayBuffer) {
    // the recorded words («أعِد» 0.8 s): only their duration matters here
    return Promise.resolve(new FakeBuffer(Math.max(0.5, b.byteLength / 16000)));
  }
  resume() { return Promise.resolve(); }
  close() {}
}
class FakeAudio {
  crossOrigin = '';
  src = '';
  currentTime = 0;
  private l: Record<string, (() => void)[]> = {};
  private timer: any;
  addEventListener(t: string, f: () => void) { (this.l[t] ??= []).push(f); }
  private fire(t: string) { for (const f of this.l[t] ?? []) f(); }
  play() {
    const m = this.src.match(/#t=([\d.]+)(?:,([\d.]+))?/);
    const a = m ? +m[1] : 0, b = m && m[2] ? +m[2] : a + 60;
    const t0 = now();
    this.currentTime = a;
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

// ── the session ──
const counts = { played: 0, aad: 0, muted: 0, mutedAad: 0, tools: 0, cuts: 0, gens: 0 };
const pageOf = (id: number) => mushaf.quran.find((x: any) => x.id === id)?.p;
const ev: any = {
  onState: (s: string, d?: string) => out({ k: 'state', s, d }),
  onYou: (text: string, done: boolean, m?: string, words?: { t: string; ok: boolean }[]) =>
    done && out({ k: 'you', text, m, words: words?.map((w) => (w.ok ? w.t : '~' + w.t)).join(' ') }),
  onVerdict: (v: string) => out({ k: 'verdict', v }),
  onTeacher: (text: string, m?: string) => {
    counts.played++;
    if (normalizeTranscript(text).startsWith('اعد') || /سبحان الله/.test(text)) counts.aad++;
    out({ k: 'teacher', text, m });
  },
  onSpeaking: (on: boolean) => out({ k: 'speaking', on }),
  onLevel() {},
  onLink: (l: string) => (l === 'stalled' || l === 'unheard') && out({ k: 'link', l }),
  onHeard() {},
  onPosition: (p: string) => out({ k: 'position', p }),
  onCard: (c: any) => out({ k: 'card', c: c.title }),
  onReciting: () => {},
  onPrayer: (on: boolean) => out({ k: 'prayer', on }),
  onMushafAudio: (l: string | null) => out({ k: 'mushafAudio', l }),
  onEvent: (w: string) => {
    if (/^mic max/.test(w)) return;
    if (/^cut /.test(w)) counts.cuts++;
    if (/^gen /.test(w)) counts.gens++;
    if (/^tool /.test(w)) counts.tools++;
    if (/^muted/.test(w)) {
      counts.muted++;
      if (normalizeTranscript(w.replace(/^muted[^:]*:/, '')).startsWith('اعد')) counts.mutedAad++;
    }
    out({ k: 'ev', w });
  },
};
if (sample.mode === 'mushaf') {
  ev.onWords = (ws: { id: number; k: number }[], undo: boolean) => out({ k: 'words', undo, ws: ws.map((w) => `${w.id}:${w.k}`).join(' ') });
  ev.onMiss = (at: { id: number; k: number } | null) => out({ k: 'miss', at: at && `${at.id}:${at.k}` });
  ev.onPlace = (at: { id: number; k: number }) => out({ k: 'place', at: `${at.id}:${at.k}`, page: pageOf(at.id) });
  ev.onShow = (id: number, rec: boolean) => out({ k: 'show', id, rec, page: pageOf(id) });
  ev.onPlayWord = () => {};
}
const st = sample.start ?? { kind: 'cold' };
const deps: any = {
  getToken: async (handle: string | null, riwaya: RiwayaKey) => {
    out({ k: 'token', handle: !!handle, riwaya });
    return mintToken(key, { riwaya, handle, model: MODEL, mode: sample.mode });
  },
  getListenToken: () => Promise.reject(new Error('no listener in the harness (one Live session per key)')),
  mushaf,
  switchRiwaya: async (k: RiwayaKey) => {
    out({ k: 'switchRiwaya', to: k });
    mushaf = loadRiwaya(k);
    return mushaf;
  },
  fromHafs: async (s: number, a: number) => {
    const id = hafs.toHafs[`${s}:${a}`];
    let best: string | null = null;
    for (const [k, v] of Object.entries(mushaf.toHafs) as [string, number][]) if (v <= id && (!best || v > mushaf.toHafs[best])) best = k;
    if (!best) return null;
    const [bs, ba] = best.split(':').map(Number);
    return { s: bs, a: ba };
  },
  pastSessions: () => '',
  tafsir: async () => ({ error: 'لا تفسير في المحاكاة' }),
  library: async () => ({ error: 'لا مكتبة في المحاكاة' }),
  nextExamQuestion: async () => { throw new Error('no exam in the harness'); },
  resume: st.kind === 'resume' ? { riwaya: mushaf.key, s: st.s, a: st.a, w: st.w ?? 0, ago: st.ago ?? 1 } : undefined,
  mode: sample.mode,
};
if (process.env.EAR) {
  const earKey = process.env.EARKEY ? readFileSync(process.env.EARKEY.replace(/^~/, process.env.HOME!), 'utf8').trim() : key;
  const real = new LiveEar(() => mintEarToken(earKey), (w) => out({ k: 'ev', w }));
  let n = 0;
  deps.ear = {
    real,
    feed: (d: string | null, v?: boolean) => real.feed(d, v),
    warm: () => real.warm(),
    revive: () => real.revive(),
    off: () => real.off(),
    rest: () => real.rest(),
    close: () => real.close(),
    cut: () => {
      const i = ++n, t0 = Date.now();
      return real.cut().then((h) => (out({ k: 'ear', i, ms: Date.now() - t0, text: h ? h.text : null, n: h?.stretches }), h));
    },
  };
}
const s: any = new RecitationSession(deps, ev);
if (process.env.EAR === 'observe') {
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

// the raw protocol: what Google sends (transcripts, tool calls, generations, tokens) and the tracker after each chunk
// (its place, and the words it matched since the last chunk as «ayah id:printed word»)
let hitsOf: unknown = null, hitsSeen = 0;
const newHits = () => {
  const t = s.tracker;
  if (t.ayat !== hitsOf) [hitsOf, hitsSeen] = [t.ayat, 0];
  const fresh = (t.hits as number[]).slice(hitsSeen);
  hitsSeen = t.hits.length;
  return fresh.map((k) => `${t.ayat[t.words[k].idx].id}:${t.words[k].pk}`);
};
const handle = s.handle.bind(s);
// every server message, its audio replaced by the byte count: replay_log.ts plays the app's logic over them again
const compact = (msg: any) =>
  JSON.parse(JSON.stringify(msg, (k, v) => (k === 'data' && typeof v === 'string' ? v.length : v)));
s.handle = (msg: any) => {
  out({ k: 'srv', m: compact(msg) });
  const sc = msg.serverContent;
  if (msg.toolCall?.functionCalls) for (const c of msg.toolCall.functionCalls) out({ k: 'toolCall', name: c.name, args: c.args });
  if (sc?.interrupted) out({ k: 'interrupted' });
  if (sc?.generationComplete) out({ k: 'genComplete' });
  if (msg.usageMetadata) out({ k: 'usage', total: msg.usageMetadata.totalTokenCount, prompt: msg.usageMetadata.promptTokenCount });
  handle(msg);
  if (sc?.inputTranscription?.text) {
    const p = s.tracker.position();
    out({ k: 'in', text: sc.inputTranscription.text, pos: p ? `${p.ayah.s}:${p.ayah.a}:${p.word}` : null, id: s.tracker.current()?.id ?? null, hits: newHits().join(' ') });
  }
  if (sc?.outputTranscription?.text) out({ k: 'outText', text: sc.outputTranscription.text });
};
// what the app sends besides audio: turn edges and its notes to the model
const send = s.send.bind(s);
s.send = (o: any) => {
  const r = o?.realtimeInput;
  if (r?.activityStart) out({ k: 'activityStart' });
  else if (r?.activityEnd) out({ k: 'activityEnd' });
  else if (r?.text) out({ k: 'note', text: String(r.text).slice(0, 300) });
  else if (o?.toolResponse) out({ k: 'toolResponse', r: JSON.stringify(o.toolResponse).slice(0, 300) });
  send(o);
};

if (deps.resume) s.resume();
if (st.kind === 'page') s.openAt(mushaf.quran.find((x: any) => x.s === st.s && x.a === st.a).id, st.page ?? pageOf(mushaf.quran.find((x: any) => x.s === st.s && x.a === st.a).id), st.how ?? 'turned');
try {
  await s.connect();
} catch (e) {
  out({ k: 'error', where: 'connect', e: String(e) });
  console.log('connect failed', String(e));
  process.exit(3);
}
out({ k: 'connected', sample: sample.id, model: MODEL, riwaya: mushaf.key, start: st });
if (st.kind === 'announce') s.send({ realtimeInput: { text: st.say } });
// SALAT=1: the session is in salat from the first frame (as after his takbir). SALAT_GAIN=1 / 0 turns the salat gain
// stage on / off (quiet.ts SALAT_GAIN; off by default since N5's measure of 11-10, made with this switch).
if (process.env.SALAT_GAIN) SALAT_GAIN.on = process.env.SALAT_GAIN === '1';
if (process.env.SALAT === '1') {
  s.setPraying(true, '(ملاحظة آلية من التطبيق: كبّر تكبيرة الإحرام، فهو الآن في الصلاة. طبّق قواعد الصلاة، ولا تقل شيئاً الآن.)');
  out({ k: 'salat', gain: SALAT_GAIN.on });
}

// FORCE_DEAF=<s>: at that second of his audio the session acts as if its deaf check had fired once (DEAF16 12-16): the
// connection is closed by the app and resumed with the handle, on trial (PROBE_VOICE_MS); with EAR=on the second ear
// is put off as after three failed tries (as 12-15 21:24), so that the reconnect's revive() is seen to bring it back.
// A live check of the reconnect path only: Google is not deaf here, so the trial should end «resumed connection hears».
const forceDeaf = process.env.FORCE_DEAF ? Number(process.env.FORCE_DEAF) : NaN;
let forced = false;
function forceDeafNow() {
  forced = true;
  const ear = (deps.ear as any)?.real;
  if (ear) {
    // (as its own give-up: the socket gone, what waited answered null, the third failure in a row)
    ear.drop();
    ear.fails = 2;
    ear.lost('forced by the harness');
  }
  const old = s.ws;
  s.ws = null;
  s.ready = false;
  if (old) {
    old.onopen = old.onmessage = old.onerror = old.onclose = null;
    old.close();
  }
  s.cutsUnheard = s.cutsSinceAlive = 0;
  s.lastAliveAt = Date.now();
  s.deadDrops = 1;
  s.deafProbe = { due: 0, sent: 0, words: 0 };
  void s.reconnect('no reply in 0s with voice (forced by the harness)');
}

// lead-in: he waits a moment after the ring before reciting
const lead = Math.round((sample.lead_s ?? 1.5) * 10);
const quiet = new Float32Array(1600);
const frames = Math.floor(pcm.length / 1600);
const tail = Math.round((sample.tail_s ?? 8) * 10);
const start = Date.now() + lead * 100;
audioStart = start;
// (how late the frames were fed: on a busy machine a starved harness would stretch his pauses; the summary names it)
let lateMax = 0, late50 = 0;
for (let i = -lead; i < frames + tail; i++) {
  const wait = start + i * 100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const late = Date.now() - (start + i * 100);
  if (late > lateMax) lateMax = late;
  if (late > 50) late50++;
  if (s.stopped) break;
  if (!forced && i / 10 >= forceDeaf) forceDeafNow();
  if (i < 0 || i >= frames) {
    s.onMic(quiet.slice());
    continue;
  }
  const f = pcm.subarray(i * 1600, i * 1600 + 1600);
  const f32 = new Float32Array(1600);
  for (let k = 0; k < 1600; k++) f32[k] = f[k] / 32768;
  s.onMic(f32);
}
const p = s.tracker.position();
out({ k: 'end', pos: p ? `${p.ayah.s}:${p.ayah.a}:${p.word}` : null, runs: s.runs, redos: s.redos.length, tracker: { ...s.tracker.mark(), matched: s.tracker.matched } });
s.stop();
out({ k: 'summary', sample: sample.id, ...counts, audio_s: +(pcm.length / 16000).toFixed(1), lateMax, late50 });
console.log(`SUMMARY ${sample.id} ${JSON.stringify(counts)}`);
setTimeout(() => process.exit(0), 300);
