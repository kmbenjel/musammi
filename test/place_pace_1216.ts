// PLACE16, 2026-12-16: a first place is not taken from words his voice had no time for; the fath's «(not prefetched)».
// His 12-15 21:25:09 session (Warsh, no saved place, index-WLSkjuCo): he said «لكن الله يشهد بما أنزل إليك» (4:165), six
// words in 4.0 s (3.4-7.4 s of the recording, RMS 0.1-0.4, after 2.5 s of room at 0.005-0.03). Google's live transcript
// wrote for it «قل أي شيء أكبر شهادة قل الله شهيد بيني وبينكم وأوحي إلي هذا القرآن لأنذركم به ومن بلغ.», eighteen words
// of 6:20, an ayah it knows; the app placed him at 6:20 at 9 s, showed the words green, and his «افتح» at 14 s played
// 6:20's «أئنكم لتشهدون…» over him. 26 s later he said the same six words again, written right, and was placed at 4:165.
// Here: the same timing on the mic (the room first, as loud as it was: the segmenter takes part of it for voice), the
// transcript as it was written, through the real session.
// Also fath.ts ready(): a fath begun inside the prefetched ayah was logged «(not prefetched)» while play() took the
// ayah's piece (the same session, 14 s: 6:20 from its 18th word).
// Build: client/node_modules/.bin/esbuild test/place_pace_1216.ts --bundle --platform=node --format=esm --outfile=/tmp/hw/pp.mjs
// Run:   node /tmp/hw/pp.mjs   (from the repo root; exit 1 on a failure)
import { readFileSync } from 'node:fs';
import { RecitationSession } from '../client/src/live/session';
import { FathPlayer } from '../client/src/live/fath';
import { loudSpan } from '../client/src/live/pauses';
(globalThis as any).WebSocket = { OPEN: 1 };
const R = 'client/public/riwayat/';
const load = (k: string, f: string) => JSON.parse(readFileSync(`${R}${k}/${f}`, 'utf8'));
const mushaf = { key: 'warsh', quran: load('warsh', 'quran.json'), surahs: load('warsh', 'surahs.json'), diffs: load('warsh', 'diff.json'), toHafs: load('warsh', 'to_hafs.json') };

