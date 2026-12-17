// SPEED.earlyCut (P4 «For the lead» 1, 12-17): until a word of his is followed (he is not placed), a talk-paced stretch
// that holds 6 s of his voice is cut at his first breath of a recitation pause (300 ms), also after the model's first
// message; a request said after a silence is not (its voice is counted, not the stretch's time); once placed, as ever.
// Drives the real RecitationSession (onMic, handle) on a virtual clock; no network.
// Build: client/node_modules/.bin/esbuild test/early_cut.ts --bundle --platform=node --format=esm --outfile=/tmp/hw/early_cut.mjs
// Run:   node /tmp/hw/early_cut.mjs   (from the repo root; exit 1 on a failure)
import { readFileSync } from 'node:fs';


// ── the virtual clock (before the app code runs) ──
let now = 1_800_000_000_000;
type Timer = { at: number; fn: () => void };
const timers = new Map<number, Timer>();
let seq = 0;
Date.now = () => now;
(globalThis as any).setTimeout = (fn: () => void, ms = 0) => (timers.set(++seq, { at: now + Math.max(0, ms), fn }), seq);
(globalThis as any).clearTimeout = (id: number) => timers.delete(id);
(globalThis as any).setInterval = () => 0;
(globalThis as any).clearInterval = () => {};
function advance(ms: number) {
  const to = now + ms;
  for (;;) {
    let id = -1, at = Infinity;
    for (const [k, t] of timers) if (t.at <= to && t.at < at) [id, at] = [k, t.at];
    if (id < 0) break;
    const t = timers.get(id)!;
    timers.delete(id);
    now = Math.max(now, t.at);
    t.fn();
  }
  now = to;
}

const { RecitationSession, SPEED } = await import('../client/src/live/session');
(globalThis as any).WebSocket = { OPEN: 1 };
const R = 'client/public/riwayat/warsh/';
const load = (f: string) => JSON.parse(readFileSync(R + f, 'utf8'));
const mushaf = { key: 'warsh', quran: load('quran.json'), surahs: load('surahs.json'), diffs: load('diff.json'), toHafs: {} };
let fails = 0;
const check = (label: string, ok: boolean, info: unknown = '') => {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label} ${typeof info === 'string' ? info : JSON.stringify(info)}`);
  fails += +!ok;
};

const loud = new Float32Array(1600).map((_, i) => 0.2 * Math.sin(i / 3));
const quiet = new Float32Array(1600);

function session(resume = true) {
  const events: string[] = [], sent: string[] = [], teacher: string[] = [];
  const ev: any = new Proxy(
    { onEvent: (e: string) => events.push(e), onTeacher: (t: string) => teacher.push(t) },
    { get: (t: any, k) => t[k] ?? (() => {}) },
  );
  const s: any = new RecitationSession({ mushaf, ...(resume && { resume: { riwaya: 'warsh', s: 4, a: 165, w: 0, ago: 1 } }) } as any, ev);
  s.ws = {
    readyState: 1,
    bufferedAmount: 0,
    send(x: string) {
      const o = JSON.parse(x).realtimeInput ?? {};
      sent.push(o.activityStart ? 'start' : o.activityEnd ? 'end' : o.audio ? 'audio' : o.text ? 'text' : 'other');
    },
    close() {},
  };
  s.ready = true;
  s.lastActiveAt = now;
  for (const f of ['startTurnAudio', 'extendReference', 'prefetchFath', 'play']) s[f] = () => {};
  s.sayWord = () => true;
  s.outCtx = { currentTime: 100 };
  s.resume();
  s.noteOnReopen = '';
  s.closing = false;
  // 100 ms mic frames, the clock with them
  const mic = (x: Float32Array, n: number) => {
    for (let i = 0; i < n; i++) {
      advance(100);
      s.onMic(x.slice());
    }
  };
  // he reads for n frames and stops: silence up to the cut (the turn open) or to the cut owed (the turn closed)
  const reads = (n: number) => {
    const open = !s.closing;
    mic(loud, n);
    for (let i = 0; i < 30 && (open ? !s.closing : !s.cutOwed); i++) mic(quiet, 1);
  };
  const srv = (sc: Record<string, unknown>) => s.handle({ serverContent: sc });
  const wait = (ms: number) => advance(ms); // (Google's answer comes half a second after the cut at the least)
  const heard = (text: string) => srv({ inputTranscription: { text } });
  const says = (text: string) => {
    srv({ modelTurn: { parts: [{ inlineData: { data: 'AAAA' } }] } });
    srv({ outputTranscription: { text } });
  };
  // what went out since the last look: «start», «end», «audio×n»
  const out = () => {
    const o: string[] = [];
    for (const x of sent) {
      const l = o.at(-1);
      if (x === 'audio' && l?.startsWith('audio')) o[o.length - 1] = `audio×${+(l.split('×')[1] ?? 1) + 1}`;
      else o.push(x);
    }
    sent.length = 0;
    return o.join(' ');
  };
  return { s, events, teacher, mic, reads, srv, heard, says, out, wait };
}

// earlyCut: a cold start (no place), the model has already answered his greeting
for (const on of [true, false]) {
  SPEED.earlyCut = on;
  const { s, mic, srv, heard, out } = session(false);
  heard('السلام عليكم ');
  srv({ generationComplete: true });
  srv({ turnComplete: true });
  out();
  const ended = () => out().includes('end');
  // 1. he recites 6.5 s on end, breathes 400 ms (no quiet of 500 ms, as 12-07 00:34), and goes on
  mic(loud, 65);
  const before = ended();
  mic(quiet, 4);
  const atBreath = ended();
  mic(loud, 15);
  if (on) check('1 (on). unplaced after the first answer, 6.5 s of voice: cut at his 400 ms breath', !before && atBreath && !s.everFollowed, { before, atBreath });
  else check('1 (off). unplaced after the first answer: talk pauses, no cut at a 400 ms breath', !before && !atBreath, { before, atBreath });
}
for (const on of [true, false]) {
  SPEED.earlyCut = on;
  const { s, mic, srv, heard, out } = session(false);
  heard('السلام عليكم ');
  srv({ generationComplete: true });
  srv({ turnComplete: true });
  out();
  // 2. a request said after 5 s of silence: 3 s of voice, a 400 ms breath, 2 s more: one stretch, on or off
  mic(quiet, 50);
  mic(loud, 30);
  mic(quiet, 4);
  mic(loud, 20);
  check(`2 (${on ? 'on' : 'off'}). a request after a silence (5 s of voice): not cut at its breath`, !out().includes('end') && !s.closing);
}
SPEED.earlyCut = true;
{
  // 3. placed (a word of his followed): no talk rule at all
  const { s } = session();
  s.everFollowed = true;
  s.reciting = true;
  s.onMic(loud.slice());
  check('3. placed: no talk cap, no voice rule', s.seg.talkMaxMs === 0 && s.seg.talkVoiceMs === 0, [s.seg.talkMaxMs, s.seg.talkVoiceMs]);
}

if (fails) {
  console.log(`${fails} failed`);
  process.exit(1);
}
console.log('all passed');
