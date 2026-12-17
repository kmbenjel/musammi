// The turnComplete that trails a generation's end (session.ts staleTurnEnd, W17 12-05, from W6's audit §3 and its
// probe4.ts). The server ends a generation with generationComplete, then turnComplete; the turn reopens on the first.
// When he stopped while the turn was closed, the cut owed falls on the first mic frame after the reopen, and the
// turnComplete, 20 ms later, reopened the turn again before the model had answered that stretch: Google then wrote
// nothing of what he read next (his 12-05 03:21 session, 20 s: «وكفى بالله شهيدا» never written, a false «أعِد» at 30 s).
// Cases 11-14: the four orders Codex found in the first version (W17b: every generation known by the turn it began in).
// Drives the real RecitationSession (onMic, handle) on a virtual clock; no network.
// Build: client/node_modules/.bin/esbuild test/turn_end.ts --bundle --platform=node --format=esm --outfile=/tmp/hw/turn_end.mjs
// Run:   node /tmp/hw/turn_end.mjs   (from the repo root; exit 1 on a failure)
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
// (these cases are the orders of the 1.5 s timer and the answers' ends; their stretches are read right, which
// SPEED.earlyReopen reopens at once on Google's ACTIVITY_END: off here, early_reopen.ts has its cases)
SPEED.earlyReopen = false;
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