let fails = 0;
const check = (label: string, ok: boolean, info: unknown = '') => {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label} ${ok ? '' : JSON.stringify(info)}`);
  fails += +!ok;
};
const tick = () => new Promise((r) => setTimeout(r, 0));
let now = 1_000_000;
Date.now = () => now;

const MADE_UP = 'قل أي شيء أكبر شهادة قل الله شهيد بيني وبينكم وأوحي إلي هذا القرآن لأنذركم به ومن بلغ.'; // (the session's own line)
const HIS = 'لكن الله يشهد بما أنزل إليك';
// the recording's level, a tenth of a second each, up to his first word (the room, the phone in his hand)
const ROOM = [0, 0, 0, 0.002, 0.006, 0.004, 0.004, 0.009, 0.025, 0.006, 0.002, 0.001, 0.001, 0.02, 0.013, 0.009, 0.006, 0.01, 0.016, 0.024, 0.018, 0.009, 0.032, 0.01, 0.011, 0.03, 0.018, 0.013, 0.01];

/** A session with no saved place, the mic's frames by their level (RMS). */
function session() {
  const events: string[] = [], notes: string[] = [];
  const ev: any = new Proxy({}, { get: (_t, k) => (k === 'onEvent' ? (e: string) => events.push(e) : () => {}) });
  const s: any = new RecitationSession({ mushaf, fromHafs: async () => null } as any, ev);
  s.ws = { readyState: 1, bufferedAmount: 0, send(m: string) { const t = JSON.parse(m)?.realtimeInput?.text; if (t) notes.push(t); }, close() {} };
  s.ready = true;
  s.lastActiveAt = Date.now();
  s.startTurnAudio = () => {};
  s.extendReference = () => {};
  s.prefetchFath = () => {};
  s.play = () => {};
  s.sayWord = () => true;
  s.outCtx = { currentTime: 100 };
  s.noteOnReopen = '';
  s.closing = false;
  const frame = (rms: number) => {
    now += 100;
    s.closing = false;
    s.onMic(new Float32Array(1600).map((_, i) => rms * Math.SQRT2 * Math.sin(i / 3)));
  };
  /** `sec` of his voice at `rms`, then quiet until the session cuts the stretch. */
  const say = (sec: number, rms = 0.25) => {
    const c0 = events.filter((e) => e.startsWith('cut ')).length;
    for (let i = 0; i < sec * 10; i++) frame(rms * (i % 7 === 3 ? 0.5 : 1));
    for (let i = 0; i < 80 && events.filter((e) => e.startsWith('cut ')).length === c0; i++) frame(0.001);
    return events.filter((e) => e.startsWith('cut ')).length > c0;
  };
  const write = async (text: string) => {
    now += 300;
    s.handle({ serverContent: { inputTranscription: { text } } });
    await tick();
  };
  const end = async () => {
    s.handle({ serverContent: { generationComplete: true } });
    s.handle({ serverContent: { turnComplete: true } });
    await tick();
  };
  const cur = () => { const c = s.tracker.current(); return c ? `${c.s}:${c.a}` : ''; };
  const of = (re: RegExp) => events.filter((e) => re.test(e));
  return { s, events, notes, frame, say, write, end, cur, of };
}

// ── 1. the session itself: eighteen words written for 4.0 s of his voice ────────────────────────────────────────────
{
  const x = session();
  for (const v of ROOM) x.frame(v);
  const cut = x.say(4.0);
  await x.write(MADE_UP);
  check('1a eighteen words of 6:20 written for the 4.0 s of his six words: no place is taken from them', cut && x.cur() === '' && !x.of(/^placed/).length && x.s.tracker.at() === 0, { cut, cur: x.cur(), ev: x.of(/^placed|written for/) });
  check('1b …and the events say why, with the words and the seconds', x.of(/^18 words written for (3\.[89]|4\.[01]) s of his voice/).length === 1, x.of(/written for/));
  check('1c …no reference text of 6:20 goes to the teacher', !x.notes.some((n) => /الأنع|يقرأ الآن/.test(n)), x.notes.map((n) => n.slice(0, 60)));
  await x.end();
  // his «افتح» (14 s): with no place there is none to give a fath from (as before any place: the session's own rule)
  x.say(1.2, 0.07);
  await x.write('افتح');
  await x.end();
  check('1d his «افتح» then: no fath of 6:20 (he has no place)', !x.of(/^fath(?! asked with no place known)/).length && x.cur() === '', x.of(/^fath/));
  // (FAULTS17 b) …and no silence either: the teacher is told to say the app's fixed line (fath_nowhere_1217.ts), once
  // the stretch has had NOWHERE_SETTLE_MS for its other words (RV17 F1; a real timer: Date.now is the test's)
  await new Promise((r) => setTimeout(r, 700));
  check('1d …the teacher is told why: «لم أحدّد موضعك بعد»', x.of(/^fath asked with no place known: «لم أحدّد موضعك بعد»$/).length === 1, x.of(/^fath/));
  // …and the words he says next, written right, place him: the made-up ones are forgotten
  x.say(4.3);
  await x.write(HIS);
  check('1e the same six words said again and written right: placed at 4:165 at once', x.cur() === '4:165' && x.of(/^placed/).join() === 'placed 4:165', { cur: x.cur(), ev: x.of(/^placed|written for|his words/) });
}

// ── 2. the next session (21:25:34): the same voice, the transcript right: placed as before ─────────────────────────
{
  const x = session();
  for (const v of ROOM) x.frame(v);
  x.say(4.3);
  await x.write(HIS);
  check('2 six words for 4.3 s of voice: placed at 4:165 from them, nothing asked', x.cur() === '4:165' && !x.of(/written for/).length, { cur: x.cur(), ev: x.of(/^placed|written for/) });
}

// ── 3. the ayah really recited, at his pace and at a fast reciter's: placed ─────────────────────────────────────────
for (const [sec, what] of [[13, 'his pace (1.4 words a second)'], [6.5, 'a fast reading (2.8 words a second: faster than his fastest stretch in the 260 replayed runs, 2.7)']] as const) {
  const x = session();
  for (const v of ROOM) x.frame(v);
  x.say(sec);
  await x.write(MADE_UP);
  check(`3 6:20's eighteen words said in ${sec} s, ${what}: placed at 6:20`, x.cur() === '6:20' && !x.of(/written for/).length, { cur: x.cur(), ev: x.of(/^placed|written for/) });
}

