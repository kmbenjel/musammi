// (b) «افتح» with no place known yet got silence (12-15 21:24 s1: the line «افتح», no `fath?` and no generation after
// it; he left at 9 s and started again. T1-sessions-1215 FAULTS #4, morning list 12-16 §5 item 3). The fath needs a
// place, and the prompt tells the teacher that the app plays it, so nobody said why nothing came. Now the teacher is
// told to say the app's fixed line (NO_PLACE_LINE), once for the stretch; with a place the fath is asked as before.
// Build: client/node_modules/.bin/esbuild test/fath_nowhere_1217.ts --bundle --platform=node --format=esm --outfile=/tmp/hw/fn.mjs
import { readFileSync } from 'node:fs';
import * as S from '../client/src/live/session';

const g = globalThis as any;
g.WebSocket = { OPEN: 1 };
g.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
g.requestAnimationFrame = () => 0;
g.fetch = async () => ({ ok: false, status: 404 });
const R = 'client/public/riwayat/warsh/';
const j = (f: string) => JSON.parse(readFileSync(R + f, 'utf8'));
const mushaf = { key: 'warsh', quran: j('quran.json') as any[], surahs: j('surahs.json'), diffs: j('diff.json'), toHafs: {} };
const LINE: string = (S as any).NO_PLACE_LINE ?? 'لم أحدّد موضعك بعد';

let fails = 0;
const check = (label: string, ok: boolean, info: unknown = '') => {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label}${ok ? '' : ' ' + JSON.stringify(info)}`);
  fails += +!ok;
};

function session(opts: { resume?: boolean | { s: number; a: number; w: number }; praying?: boolean } = {}) {
  const events: string[] = [];
  const ev: any = new Proxy({}, { get: (_t, k) => (k === 'onEvent' ? (e: string) => events.push(e) : () => {}) });
  const s: any = new S.RecitationSession({ mushaf, resume: opts.resume ? { riwaya: 'warsh', ...(opts.resume === true ? { s: 6, a: 19, w: 0 } : opts.resume), ago: 1 } : undefined } as any, ev);
  const notes: string[] = [];
  s.ws = { readyState: 1, bufferedAmount: 0, send: (x: string) => { const o = JSON.parse(x); if (o.realtimeInput?.text) notes.push(o.realtimeInput.text); }, close() {} };
  s.ready = true;
  s.stopped = false;
  s.lastActiveAt = Date.now();
  s.startTurnAudio = () => {};
  s.extendReference = () => {};
  s.prefetchFath = () => {};
  s.play = () => {};
  let fath = 0;
  s.playFath = () => fath++;
  s.outCtx = { currentTime: 100 };
  if (opts.resume) s.resume();
  s.praying = !!opts.praying;
  s.closing = true; // (the stretch was cut: its words come back while the turn is held)
  const say = (t: string) => s.handle({ serverContent: { inputTranscription: { text: t } } });
  return { s, events, notes, say, fath: () => fath };
}

// (RV17 F1) the line waits for the stretch to settle (its words come in pieces): checks look after NOWHERE_SETTLE_MS
const settle = () => new Promise((r) => setTimeout(r, 700));
// «افتح سورة …» before he is placed is a request to open a surah (the model's open_mushaf), not «افتح» with no place
for (const said of ['افتح سورة الملك', 'افتح سورة البقرة من الآية عشرة', 'افتح لي سورة يس']) {
  const { notes, say, events } = session();
  say(said);
  await settle();
  check(`RV17 F1: «${said}» at a cold start: no fixed line`, !notes.some((n) => n.includes(`«${LINE}»`)), events);
}
{
  // …nor when the request comes in pieces, «افتح» first
  const { notes, say, events } = session();
  say('افتح');
  say(' سورة الملك');
  await settle();
  check('RV17 F1: «افتح» + « سورة الملك» in two pieces: no fixed line', !notes.some((n) => n.includes(`«${LINE}»`)), events);
}
{
  // …nor when the rest comes as the next stretch, within NOWHERE_SETTLE_MS
  const { s, notes, say, events } = session();
  say('افتح');
  s.closing = false;
  s.stretchVoiced = 300; // (the turn reopened, and he speaks on)
  say('سورة الملك');
  await settle();
  check('RV17 F1: «افتح», then «سورة الملك» as the next stretch: no fixed line', !notes.some((n) => n.includes(`«${LINE}»`)), events);
}
{
  // a known place on an ayah's first word (at() = 0, nothing kept behind): no false «I have not found your place»
  const { s, notes, say, events } = session({ resume: { s: 67, a: 1, w: 0 } });
  check('resumed at 67:1 w0: at() is 0 but the place is known', s.tracker.at() === 0 && !!s.tracker.current(), s.tracker.at());
  say('افتح');
  await settle();
  check('RV17 F1: «افتح» at 67:1 w0: no fixed line', !notes.some((n) => n.includes(`«${LINE}»`)), events);
}
{
  // (RV17 F1) the line goes at the ack of the stretch's cut (ACTIVITY_END), not 600 ms later: late, it interrupted the
  // model's silent turn and was said only after his next stretch (live s1, 2 of 2 runs)
  const { s, notes, say } = session();
  say('افتح');
  s.handle({ voiceActivity: { type: 'ACTIVITY_END' } });
  await new Promise((r) => setTimeout(r, 20));
  check('RV17 F1: «افتح» then ACTIVITY_END: the line goes at once', notes.filter((n) => n.includes(`«${LINE}»`)).length === 1, notes);
  say(' سورة الملك'); // (words after the ack are another stretch's: too late to take it back)
  await settle();
  check('RV17 F1: …and once only', notes.filter((n) => n.includes(`«${LINE}»`)).length === 1, notes);
}
{
  const { s, notes, events, say } = session();
  check('cold start: no place known', !(s.tracker.at() > 0));
  say('افتح');
  await settle();
  const told = notes.filter((n) => n.includes(`«${LINE}»`));
  check('«افتح» with no place: the teacher is told to say the fixed line', told.length === 1, { notes, events });
  check('…a fixed line, said as it is and nothing else', told.length === 1 && /قل هذه الجملة وحدها كما هي، ثم اسكت/.test(told[0]), told);
  check('…and the event names it', events.some((e) => e === `fath asked with no place known: «${LINE}»`), events);
  say(' افتح');
  await settle();
  check('…once for the stretch (its words come in pieces)', notes.filter((n) => n.includes(`«${LINE}»`)).length === 1, notes);
}
{
  const { notes, say, fath } = session({ resume: true });
  say('افتح');
  check('with a place known: the fath is asked as before, no line', fath() === 1 && !notes.some((n) => n.includes(`«${LINE}»`)), { fath: fath(), notes });
}
{
  const { notes, say } = session();
  say('قل أي شيء أكبر شهادة قل الله شهيد بيني وبينكم وأوحي إلي هذا القرآن');
  await settle();
  check('recitation with no place: no line', !notes.some((n) => n.includes(`«${LINE}»`)), notes);
}
{
  const { notes, say } = session({ praying: true });
  say('افتح');
  await settle();
  check('in salat: no line', !notes.some((n) => n.includes(`«${LINE}»`)), notes);
}
console.log(fails ? `${fails} FAILED` : 'all OK');
process.exit(fails ? 1 : 0);
