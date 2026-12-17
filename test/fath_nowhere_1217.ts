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

function session(opts: { resume?: boolean; praying?: boolean } = {}) {
  const events: string[] = [];
  const ev: any = new Proxy({}, { get: (_t, k) => (k === 'onEvent' ? (e: string) => events.push(e) : () => {}) });
  const s: any = new S.RecitationSession({ mushaf, resume: opts.resume ? { riwaya: 'warsh', s: 6, a: 19, w: 0, ago: 1 } : undefined } as any, ev);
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

{
  const { s, notes, events, say } = session();
  check('cold start: no place known', !(s.tracker.at() > 0));
  say('افتح');
  const told = notes.filter((n) => n.includes(`«${LINE}»`));
  check('«افتح» with no place: the teacher is told to say the fixed line', told.length === 1, { notes, events });
  check('…a fixed line, said as it is and nothing else', told.length === 1 && /قل هذه الجملة وحدها كما هي، ثم اسكت/.test(told[0]), told);
  check('…and the event names it', events.some((e) => e === `fath asked with no place known: «${LINE}»`), events);
  say(' افتح');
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
  check('recitation with no place: no line', !notes.some((n) => n.includes(`«${LINE}»`)), notes);
}
{
  const { notes, say } = session({ praying: true });
  say('افتح');
  check('in salat: no line', !notes.some((n) => n.includes(`«${LINE}»`)), notes);
}
console.log(fails ? `${fails} FAILED` : 'all OK');
process.exit(fails ? 1 : 0);
