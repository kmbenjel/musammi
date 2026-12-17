// VETO17, campaign 2026-12-17: the second ear's line read the way G5's ear-detector reads it (client/src/live/ear.ts
// EAR_VETO.detector, detectorSpelling; G5 step 4, archive/campaign-2026-12-15/G5-gemini4-best.md §4.2; I1 #29). Each
// of G5's false «أعِد» of 3.8-live that the strict reading let through, with the control that must stay a «أعِد».
//  1  the tanwin run into the next word, written as letters (r84 32:24 «ائمتي يهدون» for «أئمةً يهدون», 4 false «أعِد»)
//  2  (gone, RV17 F2 re-check) the head word's first letter lost at the cut: r19 26:216 «توكل» for «فتوكل» stays «not right»
//  3  the same word begun twice and written as one (f5-amman 27:64 «واويجعلكم» for «ويجعلكم», 1)
//  4  one head word neither hearing wrote, held by the ear's own reading at the cut before (w27 29:11 «اتبعوا», 2; I1 #29)
//  5  the knob off: every one of them «not right», as in the deployed build
// Build: client/node_modules/.bin/esbuild test/veto_1217.ts --bundle --platform=node --format=esm --outfile=/tmp/hw/veto.mjs
// Run:   node /tmp/hw/veto.mjs   (from the repo root; exit 1 on a failure)
import { readFileSync } from 'node:fs';
import { EAR_VETO, detectorSpelling, secondOpinion } from '../client/src/live/ear';
import { PositionTracker, rangeFrom } from '../client/src/live/reference';
const R = 'client/public/riwayat/warsh/';
const j = (f: string) => JSON.parse(readFileSync(R + f, 'utf8'));
const mushaf = { quran: j('quran.json') as any[], diffs: j('diff.json') };

