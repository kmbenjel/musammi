// The segmenter's line between his voice and the room, tied to his own level (owner 2026-12-05: «the app gets
// influenced with the surrounding noise too much»). client/src/live/pauses.ts alone, 100 ms frames.
// Build: client/node_modules/.bin/esbuild test/noise_line.ts --bundle --platform=node --format=esm --outfile=/tmp/hw/noise_line.mjs
// Run:   node /tmp/hw/noise_line.mjs   (from the repo root; exit 1 on a failure)
import { PauseSegmenter, NOISE } from '../client/src/live/pauses';

let fails = 0;
const check = (label: string, ok: boolean, info: unknown) => {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label} ${JSON.stringify(info)}`);
  fails += +!ok;
};
/** A 100 ms frame of this RMS (a 200 Hz tone). */
let phase = 0;
const frame = (r: number) => {
  const f = Int16Array.from({ length: 1600 }, (_, i) => Math.round(32767 * r * Math.SQRT2 * Math.sin((2 * Math.PI * 200 * (phase + i)) / 16000)));
  phase += 1600;
  return f;
};
/** Feeds a script of [rms, frames] pairs; the frames (0-based, from the script's start) at which a cut came. */
const play = (seg: PauseSegmenter, script: [number, number][], from = 0) => {
  const cuts: number[] = [];
  let n = from;
  for (const [r, k] of script) for (let i = 0; i < k; i++, n++) if (seg.feed(frame(r))) cuts.push(n);
  return cuts;
};
const SHIPPED = NOISE.on;
const DEF = { ...NOISE, on: true }; // (the rules are tested switched on, as they ship since 12-15, see pauses.ts)
const set = (o: Partial<typeof NOISE>) => Object.assign(NOISE, DEF, o);
/** 6 s of his voice at `r` in phrases of 1 s with real pauses: his level is known after it. */
const warm = (seg: PauseSegmenter, r: number) => play(seg, Array.from({ length: 6 }, () => [[r, 10], [0.0005, 5]] as [number, number][]).flat());

// 0. As shipped (12-15 deploy, L1) the switch is OFF; switched on, the old lines until his level is known, then lines
//    under his level.
check('shipped off (12-15 deploy: his «افتح» of 11-26 23:30 was lost with it on, L1)', NOISE.on === false, [NOISE.on]);
Object.assign(NOISE, DEF);
{
  const seg = new PauseSegmenter();
  const before = [seg.line, seg.gate];
  warm(seg, 0.026);
  check('switched on: old lines before his level is known, then the line under his level',
    NOISE.on === true && before[0] === 0.012 && before[1] === 0 && Math.abs(seg.ownLevel - 0.026) < 0.002 && seg.line < 0.012 && seg.gate > 0,
    [NOISE.on, before, seg.line, seg.gate, seg.ownLevel]);
}
// 0b. Switched off (the way back): the old segmenter, his level still measured.
{
  Object.assign(NOISE, DEF, { on: false });
  const seg = new PauseSegmenter();
  warm(seg, 0.026);
  check('switched off: the lines are the old ones, his level is still measured', seg.line === 0.012 && seg.gate === 0 && Math.abs(seg.ownLevel - 0.026) < 0.002, [seg.line, seg.ownLevel]);
  Object.assign(NOISE, DEF);
}

// 1. A quiet voice (12-05 03:21, level 0.026): «يَشْهَدُونَ» has 200 ms at 0.008 inside it. The old line (0.012) cut it in two.
{
  const word: [number, number][] = [[0.03, 12], [0.008, 2], [0.03, 4], [0.0005, 6]];
  set({ on: false });
  let seg = new PauseSegmenter();
  warm(seg, 0.026);
  const old = play(seg, word);
  set({});
  seg = new PauseSegmenter();
  warm(seg, 0.026);
  const now = play(seg, word);
  check('quiet voice: the old line cuts inside the word (the case)', old.length === 2 && old[0] === 13, old);
  check('quiet voice: one cut, at his pause (200 ms after his last sound: a long stretch)', now.length === 1 && now[0] === 19, now);
  check('quiet voice: the line is a quarter of his level', Math.abs(seg.line - seg.ownLevel * 0.25) < 1e-6 && seg.line < 0.008 && seg.line >= NOISE.lo, [seg.line, seg.ownLevel]);
}

// 2. A normal voice (0.08): the 0.012 line stays; the cut at his pause comes on the same frame as before.
{
  const phrase: [number, number][] = [[0.08, 20], [0.0005, 6]];
  set({ on: false });
  let seg = new PauseSegmenter();
  warm(seg, 0.08);
  const old = play(seg, phrase);
  set({});
  seg = new PauseSegmenter();
  warm(seg, 0.08);
  const now = play(seg, phrase);
  check('normal voice: the line is 0.012', seg.line === 0.012, seg.line);
  check('normal voice: the same cut as before', now.length === 1 && now[0] === old[0], [old, now]);
}

// 3. After a long loud passage the soft end of his phrase is still his voice (11-24 20:00, 479 s: «…ناصرون» at
//    a third to a half of his level after a loud passage read as silence, and its cut waited 4 s for a noise).
{
  const passage: [number, number][] = [[0.2, 100], [0.01, 1], [0.2, 20], [0.07, 6], [0.0005, 30]];
  set({ on: false });
  let seg = new PauseSegmenter();
  const old = play(seg, passage);
  set({});
  seg = new PauseSegmenter();
  const now = play(seg, passage);
  // his voice ends at frame 126 (127 frames): the cut is due at 129 (300 ms of silence) or 128 (a dip, long stretch)
  check('loud passage: the old line reads the soft end as silence and cuts before it (the case)', old.some((c) => c >= 121 && c < 126), old);
  check('loud passage: the soft end is voice, the cut comes right after it', now.filter((c) => c > 100).join() === '128' || now.filter((c) => c > 100).join() === '129', now);
}

// 4. A far voice in his silence (a TV, someone across the room: a fifth of his level) closes no stretch of its own…
{
  set({ on: false });
  let seg = new PauseSegmenter();
  warm(seg, 0.1);
  play(seg, [[0.0005, 30]]);
  const old = play(seg, [[0.02, 8], [0.0005, 10]]);
  set({});
  seg = new PauseSegmenter();
  warm(seg, 0.1);
  play(seg, [[0.0005, 30]]);
  const now = play(seg, [[0.02, 8], [0.0005, 10]]);
  check('far voice: it was a stretch of its own (the case)', old.length === 1, old);
  check('far voice: no stretch of its own', now.length === 0, now);
  // …and his own next phrase is cut as ever, 300 ms after it ends (frames 0–9 voice, cut on frame 12 or the dip rule's 11)
  const next = play(seg, [[0.1, 10], [0.0005, 10]]);
  check('far voice: his next phrase is cut at its own pause', next.length === 1 && next[0] <= 12, next);
}

// 5. …but the fading end of his own phrase (the same level, right after his voice) is his: it is in the stretch and
//    the cut comes after it, not before.
{
  set({});
  const seg = new PauseSegmenter();
  warm(seg, 0.1);
  const now = play(seg, [[0.1, 8], [0.02, 5], [0.0005, 10]]);
  check('fading end: one cut, after the soft end', now.length === 1 && now[0] >= 14 && now[0] <= 15, now);
  // a soft last word right after a cut inside his phrase («…يشركون», 11-27 20:57) is still cut at his pause
  const dip = play(seg, [[0.1, 20], [0.0005, 2]]);
  const tail = play(seg, [[0.02, 4], [0.0005, 10]]);
  check('fading end: a soft last word after a cut inside his phrase is cut too', dip.length === 1 && tail.length === 1 && tail[0] <= 7, [dip, tail]);
}

// 6. Knocks: lone loud frames seconds apart were a cut once four of them had come; now they are nothing.
{
  const knocks: [number, number][] = [[0.0005, 20], [0.09, 1], [0.0005, 150], [0.09, 1], [0.0005, 200], [0.09, 1], [0.0005, 100], [0.09, 1], [0.0005, 20]];
  set({ on: false });
  let seg = new PauseSegmenter();
  const old = play(seg, knocks);
  set({});
  seg = new PauseSegmenter();
  const now = play(seg, knocks);
  check('knocks: three of them were a stretch (the case)', old.length === 1, old);
  check('knocks: no stretch', now.length === 0, now);
  // a real short word (300 ms in a row) is still a stretch
  const word = play(seg, [[0.09, 3], [0.0005, 10]]);
  check('knocks: a short word is still cut', word.length === 1, word);
}

// 7. A room that really is loud (steady 0.03 under a voice at 0.1): the room's line follows it as before, so his
//    pauses are still pauses (no stretch that never ends).
{
  set({});
  const seg = new PauseSegmenter();
  const script: [number, number][] = [];
  for (let i = 0; i < 20; i++) script.push([0.1, 15], [0.03, 8]);
  const cuts = play(seg, script);
  const late = cuts.filter((c) => c > 200);
  check('loud room: his pauses are still cut', late.length >= 8, [cuts.length, late.length]);
}

// 9. What is left of his phrase after a cut at a short dip (two syllables, «…قدير» 11-26 23:30 at 268 s) is cut at
//    his pause, 300 ms after it; it used to wait for his next phrase or for a noise (12 s there). A lone sound that
//    long after a cut at a real pause is still nothing.
{
  const run = (on: boolean) => {
    set({ on });
    const seg = new PauseSegmenter();
    warm(seg, 0.1);
    const dip = play(seg, [[0.1, 20], [0.0005, 2]]);
    const tail = play(seg, [[0.1, 2], [0.0005, 30]]);
    const pause = play(seg, [[0.1, 10], [0.0005, 12]]);
    const lone = play(seg, [[0.1, 2], [0.0005, 30]]);
    return { dip, tail, pause, lone };
  };
  const old = run(false), now = run(true);
  check('tail: it was left uncut (the case)', old.dip.length === 1 && old.tail.length === 0, old);
  check('tail: cut 300 ms after his last sound', now.dip.length === 1 && now.tail.join() === '4', now);
  check('tail: two loud frames after a real pause are still no stretch', now.pause.length === 1 && now.lone.length === 0, now);
}

// 10. quietPause (off by default): with a quiet voice a 200 ms gap is what the phone's noise suppression leaves
//     between two of his words, so a stretch is cut at a 300 ms pause only; a normal voice keeps the short dip.
{
  const phrase: [number, number][] = [[0.03, 20], [0.0005, 2], [0.03, 10], [0.0005, 6]];
  const run = (quietPause: boolean, level: number) => {
    set({ quietPause });
    const seg = new PauseSegmenter();
    warm(seg, level);
    return play(seg, phrase.map(([r, k]) => [r > 0.001 ? level : r, k] as [number, number]));
  };
  check('quietPause: off, the 200 ms gap cuts a quiet voice', run(false, 0.03).join() === '21,34', run(false, 0.03));
  check('quietPause: on, a quiet voice is cut at its 300 ms pause only', run(true, 0.03).join() === '34', run(true, 0.03));
  // in talk (before he is known to be reciting) the talk options' own dip still cuts: a first stretch does not wait for a 1.3 s pause
  set({ quietPause: true });
  const seg = new PauseSegmenter();
  seg.talking = true;
  seg.talkMaxMs = 6000;
  warm(seg, 0.03);
  const talk = play(seg, [[0.03, 70], [0.0005, 6]]);
  check('quietPause: on, talk keeps its own dip (500 ms after 6 s)', talk.join() === '74', talk);
  check('quietPause: on, a normal voice keeps the short dip', run(true, 0.1).join() === '21,34', run(true, 0.1));
}

// 11. The soft start of his word (LINE16, 12-16). His «افتح» of 11-26 23:30 (clip p20/q20, L1) after 4.5 s of silence,
//     as the phone's noise suppression left it: 0.07 0.30 0.03 0.50 0.05 1.97 0.12 of his level. The first loud frame is
//     under 0.4 of his level with no voice of his before it: without it the word held 200 ms of voice, no cut came for
//     the rest of the clip and the fath was never asked. Its cut is the old segmenter's, on the same frame.
{
  const own = 0.06;
  const word: [number, number][] = [0.07, 0.3, 0.03, 0.5, 0.05, 1.97, 0.12].map((x) => [x * own, 1]);
  const run = (o: Partial<typeof NOISE>, sound: [number, number][], after = 80) => {
    set(o);
    const seg = new PauseSegmenter();
    warm(seg, own);
    play(seg, [[0.0005, 45]]);
    return play(seg, [...sound, [0.0005, after]]);
  };
  const off = run({ on: false }, word), was = run({ onsetMs: 0 }, word), now = run({}, word);
  check('soft start: his «افتح» was never cut with the rule of 12-15 (the case)', off.length === 1 && was.length === 0, [off, was]);
  check('soft start: his «افتح» is cut, on the old segmenter’s frame (200 ms after its last loud frame)', now.join() === off.join() && now[0] === 7, [off, now]);
  // …in talk too (the cut 1.3 s after it, as the old segmenter's)
  const talk = (o: Partial<typeof NOISE>) => {
    set(o);
    const seg = new PauseSegmenter();
    warm(seg, own);
    play(seg, [[0.0005, 45]]);
    seg.talking = true;
    return play(seg, [...word, [0.0005, 30]]);
  };
  check('soft start: the same in talk', talk({}).join() === talk({ on: false }).join() && talk({}).length === 1, [talk({ on: false }), talk({})]);
  // his quiet «افتح» of 11-23 07:47 (477 s): three loud frames at 0.32 0.45 0.30 of his level
  const quiet: [number, number][] = [0.32, 0.45, 0.3].map((x) => [x * own, 1]);
  check('soft start: a quiet word that rises over 0.4 of his level is cut as before 12-15', run({}, quiet).join() === run({ on: false }, quiet).join() && run({}, quiet).length === 1 && run({ onsetMs: 0 }, quiet).length === 0,
    [run({ on: false }, quiet), run({ onsetMs: 0 }, quiet), run({}, quiet)]);
  // what never rises to his level is still nothing: a far voice (a third of his level, 0.8 s), and a rustle then a knock
  // more than 300 ms after it (one loud frame); the knocks of case 6 too
  const far: [number, number][] = [[0.3 * own, 8]];
  const knock: [number, number][] = [[0.3 * own, 2], [0.0005, 4], [1.5 * own, 1]];
  check('soft start: a far voice that never rises over 0.4 of his level is still no stretch', run({ on: false }, far).length === 1 && run({}, far).length === 0, [run({ on: false }, far), run({}, far)]);
  check('soft start: a rustle, then a knock 400 ms later: no stretch', run({}, knock).length === 0, run({}, knock));
  // …and the sound that does rise is counted from its soft start only: the soft frames of a sound 400 ms before it are not
  const two: [number, number][] = [[0.3 * own, 1], [0.0005, 4], [0.3 * own, 1], [1.5 * own, 1]];
  check('soft start: only the sound that rises is his (200 ms: no stretch)', run({}, two).length === 0, run({}, two));
}

// 8. Off: frame for frame the old segmenter (checked on the recordings by noise_check.ts; here on a mixed script).
{
  const script: [number, number][] = [[0.03, 12], [0.008, 2], [0.03, 4], [0.0005, 6], [0.2, 40], [0.045, 6], [0.0005, 30], [0.02, 8], [0.0005, 10], [0.09, 1], [0.0005, 50], [0.09, 2], [0.0005, 9]];
  set({ on: false });
  const a = play(new PauseSegmenter(), script);
  set({ on: false, kq: 0.9, kf: 0.9, k: 0.9 });
  const b = play(new PauseSegmenter(), script);
  check('off: the other fields change nothing', a.join() === b.join() && a.length > 0, [a, b]);
}

Object.assign(NOISE, DEF, { on: SHIPPED });
if (fails) {
  console.log(`${fails} FAILED`);
  process.exit(1);
}
console.log('all passed');