function session() {
  const events: string[] = [], sent: string[] = [], teacher: string[] = [];
  const ev: any = new Proxy(
    { onEvent: (e: string) => events.push(e), onTeacher: (t: string) => teacher.push(t) },
    { get: (t: any, k) => t[k] ?? (() => {}) },
  );
  const s: any = new RecitationSession({ mushaf, resume: { riwaya: 'warsh', s: 4, a: 165, w: 0, ago: 1 } } as any, ev);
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
const STALE = 'turn end of the answer before this cut';

{
  // 1. his 12-05 03:21 session at 20 s: he reads on and stops while the turn is closed; generationComplete reopens,
  //    the owed cut closes, the trailing turnComplete must not reopen
  const { s, events, mic, reads, srv, heard, says, out, wait } = session();
  reads(30);
  check('1. a stretch, then its cut', /^audio×\d+ end$/.test(out()) && s.closing, { closing: s.closing });
  heard('لكن الله يشهد بما أنزل إليك ');
  reads(15); // the second stretch, held: its cut is owed
  const held = s.held.length;
  check('1. he reads on and stops while the turn is closed: held, the cut owed', out() === '' && s.cutOwed && held >= 15, { held, owed: s.cutOwed });
  says('<no speech>');
  srv({ generationComplete: true });
  const a = out();
  check('1. generationComplete: the turn opens, the held stretch goes out', a === `start audio×${held}` && !s.closing, a);
  mic(quiet, 1); // (he is still in his pause)
  const b = out();
  check('1. the next mic frame: the owed cut closes the held stretch', b === 'audio end' && s.closing, b);
  srv({ interrupted: true });
  srv({ turnComplete: true });
  const c = out();
  check('1. the first answer\'s turnComplete, 20 ms later: no activityStart', c === '' && s.closing, { sent: c, closing: s.closing });
  check('1. …and the session\'s events say so', events.some((e) => e.startsWith(STALE)), events.slice(-3));
  mic(loud, 12); // «وكفى بالله شهيدا», held while the model answers the second stretch
  check('1. his next words are held meanwhile', out() === '' && s.held.length === 12, { held: s.held.length });
  heard('أنزله بعلمه والملائكة ');
  says('<no speech>');
  srv({ generationComplete: true });
  const d = out();
  check('1. the second stretch\'s own answer opens the turn: his next words go out after the activityStart', d === 'start audio×12' && !s.closing, d);
  srv({ turnComplete: true });
  mic(loud, 8);
  const e = out();
  check('1. …and its turnComplete changes nothing: the stretch goes on', e === 'audio×8' && !s.closing, e);
  reads(0);
  const f = out();
  check('1. …to its own cut', /^audio×\d+ end$/.test(f) && s.closing, f);
}
{
  // 2. the usual end of a generation, no cut between its two messages: as before (one start, the turn open)
  const { s, events, mic, reads, srv, heard, says, out, wait } = session();
  reads(20);
  out();
  heard('لكن الله يشهد بما أنزل إليك ');
  wait(600);
  says('<no speech>');
  srv({ generationComplete: true });
  srv({ interrupted: true });
  srv({ turnComplete: true });
  const a = out();
  check('2. generationComplete then turnComplete with no cut between: one activityStart', a === 'start' && !s.closing, a);
  check('2. …and nothing called stale', !events.some((e) => e.startsWith(STALE)));
  reads(20);
  const b = out();
  check('2. the next stretch and its cut', /^audio×\d+ end$/.test(b) && s.closing, b);
  wait(600);
  srv({ generationComplete: true, turnComplete: true });
  check('2. both in one message: the turn opens', out() === 'start' && !s.closing);
  reads(20);
  out();
  mic(loud, 10); // he reads on, the turn closed (no stop: no cut owed)
  srv({ generationComplete: true });
  const c = out();
  mic(loud, 1);
  srv({ turnComplete: true });
  mic(loud, 5);
  const d = out();
  check('2. he is reading when the answer ends: his words go out, the turnComplete changes nothing', c === 'start audio×10' && d === 'audio×6' && !s.closing, [c, d]);
}
{
  // 3. a «أعِد» is played at its generationComplete, whatever follows: never later than before
  const { s, teacher, mic, reads, srv, heard, says, out, wait } = session();
  reads(30);
  out();
  heard('لكن الله يشهد بما أنزل إليك ');
  reads(15);
  s.whyMute = () => '';
  says('أعِد');
  const voiced = s.voiced || s.wordPlayed;
  srv({ generationComplete: true });
  check('3. the «أعِد» of the first answer is played as it comes, before its generationComplete', !!voiced && teacher.some((t) => /أع/.test(t)), { voiced, teacher });
  mic(quiet, 1);
  srv({ interrupted: true });
  srv({ turnComplete: true });
  const a = out();
  check('3. …and its turnComplete after the owed cut opens nothing', a.endsWith('end') && s.closing, a);
  check('3. …nor says anything twice', teacher.length === 1, teacher);
}
{
  // 4. the turn reopened by the 5 s timer while the answer is still on its way: that answer is cut short by the
  //    activityStart («interrupted», then turnComplete, no generationComplete), before or after the owed cut
  for (const order of ['interrupted before the cut', 'interrupted after the cut']) {
    const { s, events, mic, reads, srv, heard, out } = session();
    reads(30);
    out();
    heard('لكن الله يشهد بما أنزل إليك ');
    reads(30);
    check(`4. (${order}) held, the cut owed`, s.closing && s.cutOwed && out() === '');
    for (let i = 0; i < 400 && s.closing; i++) advance(10); // the cut's 5 s timer, between two mic frames
    const a = out();
    check(`4. (${order}) the 5 s timer opens the turn`, a.startsWith('start audio×') && !s.closing, a);
    if (order === 'interrupted before the cut') srv({ interrupted: true });
    advance(10);
    s.onMic(quiet.slice());
    const b = out();
    check(`4. (${order}) the owed cut`, b === 'audio end' && s.closing, b);
    if (order === 'interrupted after the cut') srv({ interrupted: true });
    srv({ turnComplete: true });
    const c = out();
    check(`4. (${order}) the interrupted answer's turnComplete: no activityStart`, c === '' && s.closing && events.some((e) => e.startsWith(STALE)), c);
  }
}
{
  // 5. an answer that ends while he is reciting (the turn open), his cut 300 ms later, its turnComplete after the cut
  const { s, events, mic, reads, srv, heard, says, out, wait } = session();
  reads(20);
  out();
  heard('لكن الله يشهد بما أنزل إليك ');
  advance(5000); // no answer: the timer opens the turn
  const a0 = out();
  check('5. no answer in 5 s: the timer opens the turn', a0.startsWith('start') && !s.closing, a0);
  mic(loud, 20);
  says('<no speech>');
  srv({ generationComplete: true }); // the late answer, the turn open
  reads(0);
  const a = out();
  check('5. a late answer while he recites, then his cut', /^audio×\d+ end$/.test(a) && s.closing, a);
  srv({ turnComplete: true });
  check('5. that answer\'s turnComplete after the cut: no activityStart', out() === '' && s.closing && events.some((e) => e.startsWith(STALE)));
  wait(600);
  says('<no speech>');
  srv({ generationComplete: true });
  check('5. the cut stretch\'s own answer opens the turn', out() === 'start' && !s.closing);
}
{
  // 6. the net under it: no answer comes for the stretch behind a stale turnComplete → the cut's 5 s timer opens the
  //    turn, as after any cut left unanswered
  const { s, mic, reads, srv, heard, says, out, wait } = session();
  reads(30);
  out();
  heard('لكن الله يشهد بما أنزل إليك ');
  reads(15);
  says('<no speech>');
  srv({ generationComplete: true });
  mic(quiet, 1);
  srv({ turnComplete: true });
  check('6. stale turnComplete: closed', out().endsWith('end') && s.closing);
  mic(loud, 48);
  check('6. …still closed 4.8 s on', out() === '' && s.closing);
  mic(loud, 3);
  const a = out();
  check('6. …and opened by the cut\'s 5 s timer, his words going out', a.startsWith('start audio×') && !s.closing, a);
}
{
  // 7. a turnComplete alone that ends the answer to this cut (no generationComplete seen, nothing interrupted)
  const { s, reads, srv, heard, says, out, wait } = session();
  reads(20);
  out();
  heard('السلام عليكم ');
  wait(600);
  says('وعليكم السلام');
  srv({ turnComplete: true });
  const a = out();
  check('7. a turnComplete alone that ends the answer to this cut opens the turn', a.startsWith('start') && !s.closing, a);
}
{
  // 8. an answer cut short by the timer's reopen after it began to speak: its «أعِد» was played, its end is handled
  //    (what it said, the facts of the «أعِد»), the turn stays closed, and the next answer is judged afresh
  const { s, events, teacher, mic, reads, srv, heard, says, out, wait } = session();
  reads(30);
  out();
  heard('لكن الله يشهد بما أنزل إليك ');
  reads(30);
  s.whyMute = () => '';
  says('أعِد'); // the late answer begins…
  for (let i = 0; i < 400 && s.closing; i++) advance(10); // …the cut's 5 s timer opens the turn
  srv({ interrupted: true });
  advance(10);
  s.onMic(quiet.slice());
  const a = out();
  srv({ turnComplete: true });
  const b = out();
  check('8. an answer cut short after its «أعِد»: the turn stays closed behind the owed cut', a.endsWith('end') && b === '' && s.closing && events.some((e) => e.startsWith(STALE)), [a, b]);
  check('8. …its end is handled: said once, nothing of it left for the next answer', teacher.length === 1 && !s.voiced && !s.muted && s.teacher === '' && events.some((e) => /^gen heard=\d+ said=4/.test(e)), { teacher, voiced: s.voiced, muted: s.muted, ev: events.slice(-3) });
  s.whyMute = () => 'breath';
  wait(600);
  says('أعِد');
  srv({ generationComplete: true });
  check('8. …and the next answer is judged on its own (muted here), then opens the turn', teacher.length === 1 && events.some((e) => e.startsWith('muted (breath)')) && out().startsWith('start') && !s.closing, events.slice(-3));
}
{
  // 9. a «أعِد» that waits for the second ear while he recites on (the turn open): its end, taken up after his next
  //    cut, opens nothing
  const { s, events, mic, reads, srv, heard, says, out, wait } = session();
  reads(20);
  out();
  heard('لكن الله يشهد بما أنزل إليك ');
  advance(5000);
  out();
  mic(loud, 20);
  s.whyMute = () => '';
  says('أعِد');
  s.earWait = { timer: 0, ended: [], at: Date.now() }; // (as when the ear's words of the stretch are a moment away)
  srv({ generationComplete: true });
  check('9. the answer\'s end waits for the second ear', s.earWait?.ended.length === 1);
  reads(0);
  const a = out();
  srv({ turnComplete: true });
  check('9. his cut, then that answer\'s turnComplete: dropped', /^audio×\d+ end$/.test(a) && out() === '' && s.closing && s.earWait?.ended.length === 1, a);
  s.earMute = () => 'second ear: followed';
  s.earDecide();
  const b = out();
  check('9. the «أعِد» decided after the cut: its end handled, no activityStart', b === '' && s.closing && events.some((e) => e.startsWith('muted (second ear')), { sent: b, ev: events.slice(-4) });
  wait(600);
  says('<no speech>');
  srv({ generationComplete: true });
  check('9. the cut stretch\'s own answer opens the turn', out() === 'start' && !s.closing);
}
{
  // 10. a note sent with the turn closed cuts this cut's own answer short (it had begun, or the cut is old enough for
  //     one): that turnComplete is this cut's, the turn opens as before
  for (const begun of [true, false]) {
    const { s, events, reads, srv, heard, says, out, wait } = session();
    reads(20);
    out();
    heard('السلام عليكم ');
    wait(900);
    if (begun) says('وعليكم');
    s.send({ realtimeInput: { text: '(ملاحظة آلية من التطبيق: …)' } });
    out();
    srv({ interrupted: true });
    srv({ turnComplete: true });
    const a = out();
    check(`10. an answer to this cut (${begun ? 'begun' : 'not yet heard'}) interrupted by a note: its turnComplete opens the turn`, a.startsWith('start') && !s.closing && !events.some((e) => e.startsWith(STALE)), a);
  }
}

// ── the four orders Codex found in the first version (C3-codex-w17.md), each reopening before the cut stretch's answer ──
{
  // 11. (Codex 1) no output for 1.5 s: the silence timer opens the turn, the owed cut closes the next stretch, and the
  //     first answer's generationComplete, already on its way, arrives: it is not this stretch's
  const { s, events, mic, srv, heard, says, out, wait } = session();
  mic(loud, 20);
  mic(quiet, 5);
  out();
  heard('لكن الله يشهد بما أنزل إليك ');
  s.handle({ voiceActivity: { type: 'ACTIVITY_END' } }); // (the server heard his activity end: 1.5 s of no output opens the turn)
  mic(loud, 8);
  mic(quiet, 5); // he read on and stopped, the turn closed: the cut is owed
  check('11. held, the cut owed', s.closing && s.cutOwed && out() === '');
  for (let i = 0; i < 100 && s.closing; i++) advance(10);
  const a = out();
  advance(10);
  s.onMic(quiet.slice());
  const b = out();
  check('11. the 1.5 s timer opens the turn, the owed cut closes the held stretch', a.startsWith('start audio×') && b === 'audio end' && s.closing, [a, b]);
  advance(20);
  srv({ generationComplete: true }); // the first stretch's answer, with no output before it
  const c = out();
  check('11. the first answer\'s generationComplete, 30 ms after that cut: no activityStart', c === '' && s.closing && events.some((e) => e.startsWith(STALE)), c);
  srv({ interrupted: true });
  srv({ turnComplete: true });
  check('11. …nor on its turnComplete', out() === '' && s.closing);
  wait(700);
  says('<no speech>');
  srv({ generationComplete: true });
  check('11. the cut stretch\'s own answer opens the turn', out().startsWith('start') && !s.closing);
}
{
  // 11b. the same with the first answer's output heard while he was reciting (the turn open), its end well after his cut
  const { s, events, mic, reads, srv, heard, says, out, wait } = session();
  reads(20);
  out();
  heard('لكن الله يشهد بما أنزل إليك ');
  advance(5000); // no answer: the timer opens the turn
  out();
  mic(loud, 10);
  says('<no speech>'); // the late answer begins…
  reads(5); // …he stops
  const a = out();
  wait(450);
  srv({ generationComplete: true }); // …and it ends 450 ms after his cut
  const b = out();
  check('11b. an answer begun before his cut ends after it: no activityStart', /^audio×\d+ end$/.test(a) && b === '' && s.closing && events.some((e) => e.startsWith(STALE)), [a, b]);
  srv({ turnComplete: true });
  wait(300);
  says('<no speech>');
  srv({ generationComplete: true });
  check('11b. the cut stretch\'s own answer opens the turn', out().startsWith('start') && !s.closing);
}
{
  // 12. (Codex 2) the timer's activityStart cuts the first answer short; the owed cut; a note goes out with the turn
  //     closed; then that answer's «interrupted» and turnComplete arrive: they are not this stretch's, note or no note
  const { s, events, reads, srv, heard, out } = session();
  reads(30);
  out();
  heard('لكن الله يشهد بما أنزل إليك ');
  reads(30);
  for (let i = 0; i < 400 && s.closing; i++) advance(10); // the cut's 5 s timer
  advance(10);
  s.onMic(quiet.slice()); // the owed cut
  const a = out();
  s.send({ realtimeInput: { text: '(ملاحظة آلية من التطبيق: …)' } });
  out();
  advance(20);
  srv({ interrupted: true });
  srv({ turnComplete: true });
  const b = out();
  check('12. the old answer\'s «interrupted» and turnComplete after a note sent since the cut: no activityStart', a.endsWith('end') && b === '' && s.closing && events.some((e) => e.startsWith(STALE)), [a, b]);
}
{
  // 13. (Codex 3) a «أعِد» of the first answer waits for the second ear; the timer's activityStart cuts that answer short;
  //     the owed cut; its turnComplete arrives during the wait and is kept; taken up when the «أعِد» is decided, it
  //     must still open nothing
  const { s, events, reads, srv, heard, says, out } = session();
  reads(30);
  out();
  heard('لكن الله يشهد بما أنزل إليك ');
  reads(30);
  s.earWait = { timer: 0, ended: [], at: Date.now() }; // (the ear's words of the stretch are a moment away)
  says('أعِد');
  for (let i = 0; i < 400 && s.closing; i++) advance(10); // the cut's 5 s timer opens the turn
  srv({ interrupted: true });
  advance(10);
  s.onMic(quiet.slice()); // the owed cut
  const a = out();
  srv({ turnComplete: true });
  check('13. the answer\'s turnComplete waits for the second ear, the turn closed', a.endsWith('end') && out() === '' && s.closing && s.earWait?.ended.length === 1, a);
  s.earMute = () => 'second ear: followed';
  s.earDecide();
  const b = out();
  check('13. the «أعِد» decided: its end handled, still no activityStart', b === '' && s.closing && events.some((e) => e.startsWith('muted (second ear')) && s.teacher === '', { sent: b, ev: events.slice(-4) });
}
{
  // 14. (Codex 4) the first answer's generationComplete waits for the second ear; a timer opens the turn, he reads and
  //     is cut; that answer's turnComplete arrives (dropped); the «أعِد» is decided and its generationComplete taken up
  //     (no reopen); then the cut stretch's own answer, cut short by a note, ends with turnComplete alone: it must open
  const { s, events, mic, reads, srv, heard, says, out, wait } = session();
  reads(30);
  out();
  heard('لكن الله يشهد بما أنزل إليك ');
  wait(600);
  s.earWait = { timer: 0, ended: [], at: Date.now() };
  says('أعِد');
  srv({ generationComplete: true });
  check('14. the first answer\'s generationComplete waits for the second ear', s.earWait?.ended.length === 1 && s.closing);
  for (let i = 0; i < 500 && s.closing; i++) advance(10); // the cut's 5 s timer opens the turn
  out();
  mic(loud, 10);
  reads(0);
  const a = out();
  srv({ turnComplete: true });
  check('14. he is cut; the first answer\'s turnComplete: dropped', /^audio×\d+ end$/.test(a) && out() === '' && s.closing && s.earWait?.ended.length === 1, a);
  s.earMute = () => 'second ear: followed';
  s.earDecide();
  check('14. the «أعِد» decided, its generationComplete taken up: no activityStart', out() === '' && s.closing);
  wait(700);
  s.whyMute = () => '';
  says('نعم'); // the cut stretch's own answer begins…
  s.send({ realtimeInput: { text: '(ملاحظة آلية من التطبيق: …)' } }); // …a note cuts it short
  out();
  srv({ interrupted: true });
  srv({ turnComplete: true });
  const b = out();
  check('14. the cut stretch\'s own answer, cut short by a note: its turnComplete opens the turn', b.startsWith('start') && !s.closing, { sent: b, ev: events.slice(-3) });
}

// ── after the second Opus review ──
{
  // 15. a slow link (the «interrupted» of each activityStart comes 300 ms after it): the old answer's end, on its way,
  //     arrives 350 ms after the owed cut and is still not that stretch's; an answer 800 ms after a cut is its own
  const { s, events, mic, reads, srv, heard, says, out, wait } = session();
  for (let k = 0; k < 2; k++) {
    reads(20);
    heard('لكن الله يشهد بما أنزل إليك ');
    wait(800);
    says('<no speech>');
    srv({ generationComplete: true });
    wait(300);
    srv({ interrupted: true });
    srv({ turnComplete: true });
  }
  check('15. two turns on a slow link: each answer 800 ms after its cut opened the turn', !s.closing && !events.some((e) => e.startsWith(STALE)), events.slice(-3));
  reads(20);
  out();
  heard('لكن الله يشهد بما أنزل إليك ');
  s.handle({ voiceActivity: { type: 'ACTIVITY_END' } });
  mic(loud, 8);
  mic(quiet, 5);
  for (let i = 0; i < 100 && s.closing; i++) advance(10); // the 1.5 s timer opens the turn
  advance(10);
  s.onMic(quiet.slice()); // the owed cut
  const a = out();
  wait(350);
  srv({ generationComplete: true }); // the first answer's end, a round trip late
  srv({ interrupted: true });
  srv({ turnComplete: true });
  const b = out();
  check('15. the old answer\'s end 350 ms after the owed cut, on a 300 ms link: no activityStart', a.endsWith('end') && b === '' && s.closing && events.some((e) => e.startsWith(STALE)), [a, b]);
  wait(450);
  says('<no speech>');
  srv({ generationComplete: true });
  check('15. the cut stretch\'s own answer, 800 ms after its cut, opens the turn', out().startsWith('start') && !s.closing);
}
{
  // 16. an «interrupted» whose turnComplete never comes: the next answer is its own generation, and opens its turn
  const { s, mic, reads, srv, heard, says, out, wait } = session();
  reads(20);
  out();
  heard('لكن الله يشهد بما أنزل إليك ');
  advance(5000); // no answer: the timer opens the turn
  srv({ interrupted: true }); // …and nothing after it
  mic(loud, 10);
  reads(0);
  out();
  wait(700);
  says('<no speech>');
  srv({ generationComplete: true });
  const a = out();
  check('16. after an «interrupted» left without its turnComplete, the next cut\'s answer opens the turn', a.startsWith('start') && !s.closing, a);
}
{
  // 17. an answer that never ended (no generationComplete, no turnComplete): output more than 3 s later is a new
  //     generation's, and its end opens the turn it answers
  const { s, mic, reads, srv, heard, says, out, wait } = session();
  reads(20);
  out();
  heard('لكن الله يشهد بما أنزل إليك ');
  wait(700);
  says('<no speech>'); // an answer begins and never ends
  advance(5000); // the cut's timer opens the turn
  mic(loud, 10);
  reads(0);
  out();
  wait(700);
  says('<no speech>');
  srv({ generationComplete: true });
  const a = out();
  check('17. after an answer that never ended, the next cut\'s answer opens the turn', a.startsWith('start') && !s.closing, a);
}

// ── X4 12-06: the old answer's end later than 300 ms + the round trip after the cut ──
// The window (MIN_ANSWER_MS + the smallest of the last four round trips) holds on a steady link. On his phone the link
// can slow for a moment: the «interrupted» that the reopen's activityStart brings then lands after the owed cut by more
// than the window, and was taken for the new stretch's answer (its turnComplete reopened the turn before that answer).
// An «interrupted» with the turn closed and nothing but his voice sent since the cut can only be the reopen's.
function spike(late: number, oldSaid: boolean, note: boolean) {
  const { s, events, teacher, mic, reads, srv, heard, says, out, wait } = session();
  for (let k = 0; k < 2; k++) {
    // two turns on a fast link: the window is 300 ms + 20 ms
    reads(20);
    heard('لكن الله يشهد بما أنزل إليك ');
    wait(800);
    says('<no speech>');
    srv({ generationComplete: true });
    wait(20);
    srv({ interrupted: true });
    srv({ turnComplete: true });
  }
  reads(20);
  out();
  heard('لكن الله يشهد بما أنزل إليك ');
  s.handle({ voiceActivity: { type: 'ACTIVITY_END' } });
  mic(loud, 8);
  mic(quiet, 5); // he read on and stopped, the turn closed: the cut is owed
  for (let i = 0; i < 100 && s.closing; i++) advance(10); // the model silent 1.5 s: the timer opens the turn
  advance(10);
  s.onMic(quiet.slice()); // the owed cut
  const a = out();
  if (note) s.send({ realtimeInput: { text: '(ملاحظة آلية من التطبيق: …)' } });
  out();
  wait(late); // the link slows: the answer the activityStart cut short says so this late
  s.whyMute = () => '';
  if (oldSaid) says('أحسنت');
  srv({ interrupted: true });
  srv({ turnComplete: true });
  const b = out();
  return { s, events, teacher, a, b, srv, says, out, wait };
}
{
  // 18. the old answer, silent, cut short by the timer's reopen: its «interrupted» 700 ms after the owed cut
  const { s, events, a, b, srv, says, out, wait } = spike(700, false, false);
  check('18. a silent old answer\'s «interrupted» 700 ms after the owed cut (window 320 ms): no activityStart', a.endsWith('end') && b === '' && s.closing && events.some((e) => e.startsWith(STALE)), [a, b]);
  wait(300);
  says('<no speech>');
  srv({ generationComplete: true });
  check('18. the cut stretch\'s own answer opens the turn at once', out().startsWith('start') && !s.closing);
}
{
  // 18b. the same with the old answer's words arriving late too: played as they come, its end opens nothing
  const { s, teacher, a, b, srv, says, out, wait } = spike(700, true, false);
  check('18b. an old answer that spoke, cut short, 700 ms late: no activityStart', a.endsWith('end') && b === '' && s.closing, [a, b]);
  check('18b. …and what it said was played', teacher.some((t) => /أحسنت/.test(t)), teacher);
  wait(300);
  says('<no speech>');
  srv({ generationComplete: true });
  check('18b. the cut stretch\'s own answer opens the turn at once', out().startsWith('start') && !s.closing);
}
{
  // 18c. a note went out since the cut: an «interrupted» may be the note's doing on this stretch's answer: as before
  const { s, b } = spike(700, false, true);
  check('18c. a note sent since the cut: the «interrupted» and turnComplete open the turn as before', b.startsWith('start') && !s.closing, b);
}
{
  // 18d. the common case, untouched: the stretch's own answer 700 ms after the cut opens the turn on its generationComplete
  const { s, reads, srv, heard, says, out, wait } = session();
  reads(20);
  out();
  heard('لكن الله يشهد بما أنزل إليك ');
  wait(700);
  says('<no speech>');
  srv({ generationComplete: true });
  check('18d. an answer 700 ms after its cut: the turn opens on its generationComplete', out() === 'start' && !s.closing);
}

console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