let fails = 0;
const check = (label: string, ok: boolean, info: unknown) => {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label} ${JSON.stringify(info)}`);
  fails += +!ok;
};

/** secondOpinion as the session asks for it: his place at (s, a, w), the live transcript's pieces, the ear's words. */
function opinion(at: [number, number, number], pieces: string[], ear: string, how: (at: number) => any = () => ({})) {
  const t = new PositionTracker();
  t.setRange(rangeFrom(mushaf.quran, at[0], at[1]), false, mushaf.diffs);
  t.matched = 6;
  t.startAt(mushaf.quran.find((x: any) => x.s === at[0] && x.a === at[1]), at[2]);
  const m = t.mark();
  for (const p of pieces) t.feed(p + ' ');
  return secondOpinion(t.ayat, mushaf.diffs, m.at, ear, t.heardSince(m), how(m.at));
}

function cases(on: boolean) {
  const ok = (o: { right: boolean }) => o.right === on;
  const tag = on ? '' : ' (knob off)';
  // ── 1. r84-yafsil, 32:24 «أَئِمَّةٗ يَهْدُونَ…» ─────────────────────────────────────────────────────────────────────
  const live84 = ['أئمة يهدون بأمرنا لما صبروا وكانوا بآيات'];
  let o = opinion([32, 24, 2], live84, 'ائمتي يهدون بامرنا لما صبروا وكانوا باياتنا يوقنون.');
  check('1 «ائمتي يهدون» for «أئمةً يهدون», the live transcript «أئمة»: read right' + tag, ok(o), o);
  o = opinion([32, 24, 2], live84, 'رحمتي يهدون بامرنا لما صبروا وكانوا باياتنا يوقنون.');
  check('1 control: another word with «تي» («رحمتي»): not right' + tag, !o.right, o);
  o = opinion([32, 24, 2], ['أئمتي يهدون بأمرنا لما صبروا وكانوا بآيات'], 'ائمتي يهدون بامرنا لما صبروا وكانوا باياتنا يوقنون.');
  check('1 control: the live transcript too wrote «أئمتي» (not the mushaf\'s word): not right' + tag, !o.right, o);
  // ── 2. r19-samii, 26:216 «فَتَوَكَّلْ عَلَى اَ۬لْعَزِيزِ اِ۬لرَّحِيمِ» ───────────────────────────────────────────────────────
  // (RV17 F2 and its re-check) the head-letter rule is gone: a «ف»/«و» left out at the head of the window is his slip,
  // after a pause, a short breath (~0.6 s of silence: the cut at 300 ms, his voice back ~300 ms later) or a dip alike
  o = opinion([26, 216, 0], ['توكل على العزيز الرحيم.'], 'توكل على العزيز الرحيم.');
  check('RV17 F2: «توكل» for «فتوكل» at the head in both hearings: not right' + tag, !o.right, o);
  o = opinion([110, 3, 0], ['سبح بحمد ربك واستغفره'], 'سبح بحمد ربك واستغفره انه كان توابا');
  check('RV17 F2: 110:3 «سبح» for «فسبح» in both hearings, after a pause (his dropped «ف»): not right' + tag, !o.right, o);
  o = opinion([110, 3, 0], ['سبح بحمد ربك واستغفره'], 'سبح بحمد ربك واستغفره انه كان توابا', () => ({ headDip: true, dip: true }));
  check('RV17 F2 re-check: 110:3 «سبح» for «فسبح» after a short breath (the cut before counted a dip): not right' + tag, !o.right, o);
  o = opinion([2, 30, 0], ['إذ قال ربك للملائكة إني جاعل في الأرض خليفة'], 'اذ قال ربك للملائكة اني جاعل في الارض خليفه', () => ({ headDip: true }));
  check('RV17 F2 re-check: 2:30 «إذ» for «وإذ» after a short breath: not right' + tag, !o.right, o);
  o = opinion([26, 216, 0], ['وتوكل على العزيز الرحيم.'], 'وتوكل على العزيز الرحيم.');
  check('2 control: Hafs\'s «وتوكل»: not right' + tag, !o.right, o);
  o = opinion([26, 216, 0], ['فتوكل على العزيز الرحيم.'], 'توكل على العزيز الرحيم.');
  check('2 control: «توكل» in the ear alone (the live transcript has its own head word): as the strict reading' + tag, o.right === opinion([26, 216, 0], ['فتوكل على العزيز الرحيم.'], 'توكل على العزيز الرحيم.').right, o);
  // ── 3. f5-amman, 27:64 «…وَيَجْعَلُكُمْ خُلَفَآءَ اَ۬لَارْضِۖ أَ۟لَٰهٞ مَّعَ اَ۬للَّهِۖ» ───────────────────────────────────────────
  o = opinion([27, 64, 7], ['أو يجعل', 'أإله مع الله؟'], 'واويجعلكم خلفاء الارض االه مع الله');
  check('3 «واويجعلكم» («وا… ويجعلكم») at the head: read right' + tag, ok(o), o);
  // (RV17 F2) one letter more that is the word's own head letter, «و» or «ف»: an added conjunction, his slip
  o = opinion([75, 22, 0], ['ووجوه يومئذ ناضرة إلى ربها ناظرة'], 'ووجوه يومئذ ناضره الى ربها ناظره');
  check('RV17 F2: «ووجوه» for 75:22 «وجوه» (a «و» added): not right', !o.right, o);
  o = opinion([26, 24, 0], ['وقال لمن حوله ألا تستمعون'], 'وقال لمن حوله الا تستمعون');
  check('3 control: «وقال» for «قال» at the head (a «و» added, no head of the word): not right' + tag, !o.right, o);
  // ── 4. w27-athqal, 29:11 «…لِلذِينَ ءَامَنُواْ اُ۪تَّبِعُواْ سَبِيلَنَا وَلْنَحْمِلْ خَطَٰيٰ۪كُمْۖ» ──────────────────────────────────
  o = opinion([29, 11, 5], ['سبيلنا', 'ولنحت الخطاياكم.'], 'سبيلنا ولنحمل خطاياكم', (k) => ({ headHeard: [k] }));
  check('4 «اتبعوا» in neither hearing, held by the ear at the cut before: read right' + tag, ok(o), o);
  o = opinion([29, 11, 5], ['سبيلنا', 'ولنحت الخطاياكم.'], 'سبيلنا ولنحمل خطاياكم');
  check('4 control: no witness (a head word he may have left out): not right' + tag, !o.right, o);
  o = opinion([29, 11, 4], ['سبيلنا', 'ولنحت الخطاياكم.'], 'سبيلنا ولنحمل خطاياكم', (k) => ({ headHeard: [k] }));
  check('4 control: two head words left out, a witness for the first only: not right' + tag, !o.right, o);
  o = opinion([29, 11, 5], ['سبيلنا', 'ولنحت الخطاياكم.'], 'سبيلنا ولنحمل خطاياهم', (k) => ({ headHeard: [k] }));
  check('4 control: with a witness, a word said wrong after it («خطاياهم»): not right' + tag, !o.right, o);
}

// (RV17 F2) rule 3 alone: one letter more, the word's own head «و»/«ف» (an added conjunction), is no stutter; a head
// said again as a syllable of its own («وا… ويجعلكم») is
check('RV17 F2: detectorSpelling «ووجوه» for «وجوه» (an added «و»): false', !detectorSpelling('ووجوه', 'وجوه', '', true, false, ''), '');
check('RV17 F2: detectorSpelling «ففسبح» for «فسبح» (an added «ف»): false', !detectorSpelling('ففسبح', 'فسبح', '', true, false, ''), '');
check('RV17 F2: detectorSpelling «واويجعلكم» for «ويجعلكم» (the head said again): true', detectorSpelling('واويجعلكم', 'ويجعلكم', '', true, false, ''), '');
// (RV17 F2 re-check) no head letter is ever taken as lost at the cut, whatever came before the window
check('RV17 F2 re-check: detectorSpelling «سبح» for «فسبح», written so by the first hearing too: false', !(detectorSpelling as any)('سبح', 'فسبح', '', true, false, 'سبح', true), '');
check('RV17 F2 re-check: detectorSpelling «قالوا» for «وقالوا»: false', !(detectorSpelling as any)('قالوا', 'وقالوا', '', true, false, 'قالوا', true), '');

EAR_VETO.detector = true;
cases(true);
EAR_VETO.detector = false;
cases(false);
EAR_VETO.detector = true;
console.log(fails ? `${fails} FAILED` : 'all passed');
process.exit(fails ? 1 : 0);