// ── 4. what the guard cannot measure, it leaves alone ───────────────────────────────────────────────────────────────
{
  // a quiet voice (his Fajr and late-night sessions, RMS 0.006-0.025): the segmenter misses most of its frames, so its
  // time is not known (11-08 23:02: twelve words right, 0.3 s of «voice» in a 22 s stretch)
  const x = session();
  for (let i = 0; i < 20; i++) x.frame(0.002);
  for (let i = 0; i < 130; i++) x.frame(i >= 110 && i < 122 ? 0.02 : 0.007);
  for (let i = 0; i < 80 && !x.of(/^cut /).length; i++) x.frame(0.001);
  await x.write(MADE_UP);
  check('4a a quiet voice (13 s at 0.007, of which 1.2 s at 0.02 are above the line): not measured, placed as before', x.of(/^cut /).length === 1 && x.cur() === '6:20' && !x.of(/written for/).length, { cut: x.of(/^cut /), cur: x.cur(), ev: x.of(/^placed|written for/) });
}
{
  // words that come late: two stretches cut with no word back (a turn held, a slow link), then the words of both
  const x = session();
  x.say(9);
  x.say(3.5);
  await x.write(MADE_UP);
  check('4b the words of two stretches come after the second cut (18 for 9 + 3.5 s): the time of both counts, placed', x.of(/^cut /).length === 2 && x.cur() === '6:20' && !x.of(/written for/).length, { cut: x.of(/^cut /), cur: x.cur(), ev: x.of(/^placed|written for/) });
}
{
  // …but a stretch whose own words came back is not counted again for the next one's
  const x = session();
  x.say(9);
  await x.write('السلام عليكم ورحمة الله');
  await x.end();
  x.say(4.0);
  await x.write(MADE_UP);
  check('4c after a stretch that got its words, eighteen words for the 4.0 s of the next: no place', x.cur() === '' && x.of(/written for/).length === 1, { cur: x.cur(), ev: x.of(/^placed|written for/) });
}
{
  // a short stretch is not measured (under eight words a second more or less of voice changes the rate too much)
  const x = session();
  x.say(1.5);
  await x.write(HIS + ' أنزله');
  check('4d seven words for 1.5 s (under eight words: not measured): placed', x.cur() === '4:165' && !x.of(/written for/).length, { cur: x.cur(), ev: x.of(/^placed|written for/) });
}

// ── 5. loudSpan: the time of his voice at its level, not the room's before it ───────────────────────────────────────
{
  const voice = Array.from({ length: 40 }, (_, i) => (i % 9 === 4 ? 0.036 : 0.25));
  const levels = [...ROOM.slice(13), ...voice, 0.02, 0.009, 0.004];
  const voiced = levels.map((v) => v > 0.012);
  const span = loudSpan(levels, voiced);
  check('5a room at 0.01-0.03 then 4.0 s of voice at 0.25: 4.0 s, level 0.25', span.ms === 4000 && span.top === 0.25, span);
  check('5b a long answer plays over part of it (his voice cannot be told there): that part counts whole', loudSpan([Infinity, Infinity, Infinity, 0.001, 0.25, 0.25, 0.001], [false, false, false, false, true, true, false]).ms === 600);
  check('5c no voice: 0', loudSpan([0.001, 0.002], [false, false]).ms === 0 && loudSpan([], []).ms === 0);
}

// ── 6. fath.ts ready(): the piece that holds the span, as play() takes it ───────────────────────────────────────────
{
  const player = new FathPlayer(() => ({}) as any, () => {});
  const asked: string[] = [];
  (player as any).piece = function (url: string, a: number, b: number) { // (the fetch and the decode; the key as piece() keeps it)
    const p = Promise.resolve({ url, t0: a, buffer: { duration: b - a } });
    this.pieces.set(`${url}:${a}:${b}`, p);
    asked.push(`${a}-${b}`);
    return p;
  };
  const url = 'https://x/006.mp3';
  // 6:20 in al-Kouchi's recording, prefetched whole when he was placed (9 s); the fath from its 18th word (14 s)
  const clip = { url, start: 290.89, end: 302.26, reciter: 'العيون الكوشي' } as any;
  check('6a nothing asked for yet: not ready', !player.ready(clip));
  player.prefetch(url, 268.4, 315.2);
  check('6b the ayah prefetched, a fath from its 18th word: ready (it plays from the ayah\'s piece)', player.ready(clip), asked);
  check('6c …the ayah itself: ready, as before', player.ready({ url, start: 268.4, end: 315.2, reciter: '' } as any));
  check('6d a span that runs past the piece, or of another surah\'s file: not ready', !player.ready({ url, start: 300, end: 330, reciter: '' } as any) && !player.ready({ ...clip, url: 'https://x/007.mp3' }));
  check('6e …and a file whose name the other\'s begins: not ready', !player.ready({ ...clip, url: 'https://x/006.mp' }));
}

console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
