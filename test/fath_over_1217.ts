// (a) The fath played over him and his words were lost (12-15 21:25 s3, 13.9–17.6 s; T1-sessions-1215 FAULTS #3,
// morning list 12-16 §5 item 3). While a fath clip plays, his voice clearly above the clip's echo stops the clip
// (FATH_OVER, session.ts) and his last frames go to the teacher when the turn reopens; the clip's own echo, even loud
// (a device that cancels no echo), never stops it.
// The mic levels of s3 are the session's own (100 ms RMS of sessions/audio/2026-12-15T21-25-09-078Z.webm): 14.0–17.0 s
// his voice under the clip, 17.0–23.0 s the clip's echo alone (he was silent until his tap at 23 s).
// Build: client/node_modules/.bin/esbuild test/fath_over_1217.ts --bundle --platform=node --format=esm --outfile=/tmp/hw/fo.mjs
import { FathPlayer } from '../client/src/live/fath';
import * as S from '../client/src/live/session';
const { RecitationSession } = S;
const FATH_OVER: any = (S as any).FATH_OVER ?? {}; // (none before the fix: the test then fails on its checks, not its build)

let fails = 0;
const check = (name: string, ok: boolean, info: unknown = '') => {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${ok ? '' : ' ' + JSON.stringify(info)}`);
  if (!ok) fails++;
};
const g = globalThis as any;
g.WebSocket = { OPEN: 1 };
g.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
g.requestAnimationFrame = () => 0;
const tick = () => new Promise((r) => setTimeout(r, 0));

const S3_HIM = [0.098, 0.030, 0.043, 0.158, 0.082, 0.036, 0.120, 0.147, 0.157, 0.142, 0.073, 0.055, 0.077, 0.085, 0.124, 0.171, 0.148, 0.176, 0.028, 0.076, 0.195, 0.056, 0.147, 0.200, 0.052, 0.142, 0.135, 0.192, 0.140, 0.025];
const S3_ECHO = [0.001, 0.000, 0.000, 0.000, 0.000, 0.003, 0.000, 0.000, 0.002, 0.001, 0.001, 0.001, 0.000, 0.000, 0.001, 0.002, 0.018, 0.007, 0.001, 0.001, 0.015, 0.005, 0.006, 0.013, 0.024, 0.015, 0.014, 0.009, 0.007, 0.007, 0.036, 0.012, 0.004, 0.006, 0.008, 0.018, 0.008, 0.001, 0.003, 0.001, 0.000, 0.002, 0.000, 0.002, 0.005, 0.002, 0.032, 0.037, 0.002, 0.002, 0.008, 0.034, 0.018, 0.024, 0.020, 0.017, 0.034, 0.023, 0.041, 0.020];

/** A frame of this RMS (a 200 Hz tone). */
const frame = (rms: number) => {
  const f = new Float32Array(1600);
  for (let i = 0; i < 1600; i++) f[i] = rms * Math.SQRT2 * Math.sin((2 * Math.PI * 200 * i) / 16000);
  return f;
};
// the reciter's clip: words (RMS 0.25) and the dips between them (0.02), 600 ms and 200 ms, at 16 kHz
const CLIP_S = 12;
const clipEnv = (t: number) => (t % 0.8 < 0.6 ? 0.25 : 0.02);
const samples = new Float32Array(CLIP_S * 16000);
for (let i = 0; i < samples.length; i++) samples[i] = clipEnv(i / 16000) * Math.SQRT2 * Math.sin((2 * Math.PI * 150 * i) / 16000);
const buffer = { duration: CLIP_S, sampleRate: 16000, getChannelData: () => samples };

async function run(name: string, mic: (k: number, clipLevel: number) => number, opts: { praying?: boolean; own?: number } = {}) {
  const sources: any[] = [];
  const ctx: any = {
    currentTime: 0,
    destination: {},
    createGain: () => ({ gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {} }, connect: (x: any) => x }),
    createBufferSource: () => {
      const src: any = { onended: null, connect: (x: any) => x, start() {}, stop() { setTimeout(() => src.onended?.(), 0); } };
      sources.push(src);
      return src;
    },
  };
  const events: string[] = [];
  const ev: any = new Proxy({}, { get: (_t, k) => (k === 'onEvent' ? (e: string) => events.push(e) : () => {}) });
  const s: any = new RecitationSession({ mushaf: { key: 'warsh', quran: [], surahs: [], diffs: {}, toHafs: {} } } as any, ev);
  const URL0 = 'https://x/006.mp3';
  const span = { url: URL0, start: 290.89, end: 290.89 + CLIP_S - 1, reciter: 'test', words: 'أئنكم لتشهدون' } as any;
  const player = new FathPlayer(() => ctx, () => {});
  const [a, b] = (player as any).rangeOf(span.start, span.end);
  (player as any).pieces.set(`${URL0}:${a}:${b}`, Promise.resolve({ url: URL0, t0: 290.89, buffer })); // (in memory, as prefetched)
  s.fath = player;
  s.outCtx = ctx;
  const sent: any[] = [];
  s.ws = { readyState: 1, bufferedAmount: 0, send: (x: string) => sent.push(JSON.parse(x)), close() {} };
  s.ready = true;
  s.closing = true;
  s.stopped = false;
  s.lastActiveAt = s.startedAt = Date.now();
  s.praying = !!opts.praying;
  if (opts.own) Object.assign(s.seg as any, { own: Math.log(opts.own), ownN: 1000 }); // (his level, measured before the fath)
  s.fathSpan = async () => span;
  let reopened = 0;
  s.reopen = () => {
    reopened++;
    s.closing = false;
  };
  const done = s.playFath('طلب القارئ الفتح', 'أئنكم لتشهدون');
  for (let i = 0; i < 5 && !sources.length; i++) await tick();
  let stoppedAt = -1;
  for (let k = 0; k < (CLIP_S - 1) * 10; k++) {
    ctx.currentTime += 0.1;
    const t = ctx.currentTime;
    s.onMic(frame(mic(k, clipEnv(Math.max(0, t - 0.15)) * 0.8)));
    if (!s.fathClip) {
      stoppedAt = k;
      break;
    }
    await tick();
  }
  if (s.fathClip) sources.at(-1)?.onended?.(); // the clip ends by itself
  await done;
  const stop = events.find((e) => e.startsWith('fath clip stopped by his voice'));
  return { name, stop, stoppedAt, reopened, held: s.held.length, events, sent, s };
}

{
  // s3: he recites under the clip with the phone's echo cancelling (his voice 0.07–0.20)
  const r = await run('s3 his voice', (k) => S3_HIM[k] ?? 0.01, { own: 0.2 });
  check('s3: his voice under the fath stops the clip', !!r.stop, r.events);
  check(`s3: …within 1.5 s of his voice (${(r.stoppedAt + 1) * 100} ms)`, r.stoppedAt >= 0 && r.stoppedAt < 15, r.stoppedAt);
  check('s3: the turn reopens with his frames held (his continuation goes to the teacher)', r.reopened === 1 && r.held >= 5, { reopened: r.reopened, held: r.held });
  // live (hifz-vm, s3 through the harness): his right «أنزله بعلمه» over the fath was written «أنزل الفرقان على عبده»
  // and the teacher said «أعِد»: the stretch he read over the fath is followed, not judged (none of it was before)
  const x = r.s;
  x.fathClipEnd = 0; // (past the 4 s after a clip)
  const why = () => x.whyMute('اعد', 'اعد', 'aad');
  check('s3: a «أعِد» on the stretch he read over the fath is not played', why() === 'his stretch over the fath', why());
  x.cutCount += 1; // (that stretch cut)
  check('s3: …nor its reply after its cut', why() === 'his stretch over the fath', why());
  // (RV17 F3) he reads on without a pause: the stretch over the fath lasts on, and a slip a few seconds into his
  // continuation gets its «أعِد» once AFTER_CLIP_MS + a reply's latency (6 s) have passed since the stop
  const stopAt = x.overAt;
  x.overAt = Date.now() - 5000;
  check('RV17 F3: a reply 5 s after the stop (the words over the clip): still muted', why() === 'his stretch over the fath', why());
  x.overAt = Date.now() - 7000;
  check('RV17 F3: a slip seconds into his continuation, its «أعِد» 7 s after the stop: judged, not muted', why() !== 'his stretch over the fath', why());
  x.cutCount -= 1;
  check('RV17 F3: …also while that stretch is not cut yet', why() !== 'his stretch over the fath', why());
  x.cutCount += 1;
  x.overAt = stopAt;
  x.cutCount += 1; // (his next stretch)
  check('s3: the stretch after it is judged as ever', why() !== 'his stretch over the fath', why());
}
{
  const r = await run('s3 echo', (k) => S3_ECHO[k] ?? 0.002, { own: 0.2 });
  check('s3: the clip\'s echo alone (17–23 s, he silent) does not stop it', !r.stop && r.reopened === 1, r.events);
}
{
  // a device that cancels no echo: the mic hears the clip at 0.6 of its level, 150 ms late
  const r = await run('loud echo', (_k, c) => 0.6 * c, { own: 0.1 });
  check('a loud echo (no echo cancelling, 0.6 × the clip) does not stop the clip', !r.stop, r.events);
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const r1 = await run('jittery echo', (_k, c) => 0.5 * c * (0.6 + rnd()), { own: 0.1 });
  check('a loud echo that wavers (0.3–0.8 × the clip, frame by frame) does not stop the clip', !r1.stop, r1.events);
  const r2 = await run('loud echo, quiet room start', (_k, c) => 0.9 * c, {});
  check('an echo as loud as the clip, his level unknown, does not stop the clip', !r2.stop, r2.events);
}
{
  // the same device, and he recites loudly over it from 3 s on
  const r = await run('loud echo + him', (k, c) => Math.hypot(0.6 * c, k >= 30 ? 0.5 : 0), { own: 0.3 });
  check('loud echo: his loud voice over it stops the clip', !!r.stop && r.stoppedAt >= 30 && r.stoppedAt < 45, { stop: r.stop, at: r.stoppedAt });
}
{
  FATH_OVER.on = false;
  const r = await run('off', (k) => S3_HIM[k] ?? 0.01, { own: 0.2 });
  check('FATH_OVER.on=false: as before, his voice does not stop the clip', !r.stop, r.events);
  FATH_OVER.on = true;
}
{
  const r = await run('salat', (k) => S3_HIM[k] ?? 0.01, { own: 0.2, praying: true });
  check('in salat the fath is not stopped by his voice (the salat lapse rules unchanged)', !r.stop, r.events);
}
console.log(fails ? `${fails} FAILED` : 'all OK');
process.exit(fails ? 1 : 0);
