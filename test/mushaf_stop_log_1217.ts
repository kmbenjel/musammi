// (c) A recording's stop was not logged (12-15 21:25 s4: the replay of 4:165 his «أعد» asked for stopped somewhere
// between 32 and 41 s, and nothing in the events says when or why; T1-sessions-1215 FAULTS #8, morning list 12-16 §5
// item 3). Every stop of a recording of the mushaf now logs «playback stopped: <why> at <s> s»: its end, a pause (the
// system's), an error, his tap, his «حسبك», the hold, another recording. (Not «mushaf …»: that prefix is a play's line,
// which requests_1215 and the session readers take as the last recording played.)
// Build: client/node_modules/.bin/esbuild test/mushaf_stop_log_1217.ts --bundle --platform=node --format=esm --outfile=/tmp/hw/msl.mjs
import { RecitationSession } from '../client/src/live/session';

let fails = 0;
const check = (label: string, ok: boolean, info: unknown = '') => {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label}${ok ? '' : ' ' + JSON.stringify(info)}`);
  fails += +!ok;
};
const g = globalThis as any;
g.WebSocket = { OPEN: 1 };
g.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
g.requestAnimationFrame = () => 0;
class FakeAudio {
  crossOrigin = '';
  src = '';
  currentTime = 0;
  ended = false;
  l: Record<string, (() => void)[]> = {};
  addEventListener(t: string, f: () => void) {
    (this.l[t] ??= []).push(f);
  }
  fire(t: string) {
    for (const f of this.l[t] ?? []) f();
  }
  play() {
    return Promise.resolve();
  }
  pause() {}
  removeAttribute() {}
}
g.Audio = FakeAudio;
const ctx: any = {
  currentTime: 0,
  destination: {},
  createGain: () => ({ gain: { value: 1, setTargetAtTime() {}, cancelScheduledValues() {} }, connect: (x: any) => x }),
  createMediaElementSource: () => ({ connect: (x: any) => x }),
};

function session() {
  const events: string[] = [];
  const ev: any = new Proxy({}, { get: (_t, k) => (k === 'onEvent' ? (e: string) => events.push(e) : () => {}) });
  const s: any = new RecitationSession({ mushaf: { key: 'warsh', quran: [], surahs: [], diffs: {}, toHafs: {} }, getListenToken: () => Promise.reject(new Error('none')) } as any, ev);
  s.outCtx = ctx;
  s.ws = { readyState: 1, bufferedAmount: 0, send() {}, close() {} };
  s.ready = true;
  const play = () => {
    s.playMushaf('https://x/004.mp3', 300, 320, 'العيون الكوشي · سورة النساء 165', false);
    return s.mushafAudio as FakeAudio;
  };
  return { s, events, play };
}
const stops = (events: string[]) => events.filter((e) => e.startsWith('playback stopped'));

{
  const { events, play } = session();
  const el = play();
  el.currentTime = 320;
  el.ended = true;
  el.fire('ended');
  check('its end is logged, with where the file was', stops(events)[0] === 'playback stopped: end at 320.0 s', events);
}
{
  const { events, play } = session();
  const el = play();
  el.currentTime = 309.4;
  el.fire('pause'); // (the system paused it: the page hidden, another app's sound)
  check('a pause mid-clip is logged as a pause', stops(events)[0] === 'playback stopped: pause at 309.4 s', events);
}
{
  const { events, play } = session();
  const el = play();
  el.currentTime = 301;
  el.fire('error');
  check('an error is logged', stops(events)[0] === 'playback stopped: error at 301.0 s', events);
}
{
  const { s, events, play } = session();
  const el = play();
  el.currentTime = 305.25;
  s.stopMushaf(true); // the orb (App.tsx stopPlaying)
  check('his tap is logged', stops(events)[0] === 'playback stopped: tap at 305.3 s', events);
}
{
  const { s, events, play } = session();
  play();
  s.stoppedByWord('حسبك');
  check('his «حسبك» is logged', stops(events)[0]?.startsWith('playback stopped: his word'), events);
}
{
  const { s, events, play } = session();
  play();
  s.hold(true); // (the riwaya sheet opened)
  play();
  check('the hold, or another recording, is logged', stops(events).length >= 1 && /hold|another recording/.test(stops(events).join()), events);
}
{
  const { s, events } = session();
  s.stopMushaf(true);
  check('no recording playing: nothing logged', stops(events).length === 0, events);
}
console.log(fails ? `${fails} FAILED` : 'all OK');
process.exit(fails ? 1 : 0);
