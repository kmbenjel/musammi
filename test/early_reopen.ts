// SPEED.earlyReopen (P4 «For the lead» 2, 12-17): Google's ACTIVITY_END for a stretch read right, which every guard
// would mute a «أعِد» on («breath», «followed»), reopens the turn at once instead of after the 1.5 s timer or the answer's
// end; a stretch with a word wrong, words Google wrote nothing of, a tool awaited, salat, or the knob off wait as before.
// Drives the real RecitationSession (onMic, handle) on a virtual clock; no network.
// Build: client/node_modules/.bin/esbuild test/early_reopen.ts --bundle --platform=node --format=esm --outfile=/tmp/hw/early_reopen.mjs
// Run:   node /tmp/hw/early_reopen.mjs   (from the repo root; exit 1 on a failure)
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
const ack = (s: any) => s.handle({ voiceActivity: { type: 'ACTIVITY_END' } });

for (const on of [true, false]) {
  // 1. a stretch read right (4:166, the resume place): reopened at once on the ack; the knob off: after 1.5 s
  SPEED.earlyReopen = on;
  const { s, events, reads, heard, out, wait } = session();
  reads(20);
  check(`1 (${on ? 'on' : 'off'}). a stretch, then its cut`, /^audio×\d+ end$/.test(out()) && s.closing);
  heard('لكن الله يشهد بما أنزل إليك ');
  ack(s);
  wait(10);
  const a = out();
  if (on) check('1 (on). followed word for word: the turn reopens on the ack', a.startsWith('start') && !s.closing && events.some((e) => /^reopen at once: (breath|followed)$/.test(e)), [a, events.slice(-3)]);
  else {
    check('1 (off). the turn stays closed on the ack', a === '' && s.closing, a);
    wait(1490);
    check('1 (off). …and opens on the 1.5 s timer', out().startsWith('start') && !s.closing);
  }
}
SPEED.earlyReopen = true;
{
  // 2. a word that is not the mushaf's: the «أعِد» on it may be played, so its answer is waited for
  const { s, events, reads, heard, out, wait } = session();
  reads(20);
  out();
  heard('لكن الله يشهد بما قال إليك ');
  ack(s);
  wait(1400);
  check('2. a word wrong in the stretch: still closed 1.4 s after the ack', out() === '' && s.closing && !events.some((e) => e.startsWith('reopen at once')));
  wait(100);
  check('2. …opened by the 1.5 s timer as before', out().startsWith('start') && !s.closing);
}
{
  // 3. his voice and no word written of it (a question Google lost): its answer is waited for
  const { s, events, reads, out, wait } = session();
  reads(20);
  out();
  ack(s);
  wait(1400);
  check('3. nothing written of the stretch: still closed', out() === '' && s.closing && !events.some((e) => e.startsWith('reopen at once')));
}
{
  // 4. a tool's answer is awaited (a lookup): nothing reopens the turn
  const { s, events, reads, heard, out, wait } = session();
  reads(20);
  out();
  heard('لكن الله يشهد بما أنزل إليك ');
  s.afterTool = true;
  ack(s);
  wait(10);
  check('4. after a tool call: no early reopen', out() === '' && s.closing && !events.some((e) => e.startsWith('reopen at once')));
}
{
  // 5. in salat the stretch's answer is the lapse rule's: no early reopen
  const { s, events, reads, heard, out, wait } = session();
  s.praying = true;
  reads(20);
  out();
  heard('لكن الله يشهد بما أنزل إليك ');
  ack(s);
  wait(10);
  check('5. in salat: no early reopen', out() === '' && s.closing && !events.some((e) => e.startsWith('reopen at once')));
}

if (fails) {
  console.log(`${fails} failed`);
  process.exit(1);
}
console.log('all passed');
