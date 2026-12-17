// (d) Speech while the app is hidden was lost with no notice (12-15 21:24 s1 hidden at 9 s, pure zeros from ~13.9 s,
// shown at 16 s; 21:25 s4 hidden 43–56 s, zeros 47.9–55.9 s, his «بسم» cut short by the mute. T1-sessions-1215 FAULTS
// #9, morning list 12-16 §5 item 3). Back on the page after the platform muted the mic (pure zeros) or gave no frames
// for 5 s (a frozen page), the session tells the page once (onNotice, HIDDEN_LOST_LINE). Nothing else: no mic pause.
// Build: client/node_modules/.bin/esbuild test/hidden_notice_1217.ts --bundle --platform=node --format=esm --outfile=/tmp/hw/hn.mjs
import * as S from '../client/src/live/session';

let fails = 0;
const check = (label: string, ok: boolean, info: unknown = '') => {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label}${ok ? '' : ' ' + JSON.stringify(info)}`);
  fails += +!ok;
};
const g = globalThis as any;
g.WebSocket = { OPEN: 1 };
const doc = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
g.document = doc;
g.requestAnimationFrame = () => 0;
Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
let now = 1_000_000;
Date.now = () => now;

function session() {
  const events: string[] = [];
  const notices: string[] = [];
  const ev: any = new Proxy({}, { get: (_t, k) => (k === 'onEvent' ? (e: string) => events.push(e) : k === 'onNotice' ? (t: string) => notices.push(t) : () => {}) });
  const s: any = new S.RecitationSession({ mushaf: { key: 'warsh', quran: [], surahs: [], diffs: {}, toHafs: {} } } as any, ev);
  s.ws = { readyState: 1, bufferedAmount: 0, send() {}, close() {} };
  s.ready = true;
  s.stopped = false;
  s.everUp = false; // (no reconnect check on return here)
  s.outCtx = { currentTime: 0, resume: () => Promise.resolve() };
  s.lastActiveAt = now;
  const frame = (amp: number) => {
    now += 100;
    s.lastActiveAt = now; // (the idle rule is not this test's)
    s.onMic(new Float32Array(1600).map((_, i) => amp * Math.sin(i / 3)));
  };
  const away = (sec: number, f: (k: number) => number | null) => {
    doc.visibilityState = 'hidden';
    s.visibilityChanged();
    for (let k = 0; k < sec * 10; k++) {
      const a = f(k);
      if (a === null) now += 100; // (a frozen page: no frame)
      else frame(a);
    }
    doc.visibilityState = 'visible';
    s.visibilityChanged();
  };
  return { s, events, notices, away, frame };
}
const LINE: string = (S as any).HIDDEN_LOST_LINE ?? 'لم يصلني صوتك وأنت خارج التطبيق';

{
  // s1/s4: ~4.9 s after «hidden» the mic gives pure zeros until he is back
  const { notices, events, away, frame } = session();
  for (let k = 0; k < 10; k++) frame(0.2); // (s1: his «افتح» just before he left)
  away(7, (k) => (k < 49 ? 0.003 : 0));
  check('mic muted while hidden (s1: 7 s away, zeros from 4.9 s): he is told on return', notices.length === 1 && notices[0] === LINE, { notices, events });
  check('…and the event says it', events.some((e) => e.startsWith('away 7.0 s: mic muted 2.1 s')), events);
}
{
  const { notices, away } = session();
  away(2, () => 0.003);
  check('a short look away, the mic alive: no notice', notices.length === 0, notices);
}
{
  const { notices, away } = session();
  away(20, () => 0.002);
  check('20 s away, the mic alive all along (his words reached the app): no notice', notices.length === 0, notices);
}
{
  const { notices, away } = session();
  away(9, () => null);
  check('a frozen page (no frames for 9 s): he is told', notices.length === 1, notices);
}
{
  const { notices, away, frame } = session();
  for (let k = 0; k < 20; k++) frame(0); // (zeros while shown: not the hidden mute)
  away(1, () => 0.003);
  check('zeros while the page was shown do not count', notices.length === 0, notices);
}
{
  const { notices, away, frame } = session();
  for (let k = 0; k < 10; k++) frame(0.2);
  away(7, (k) => (k < 49 ? 0.003 : 0));
  for (let k = 0; k < 10; k++) frame(0.2);
  away(7, (k) => (k < 49 ? 0.003 : 0));
  check('each return after a mute is told (once each)', notices.length === 2, notices);
}
{
  // (RV17 F4) a silent room whose noise suppression writes pure zeros, and no voice of his: no muted mic to tell
  const { notices, events, away, frame } = session();
  for (let k = 0; k < 20; k++) frame(0);
  away(7, () => 0);
  check('RV17 F4: a silent room, pure zeros all along and no voice: no notice', notices.length === 0, { notices, events });
}
{
  // …and his voice 40 s before he left is no voice lately
  const { notices, away, frame } = session();
  for (let k = 0; k < 10; k++) frame(0.2);
  for (let k = 0; k < 400; k++) frame(0);
  away(7, () => 0);
  check('RV17 F4: his voice 40 s before he left, then silence and zeros: no notice', notices.length === 0, notices);
}
{
  // …while his voice while away, before the mute, counts
  const { notices, away } = session();
  away(7, (k) => (k < 20 ? 0.003 : k < 40 ? 0.2 : 0));
  check('RV17 F4: his voice while away, then the mute: he is told', notices.length === 1, notices);
}
console.log(fails ? `${fails} FAILED` : 'all OK');
process.exit(fails ? 1 : 0);
