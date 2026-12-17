// Warsh reference ranges + live position tracking (pure; runs in browser and Node tests).
import { normalizeTranscript } from '../utils/arabic';

export interface Ayah {
  id: number;
  s: number;
  a: number;
  p: number;
  j: number;
  t: string; // KFGQPC Warsh text (ends with the ayah number glyph)
  c: string; // normalized
}

export interface SurahInfo {
  no: number;
  name_ar: string;
  name_en?: string;
  ayah_count: number;
}

const ind = (n: number) => String(n).replace(/\d/g, (d) => '٠١٢٣٤٥٦٧٨٩'[+d]);

/** From the chosen ayah to ~one hizb ahead (10 muṣḥaf pages; KFGQPC data has no hizb markers). */
export function rangeFrom(quran: Ayah[], s: number, a: number, pages = 10, maxAyat = 160): Ayah[] {
  let i = quran.findIndex((x) => x.s === s && x.a === a);
  if (i < 0) i = quran.findIndex((x) => x.s === s);
  if (i < 0) return [];
  const lastPage = quran[i].p + pages - 1;
  const out: Ayah[] = [];
  for (let k = i; k < quran.length && quran[k].p <= lastPage && out.length < maxAyat; k++) out.push(quran[k]);
  return out;
}

/** Words a riwaya reads differently from Hafs, keyed by "surah:ayah" in its numbering (scripts/build_riwayat.py).
 *  at: which of the ayah's printed words it is (0-based), given where the ayah has that word more than once. */
export type HafsDiffs = Record<string, [warsh: string, hafs: string, at?: number][]>;

export function formatReference(
  ayat: Ayah[],
  surahs: SurahInfo[],
  diffs: HafsDiffs = {},
  riwaya = 'ورش',
): string {
  if (!ayat.length) return '';
  const lines: string[] = [`REFERENCE TEXT (KFGQPC، رواية ${riwaya}) — كل آية مضبوطة برسم مصحف الرواية (منها وحدها تنطق ما تنطقه)، وبعدها ‹الكلمات مجردة› للمقارنة بالتفريغ فقط، فلا تنطقها؛ وقد تسقط منها الهمزة («يجرون» هي «يَجْـَٔرُونَ»)، فاحكم بالمضبوط:`];
  let cur = -1;
  for (const x of ayat) {
    if (x.s !== cur) {
      cur = x.s;
      const name = surahs.find((q) => q.no === x.s)?.name_ar ?? String(x.s);
      lines.push(`— سورة ${name} (رقمها ${x.s}) —`);
    }
    lines.push(`[${x.s}:${x.a}] ${x.t.replace(/\u00a0?[\u0660-\u0669]+\s*$/, '').trim()} (${ind(x.a)})  ‹${x.c}›`);
  }
  const farsh = ayat.flatMap((x) => (diffs[`${x.s}:${x.a}`] ?? []).map(([w, h]) => `[${x.s}:${x.a}] ${riwaya}: ${w} — (حفص: ${h})`));
  if (farsh.length) {
    lines.push('', `فروق ${riwaya} عن حفص في هذا المقطع (صيغة ${riwaya} هي الصواب هنا، وصيغة حفص خطأ):`, ...farsh);
  }
  return lines.join('\n');
}

// sim: 1 − the edit distance over the longer word's length. Speed (P4, 2026-12-15): the same value as the two-array
// version it replaces (the same distance, the same division), from two reused rows and a memo of the pairs already
// measured. A «أعِد» is decided after the second ear's reading is placed in the range, word against word (ear.ts
// read(), placeStretch's scan): up to 0.7 s of one VM core per «أعِد» in the 260 replays (more on a phone), all of it
// before the word plays.
let levPrev = new Int32Array(32), levCur = new Int32Array(32);
const simMemo = new Map<string, Map<string, number>>();
let simMemoSize = 0;
const SIM_MEMO_MAX = 60000; // pairs kept (then all let go): a few MB at most on the phone
export const sim = (a: string, b: string) => {
  if (a === b) return 1;
  const m = a.length, n = b.length;
  if (!m || !n) return 0;
  let row = simMemo.get(a);
  const known = row?.get(b);
  if (known !== undefined) return known;
  if (levPrev.length <= n) [levPrev, levCur] = [new Int32Array(n + 1), new Int32Array(n + 1)];
  let prev = levPrev, cur = levCur;
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    const c = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const del = prev[j] + 1, ins = cur[j - 1] + 1, sub = prev[j - 1] + (c === b.charCodeAt(j - 1) ? 0 : 1);
      cur[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
    }
    [prev, cur] = [cur, prev];
  }
  const v = 1 - prev[n] / Math.max(m, n);
  if (simMemoSize >= SIM_MEMO_MAX) {
    simMemo.clear();
    simMemoSize = 0;
    row = undefined;
  }
  if (!row) simMemo.set(a, (row = new Map()));
  row.set(b, v);
  simMemoSize++;
  return v;
};

const OPENING_WORDS = ['اعوذ بالله السميع العليم من الشيطان الرجيم', 'اعوذ بالله من الشيطان الرجيم', 'بالله من الشيطان الرجيم', 'بسم الله الرحمن الرحيم'].map((x) => x.split(' '));
/** The words, with those of the istiʿadha and the basmala blanked (their places kept). */
function withoutOpenings(words: string[]): string[] {
  const out = [...words];
  for (let i = 0; i < out.length; i++)
    for (const f of OPENING_WORDS)
      if (f.every((w, k) => out[i + k] === w)) {
        for (let k = 0; k < f.length; k++) out[i + k] = '';
        break;
      }
  return out;
}

/**
 * Finds where in the whole mushaf the last recited words are. In salat the reciter cannot say where they
 * are, and the model does not look it up by itself. Each word votes for the places it occurs at; a similar
 * passage elsewhere (mutashabihat) splits the vote, so no place is chosen until the words tell them apart.
 */
export class MushafLocator {
  private words: number[] = []; // word → index in quran
  private text: string[] = []; // …and the word itself
  private at = new Map<string, number[]>();

  constructor(private quran: Ayah[]) {
    quran.forEach((x, idx) => {
      for (const w of normalizeTranscript(x.c || x.t).split(' ')) {
        if (!w) continue;
        const list = this.at.get(w) ?? [];
        if (!list.length) this.at.set(w, list);
        list.push(this.words.length);
        this.words.push(idx);
        this.text.push(w);
      }
    });
  }

  /** The word (as normalizeTranscript writes it) is a word of the mushaf somewhere. */
  has(w: string): boolean {
    return this.at.has(w);
  }

  /** The ayah, and the index in `recited` of the first word that belongs there. */
  /** `loose`: the best place even when another one comes close (the caller checks it word by word: the screen's line). */
  locate(recited: string[], skip: (a: Ayah) => boolean = () => false, loose = false): { ayah: Ayah; from: number } | null {
    const { votes, first, score } = this.vote(recited, skip);
    let best = -1, bestScore = 0;
    for (const st of votes.keys()) {
      const sc = score(st);
      // a tie (the ±2 window gives a start and the one two words before it the same count): the start his first voting
      // word opens there too, and more of his words fall on exactly, is his. Before, the earlier start won: 17:51 read
      // whole was placed at 17:50 (his «أو» taken as 17:50's «أو»), 26:88, 112:4, 3:167, 30:6… (X14 §2, 59 readings).
      // A tie between starts his words begin at differently («يا قوم» written as two words shifts the votes after it
      // by one, 11-26 23:55 29:36) keeps the start his first voting word opens, as before (X14's plain tie-break by
      // exact votes lost 6 words there; P5, 12-15).
      if (sc > bestScore || (sc === bestScore && first.get(st) === first.get(best) && (votes.get(st) ?? 0) > (votes.get(best) ?? 0))) [best, bestScore] = [st, sc];
    }
    let second = 0;
    for (const st of votes.keys()) if (Math.abs(st - best) > 8) second = Math.max(second, score(st));
    if (bestScore < 3 || (loose ? bestScore <= second : bestScore < second * 1.5 + 1)) return null;
    // the window may still hold words from before the jump: the place starts at the first word that fits
    const from = first.get(best) ?? 0;
    return { ayah: this.quran[this.words[Math.max(0, Math.min(best + from, this.words.length - 1))]], from };
  }

  /** The places a vote too close to call (locate) was split between, read word by word: the best is taken when his
   *  words read there in order, nearly all of them as the mushaf has them, and every other place reads two words
   *  fewer at least. A whole ayah that opens like others is then placed as soon as a word of its own is heard (12-05
   *  03:30, Hafs: 47:1 «الذين كفروا وصدوا عن سبيل الله أضل أعمالهم», written right by Google at 11 s, opens as 47:32,
   *  47:34, 4:167, 16:88 do: refused, the screen stayed empty 13 s and its first three words were never written, W6 §5).
   *  A passage that reads the same in two places (the mutashabihat, a refrain) stays unplaced. */
  locateRead(recited: string[], skip: (a: Ayah) => boolean = () => false, diffs?: HafsDiffs): { ayah: Ayah; from: number } | null {
    // (the istiʿadha and the basmala he says before reciting are no ayah's words: «أعوذ بالله من الشيطان الرجيم» reads
    // as 16:98 «فإذا قرأت القرآن فاستعذ بالله من الشيطان الرجيم» and nowhere else as well; R2's replay of 11-10 12:41)
    recited = withoutOpenings(recited);
    const { votes, first, score } = this.vote(recited, skip);
    const starts = [...votes.keys()].map((st) => ({ st, sc: score(st) })).filter((x) => x.sc >= 2).sort((a, b) => b.sc - a.sc);
    const places: number[] = [];
    for (const { st } of starts) {
      if (places.length >= 8) break;
      if (places.every((p) => Math.abs(p - st) > 8)) places.push(st);
    }
    if (!places.length || score(places[0]) < 3) return null;
    const read = places.map((st) => {
      let from = first.get(st) ?? 0;
      // (the words before the first that voted, too common to vote, are the place's own when they are its words just
      // before: «الذين» of 47:1)
      while (from > 0 && st + from - 1 >= 0 && this.text[st + from - 1] === recited[from - 1]) from--;
      const ayah = this.quran[this.words[Math.max(0, Math.min(st + from, this.words.length - 1))]];
      const rest = recited.slice(from).filter(Boolean);
      const t = new PositionTracker();
      t.setRange(rangeFrom(this.quran, ayah.s, ayah.a, 1, 8), false, diffs);
      t.feed(rest.join(' ') + ' ');
      // the words followed one after the other (a word left out between two at most)
      let run = 0;
      for (let i = 0; i < t.hits.length; i++) if (i === 0 || (t.hits[i] > t.hits[i - 1] && t.hits[i] - t.hits[i - 1] <= 2)) run++;
      return { ayah, from, run, ok: t.onTrack && t.exact >= rest.length * 0.75 };
    });
    const best = read.reduce((a, b) => (b.run > a.run ? b : a));
    if (!best.ok || best.run < 4 || skip(best.ayah)) return null;
    if (read.some((r) => r !== best && r.run > best.run - 2)) return null;
    return { ayah: best.ayah, from: best.from };
  }

  /** Each word votes for the places it occurs at (the start of the recited words there). */
  private vote(recited: string[], skip: (a: Ayah) => boolean) {
    const votes = new Map<number, number>();
    const first = new Map<number, number>(); // the first recited word that fits there
    recited.forEach((w, i) => {
      const hits = this.at.get(w);
      if (!hits || hits.length > 300) return; // «الله», «من»… tell nothing
      for (const k of hits) {
        if (skip(this.quran[this.words[k]])) continue; // the place already open
        votes.set(k - i, (votes.get(k - i) ?? 0) + 1);
        if (!first.has(k - i)) first.set(k - i, i);
      }
    });
    // a dropped or merged word shifts the start by one or two
    const score = (st: number) => [-2, -1, 0, 1, 2].reduce((n, d) => n + (votes.get(st + d) ?? 0), 0);
    return { votes, first, score };
  }

  /** The places `recited` may be read at, best first by `locate`'s own count (the words of it found there, a word or two
   *  out of line allowed), with no margin asked between them and two found words enough: the caller reads each one word
   *  by word (session.readsAtOne). `ayah`, `from`: as `locate` gives them (the first word found, and its ayah); `head`:
   *  the ayah the stretch's first word falls in when all of it is read there. */
  candidates(recited: string[], skip: (a: Ayah) => boolean = () => false, max = 6): { ayah: Ayah; from: number; head: Ayah; score: number }[] {
    const votes = new Map<number, number>();
    const first = new Map<number, number>();
    recited.forEach((w, i) => {
      const hits = this.at.get(w);
      if (!hits || hits.length > 300) return;
      for (const k of hits) {
        if (skip(this.quran[this.words[k]])) continue;
        votes.set(k - i, (votes.get(k - i) ?? 0) + 1);
        if (!first.has(k - i)) first.set(k - i, i);
      }
    });
    const score = (st: number) => [-2, -1, 0, 1, 2].reduce((n, d) => n + (votes.get(st + d) ?? 0), 0);
    const all = [...votes.keys()].map((st) => ({ st, sc: score(st) })).filter((x) => x.sc >= 2).sort((a, b) => b.sc - a.sc || (votes.get(b.st) ?? 0) - (votes.get(a.st) ?? 0));
    const out: { st: number; sc: number }[] = [];
    for (const x of all) {
      if (out.length >= max) break;
      if (!out.some((y) => Math.abs(y.st - x.st) <= 8)) out.push(x);
    }
    const at = (k: number) => this.quran[this.words[Math.max(0, Math.min(k, this.words.length - 1))]];
    return out.map(({ st, sc }) => ({ ayah: at(st + (first.get(st) ?? 0)), from: first.get(st) ?? 0, head: at(st), score: sc }));
  }
}

/**
 * Does `target` read like the ayah he stopped in (`anchor`, with its neighbours: Warsh splits some ayat)? Shared
 * words that are rare in the mushaf, at least 3 and 40% of the target's own: Yunus 75 against al-Muʾminun 45–47
 * shares 9 of 12; random pairs of ayat pass 0.2% of the time.
 */
const rareWords = new WeakMap<Ayah[], Map<string, number>>();
export function readsLike(quran: Ayah[], anchor: Ayah, target: Ayah): boolean {
  let freq = rareWords.get(quran);
  if (!freq) {
    freq = new Map();
    for (const x of quran) for (const w of normalizeTranscript(x.c || x.t).split(' ')) if (w) freq.set(w, (freq.get(w) ?? 0) + 1);
    rareWords.set(quran, freq);
  }
  const rare = (x: Ayah) =>
    normalizeTranscript(x.c || x.t)
      .split(' ')
      .filter((w) => w.length >= 2 && (freq!.get(w) ?? 0) < 300)
      .map((w) => w.replace(/^[وف](?=..)/, '')); // «وهارون» / «هارون»
  const i = quran.indexOf(anchor);
  const near = new Set<string>();
  for (let k = i - 1; k <= i + 2; k++) if (quran[k]?.s === anchor.s) rare(quran[k]).forEach((w) => near.add(w));
  const own = new Set(rare(target));
  const n = [...own].filter((w) => near.has(w)).length;
  return n >= 3 && n >= own.size * 0.4;
}

/** The input transcription leans to Hafs: at a farsh word its Hafs form also counts as reaching that word. */
// number words as normalizeArabic writes them, with or without one leading و ف ب ل
const NUMBER_WORDS = new Set('واحد واحده احد اثنان اثنين اثني اثنتي اثنتين اثنتا اثنا ثلاث ثلاثه ثلاثين ثلاثون اربع اربعه اربعين اربعون خمس خمسه خمسين خمسون ست سته ستين ستون سبع سبعه سبعين سبعون ثمان ثماني ثمانيه ثمانين ثمانون تسع تسعه تسعين تسعون عشر عشره عشرين عشرون مائه ماءه ميه مايه مائتين الف الفين الاف الفا'.split(' '));
export const isNumberWord = (w: string) => NUMBER_WORDS.has(w) || (/^[وفبل]/.test(w) && NUMBER_WORDS.has(w.slice(1)));
/** The value of a number word said alone (none for the others): «9» is «تِسْعَةَ» said alone, not «تِسْعَةَ عَشَرَ». */
const NUMBER_VALUE: Record<string, number> = Object.fromEntries(
  ([[1, 'واحد واحده احد'], [2, 'اثنان اثنين اثني اثنتي اثنتين اثنتا اثنا'], [3, 'ثلاث ثلاثه ثلث'], [4, 'اربع اربعه'], [5, 'خمس خمسه'],
    [6, 'ست سته'], [7, 'سبع سبعه'], [8, 'ثمان ثماني ثمانيه'], [9, 'تسع تسعه'], [10, 'عشر عشره'], [20, 'عشرين عشرون'],
    [30, 'ثلاثين ثلاثون ثلثين ثلثون'], [40, 'اربعين اربعون'], [50, 'خمسين خمسون'], [60, 'ستين ستون'], [70, 'سبعين سبعون'],
    [80, 'ثمانين ثمانون'], [90, 'تسعين تسعون'], [100, 'مائه ماءه ميه مايه'], [200, 'مائتين'], [1000, 'الف'], [2000, 'الفين']] as [number, string][])
    .flatMap(([n, ws]) => ws.split(' ').map((w) => [w, n])),
);
const numberValue = (w: string): number | undefined => NUMBER_VALUE[w] ?? (/^[وفبل]/.test(w) ? NUMBER_VALUE[w.slice(1)] : undefined);
/** The word as a transcript writes it, when that differs from `c`: from the printed word, the dagger alif dropped
 *  («هَٰذَا», «ذَٰلِكَ», «حَتَّيٰ»: c has «هاذا», «حتيا»; Google writes «هذا», «حتى») and the seatless hamza written as alif
 *  («يَجْـَٔرُونَ»: c has «يجرون»; Google writes «يجأرون»). The HANDOFF bug of 2026-11-01: `exact` failed on these words,
 *  so the breath guard could not save a stretch holding one (23:65: 6 of 8). */
/** The vocative «يا» as the mushaf writes it, joined to the word it calls («يَٰمُوس۪ىٰ», «يَٰٓأَيُّهَا», «وَيَٰقَوْمِ»: 349 words
 *  in 347 ayat of every riwaya): a ya, its fatha, the dagger alif. $1: the ya (with «و» / «ف» before it). */
const VOCATIVE = /^((?:[\u0648\u0641][\u064B-\u0652]*)?\u064A)\u064E?\u0670\u0653?/;
/** The short interrogatives «بِمَ», «لِمَ», «فِيمَ», «عَمَّ», «مِمَّ» (20 words of every riwaya), whose «ما» the transcript writes
 *  whole: «فناظرة بما يرجع المرسلون» for 27:36 «بِمَ», two letters against three: not followed at all, and the second ear's
 *  «not read: «بِمَ»» (the 11-21 live run of his 11-19 21:47 audio, 45 s: «أعد» on the ayah read right). */
const WHAT = /^(?:\u0628\u0650|\u0644\u0650|\u0641\u0650[\u0649\u064A\u06CC\u06D2]|\u0639\u064E|\u0645\u0650)\u0645(?:\u0651?\u064E|\u064E\u0651)[\u06D6-\u06DC]*$/;
/** The small high ya and the small high nun the mushaf prints over a word: letters that are said, which `c` leaves
 *  out and every transcript writes. «إِبۡرَٰهِـۧمَ» (al-Baqara in the mushafs of ʿAsim and Abu ʿAmr: 15 times), «ٱلنَّبِيِّـۧنَ»,
 *  «ٱلۡأُمِّيِّـۧنَ», «رَبَّٰنِيِّـۧنَ», «ٱلۡحَوَارِيِّـۧنَ», «لِّنُحْـِۧيَ», «يُحْـِۧيَ», «وَلِـِّۧيَ», «نُـۨجِي»: 22 words of Warsh, 24–39 of the others.
 *  With them out, «إبراهيم» was 0.86 against «ابراهم», «لنحيي» 0.8 against «لنحي» and a word changed: never the mushaf's own
 *  word, so no guard held on a stretch with one (HANDOFF «Bugs»: «نحيي» for «لنحيي», 25:49). */
const SMALL_LETTER = /[\u06E7\u06E8]/;
const saidSmall = (printed: string) => printed.replace(/\u06E7/g, 'ي').replace(/\u06E8/g, 'ن');

/** A tanween merged into the «و» or «ي» that begins the next word (idgham with ghunna: «وَوَالِدٖ وَمَا» is said
 *  «ووالدِوّما»): the transcript gives the word a «ي» (an open kasra tanween, U+0656 in these mushafs) or a «و» (an open
 *  damma tanween, U+065E). 12-07 01:07 (90:3): Google wrote «ووالدي وما ولد», a «أعِد» was played on the ayah read right
 *  (the Quran whisper wrote «وَوَالِدٍ وَمَا») and the ayah was not written (archive/campaign-2026-12-15/I1.md #22).
 *  853 words of Warsh. `w`: the word as `c` has it. */
export function idghamForm(printed: string, next: string | undefined, w: string): string | undefined {
  if (!next || !/^[^\u0621-\u064A]*[\u0648\u064A]/.test(next)) return undefined;
  if (/[\u0656\u064D][\u06D6-\u06ED]*$/.test(printed)) return w + 'ي';
  if (/[\u065E\u064C][\u06D6-\u06ED]*$/.test(printed)) return w + 'و';
  return undefined;
}

export function spokenForm(printed: string): string | undefined {
  if (WHAT.test(printed)) return normalizeTranscript(printed) + 'ا';
  // the small ya that is a letter said («يُحْيِۦ» → «يحيي», «ءَات۪يٰنِۦَ» → «آتاني», the ya'at Warsh adds: «اَ۬لدَّاعِۦٓ», «دَعَانِۦ»: 72
  // words of Warsh, 22 of Hafs): c drops it, as it drops the one that only lengthens a «هِۦ», which stays dropped
  const asPrinted = printed;
  printed = printed.replace(/(.)([\u064B-\u0652\u06D6-\u06DC]*)\u06E6/g, (m, c: string, marks: string) => (c === 'ه' ? m : c + marks + 'ي'));
  // …and the small high ya and nun, always letters said (SMALL_LETTER): «اَ۬لنَّبِيٓـِٕۧنَ» → «النبيئين», «نُۨجِے» → «ننجي»
  printed = saidSmall(printed);
  if (printed === asPrinted && !/[\u0670\u0654\u0655\u06D3]|\u0621[\u064E\u06EA]*\u0627|\u0624\u064F?\u0627/.test(printed)) return undefined;
  // the 2026-11-08 data audit (~1 % of the words in every riwaya never exact): «الصلوٰة» → «الصلاة», «رءا» → «رأى»,
  // the KFGQPC hamza mark on its seat («شَيْـًٔا» / «جِئتَ» → «شيئا», «جئت»), «ءال» → «آل»
  const M = '[\u064B-\u0652\u0656-\u065F\u06D6-\u06ED]';
  const rank = (m: string) => (/[\u064D\u0650]/.test(m) ? 3 : /[\u064C\u064F]/.test(m) ? 2 : /[\u064B\u064E]/.test(m) ? 1 : 0);
  const v = normalizeTranscript(
    printed
      // the vocative «يَٰ» joined to its word: its alif is written by every transcript («يا موسى», joined by the tracker:
      // «ياموسي»), where c has the word's last dagger alif as a letter too («ياموسيا»: never exact, 21 words of Warsh)
      .replace(VOCATIVE, '$1َا')
      // the rasm's «ـَٰٓؤُاْ» / «ـَؤُاْ» at a word's end, said and written «ـاء» / «ـأ»: «أَنۢبَٰٓؤُاْ» → «أنباء», «جَزَٰٓؤُاْ» →
      // «جزاء», «يَبْدَؤُاْ» → «يبدأ», «نَبَؤُاْ» → «نبأ» (37 words in each riwaya; 26:5 «فسيأتيهم أنباء…» read right was not
      // followed there, nor by the second ear: a false «أعد» of his 11-09 22:52 audio)
      .replace(/\u0670\u0653?\u0624[\u064E-\u0650]?\u0627[\u06DF\u0652]?(?=[\u06D6-\u06DC]*$)/, 'اء')
      .replace(/\u064E\u0624\u064F?\u0627[\u06DF\u0652]?(?=[\u06D6-\u06DC]*$)/, '\u064Eأ')
      .replace(new RegExp(`\u0631(${M}*)\u0621(${M}*)\u0627(${M}*)$`), 'رأى$3')
      .replace(/\u0648\u0670\u0627?[\u06E1\u0652]?/g, 'ا')
      // a ya that only carries the dagger alif, inside the word: an alif to every transcript («أَدْر۪يٰكَ» → «أدراك»,
      // «ءَات۪يٰنِۦَ» → «آتاني», «هَد۪يٰنَا», «مَوْل۪يٰكُمْ», «اَ۬لتَّوْر۪يٰةِ»: 335–340 words of each riwaya, 232 different ones in
      // Warsh). c has «يا» there and the form below a bare «ي»: «آتاني» was 0.83 and 0.8 against them, never exact, and
      // counted as a word changed, so no guard held on a stretch with one (HANDOFF «Bugs», the dagger-alif forms; the
      // 11-21 live run of his 21:47 audio, 61 s: «فما آتاني», «أعد»). Not a ya with a vowel of its own («القِيَٰمة»,
      // «ءَايَٰت», the vocative), which is a letter; the word's last one stays «ى» («موسى»).
      .replace(/[\u0649\u064A\u06CC\u06D2]\u0670(?=[\u064B-\u065F\u06D6-\u06ED]*[\u0621-\u064A\u0671-\u06D3])/g, 'ا')
      .replace(/[\u0649\u06D2]\u0670(?=[\u064B-\u0652]*\u0629)/g, 'ا')
      .replace(/\u0670/g, '')
      .replace(new RegExp(`\u0640(${M}*)\u0654(${M}*)\u0627`, 'g'), 'آ$1$2')
      .replace(new RegExp(`(${M}*)\u0640(${M}*)([\u0654\u0655])(${M}*)`, 'g'), (_m, before: string, mid: string, hz: string, after: string) => {
        const r = Math.max(rank(mid + after), rank(before));
        return before + (hz === '\u0655' || r === 3 ? 'ئ' : r === 2 ? 'ؤ' : r === 1 ? 'أ' : 'ء') + mid + after;
      })
      .replace(new RegExp(`\u0627(${M}*)\u0654`, 'g'), 'أ$1')
      .replace(new RegExp(`\u0627(${M}*)\u0655`, 'g'), 'إ$1')
      .replace(new RegExp(`\u0648(${M}*)\u0654`, 'g'), 'ؤ$1')
      .replace(/\u06D3/g, 'ئ')
      .replace(/\u064A([\u0652\u06E1])\u0654/g, 'يئ$1') // «شَئْا»: a yaa with sukun, then the hamza («شيئا»)
      .replace(new RegExp(`[\u064A\u0649\u06D2\u06CC](${M}*)[\u0654\u0655]`, 'g'), 'ئ$1')
      .replace(/\u0621[\u064E\u06EA]*\u0627/g, 'آ'),
  );
  return v && !v.includes(' ') ? v : undefined;
}
// The hamza on its seat as the letter of the seat: the transcription writes «ائت», «بئر», «يؤمنون» where a riwaya with
// ibdal has «ايت», «بير», «يومنون». A short word fell under every threshold on that one letter (26:9 «أَنِ اِ۪يتِ» read
// right was never followed: 2026-11-09 22:52 on the phone and again in the 11-10 replay, where it cost a «أعد»).
export const seatFold = (w: string) => (/[ؤئ]/.test(w) ? w.replace(/ؤ/g, 'و').replace(/ئ/g, 'ي') : w);
// The nouns the rasm writes with an open ta («بِنِعْمَتِ اِ۬للَّهِ», «رَحْمَتَ», «سُنَّتَ», «اِ۪مْرَأَتُ»…) and every transcript with «ة»
// (normalized «ه»): the same word, said the same. 2026-11-27 20:57, 440 s: 31:30 read right, «بنعمة» written for
// «بنعمت» was a word changed, and the real «أعد» on the next ayah sent him back to «بِنِعْمَتِ اِ۬للَّهِ» (J4 #17, P2).
const OPEN_TA = new Set('نعمت رحمت سنت امرات شجرت لعنت معصيت كلمت بقيت قرت فطرت جنت ابنت'.split(' '));
const openTa = (w: string) => {
  if (!w.endsWith('ه')) return w;
  const t = w.slice(0, -1) + 'ت'; // (with a conjunction or a preposition before it: «وبنعمت», «لسنت»)
  return [0, 1, 2].some((n) => OPEN_TA.has(t.slice(n)) && /^[وفبل]*$/.test(t.slice(0, n))) ? t : w;
};
// (a word of the range is met again and again by the same heard word while a stretch is placed (placeStretch's fits
// from each start): its value is kept with the word object, whose w, h and v never change once setRange made it. P4)
const simWordMemo = new WeakMap<object, Map<string, number>>();
export const simWord = (w: string, x: { w: string; h?: string; v?: string }) => {
  let memo = simWordMemo.get(x);
  const known = memo?.get(w);
  if (known !== undefined) return known;
  const f = seatFold(w), o = openTa(w);
  const v = Math.max(sim(w, x.w), x.h ? sim(w, x.h) : 0, x.v ? sim(w, x.v) : 0, f !== w ? sim(f, seatFold(x.w)) : 0, o !== w && o === x.w ? 1 : 0);
  if (!memo) simWordMemo.set(x, (memo = new Map()));
  else if (memo.size >= 128) memo.clear();
  memo.set(w, v);
  return v;
};

const SEATS = new Set('اءأإآئؤ'); // the hamza, its seats, the alif the transcription writes or drops («السموات»)
// a hamza seat for the letter of its vowel (Warsh's ibdal is written «يومنون», the transcription writes «يؤمنون»)
// ...and a letter for its emphatic twin, which the transcription swaps freely («وعسيهم» for «وعصيهم», 26:43 read right:
// a «أعد» in the 11-10 replay): no slip of memory changes a word by its emphasis alone
const TWINS = ['سص', 'تط', 'دض', 'ذظ'];
const sameSeat = (x: string, y: string) =>
  (SEATS.has(x) && SEATS.has(y)) || (/[وؤ]/.test(x) && /[وؤ]/.test(y)) || (/[يئ]/.test(x) && /[يئ]/.test(y)) ||
  TWINS.some((t) => t.includes(x) && t.includes(y));
const PREFIX = new Set('يتناأ'); // a first letter it swaps («ينزل» for «ننزل»)
const STOPS = new Set('كتطقبدضج'); // the letters said with a closure: silence inside a word
const FADED = new Set('نهاوي'); // a last letter it loses at a stop («يجأرو»)
// The rest of a phrase a cut inside his speech split off (PositionTracker.splitRest): each word heard at least this near
// its word of the mushaf, the last one nearer, and the letters put together this near the mushaf's words put together
// (12-05 23:36: «إلى الباب» for «لِّأُوْلِے اِ۬لَالْبَٰبِۖ», 0.60 and 0.71 word by word, 0.67 together; «الابصار» for «الالباب»,
// the slip of 3:13's wording, is 0.57; «قالوا» for «قال» 0.60)
const SPLIT_WORD = 0.5, SPLIT_LAST = 0.7, SPLIT_NEAR = 0.6;
/** The heard word differs from the mushaf's only the way the transcription errs (11-09 campaign, the recorded reciters):
 *  a hamza or its seat, an alif written or dropped, the first letter dropped or swapped for a prefix letter, «ال»
 *  dropped or added, a faded last letter. Not a letter changed inside the word («بالتي» for «بالذي»), nor a long vowel
 *  changed or moved (the pattern slips of the mutashabihat: «الغفار» for «الغفور», «قادر» for «قدير»), nor «و» / «ف»
 *  added or dropped at its head («وقال» for «قال»), nor a suffix letter («ربكم» for «ربك»). */
/** Letters spelled one by one are one word: Google writes a surah's opening letters apart («ط س م»: his 11-08 23:02
 *  audio, nothing followed, and «أعد» on 26:1 read right). Only the muqatta'at are spelled letters in the mushaf. */
export function joinLetters(text: string): string {
  const out: string[] = [];
  let run = '';
  for (const w of text.split(' ')) {
    if (w.length === 1 && /[ء-ي]/.test(w)) {
      run += w;
      continue;
    }
    if (run) out.push(run);
    run = '';
    out.push(w);
  }
  if (run) out.push(run);
  return out.join(' ');
}

// The surahs' opening letters as normalizeTranscript writes them (the one-letter ones are not matched at all).
const OPENINGS = new Set(['الم', 'المص', 'الر', 'المر', 'كهيعص', 'طه', 'طسم', 'طس', 'يس', 'حم', 'عسق']);

// ── One word in the mushaf, several in the transcript, or the other way (review R1 §2, X5 2026-12-06) ──
// The tracker follows word for word: a transcript that writes a word of the mushaf as two («ها أنتم» for «هَٰٓأَنتُمْ»,
// «إن ما» for «إِنَّمَا», «لكي لا» for «لِكَيْلَا», «ألف لام ميم» for «الٓمِّٓ»), or two of its words as one («فيما» for «فِے مَا»,
// «ألا» for «أَن لَّا»: the rasm's مقطوع and موصول, which modern spelling writes its own way), left a word that fitted
// nowhere or a word changed: no guard vouched for the stretch, and the ayah's words stayed unread on the screen. His
// sessions: «الف لام» 11-08 00:45, «الف لام را» 11-27 14:11, «الف لام ميم» 12-05 23:36 (none followed: «تلاوة لم
// أتابعها»), «ها انتم هؤلاء» 11-21 23:26, «لكي لا» 10-29 06:13, «ان ما» for «إنما» 10-31 21:20, «فيما» for «فِے مَا»
// 11-02 19:52, «ما لهذا» for «مَالِ هَٰذَا» 11-05. PositionTracker.fit puts the transcript's words as the mushaf has
// them at his place before they are followed; the sounds are the same either way, so no slip is hidden by it.
/** The names of the letters that open surahs, as a transcript writes them (longest first). */
const LETTER_NAMES: [string, string][] = [['الف', 'ا'], ['لام', 'ل'], ['ميم', 'م'], ['صاد', 'ص'], ['راء', 'ر'], ['را', 'ر'], ['كاف', 'ك'], ['هاء', 'ه'], ['ها', 'ه'], ['ياء', 'ي'], ['يا', 'ي'], ['عين', 'ع'], ['طاء', 'ط'], ['طا', 'ط'], ['سين', 'س'], ['حاء', 'ح'], ['حا', 'ح'], ['قاف', 'ق'], ['نون', 'ن']];
const ONE_LETTER: Record<string, string> = { ص: 'صاد', ق: 'قاف', ن: 'نون' };
/** A transcript's word as opening letters: «الف» → «ا», «ميم» → «م», «طاسين» → «طس», «حم» → «حم»; '' when it is not
 *  made of those letters and their names alone. */
export function asLetters(w: string): string {
  let out = '';
  for (let i = 0; i < w.length; ) {
    const n = LETTER_NAMES.find(([name]) => w.startsWith(name, i));
    if (n) [out, i] = [out + n[1], i + n[0].length];
    else if ('المصركهيعطسحقن'.includes(w[i])) out += w[i++];
    else return '';
  }
  return out;
}
/** Two words written as one: one after the other, and as the rasm joins them («من ما» → «مما», «عن ما» → «عما», «أن لا»
 *  → «ألا», «أن لن» → «ألن», «إن لم» → «إلم», «إن ما» → «إما», «أم من» → «أمن», «ها أنتم» → «هأنتم»). */
function joined(a: string, b: string): string[] {
  const out = [a + b];
  if (a.endsWith('ا') && b.startsWith('ا')) out.push(a + b.slice(1));
  const core = a.replace(/^[وف](?=..)/, ''), pre = a.slice(0, a.length - core.length);
  if ((core === 'من' || core === 'عن') && b.startsWith('م')) out.push(pre + core[0] + b);
  if (core === 'ان' && /^(لا|لن|لم|ما)$/.test(b)) out.push(pre + 'ا' + b);
  if (core === 'ام' && b.startsWith('م')) out.push(pre + 'ا' + b);
  return out;
}
/** The small words the rasm writes now joined to the word before them, now apart. */
const JOINED_TAILS = ['ما', 'لا', 'لن', 'لم', 'من'];
/** ...and the particles they join («إن ما», «أن لا», «من ما», «عن ما», «أم من», «في ما», «كل ما», «أين ما», «لكي لا»). */
const SPLIT_HEAD = /^[وف]?(ان|من|عن|ام|في|كل|اين|لكي|كي|بيس|بئس)$/;
/** A word of the mushaf that every transcript writes in several words. */
const SAID_AS: Record<string, string[][]> = { يبنؤم: [['يا', 'ابن', 'ام'], ['يابن', 'ام'], ['يبن', 'ام'], ['يا', 'بن', 'ام']] };
const FIT_NEAR = 6; // words on either side of where a word of the stretch is due
/** Opening letters the transcript wrote as another opening that begins like the place's own, or that it begins («طسم»
 *  for «طس», «الم» for «المص»). `true`: they are taken for the place's own (PositionTracker.openingLetters), read
 *  right, and a stretch that holds them is vouched for against the teacher's «أعد» (F's rule of 2026-11-21). `false`:
 *  the rule is off, the word is read as the transcript wrote it, as before that rule, and the «أعد» is the teacher's
 *  to say. The owner has not decided: the stricter default (the second review of 11-21, M3). «طسم» said in al-Naml is
 *  the known slip of 27:1 (al-Shuʿarāʾ before it and al-Qaṣaṣ after it open «طسم»), and no transcript tells it from
 *  «طس» said right: on 2026-11-19 21:08, 733 s, both hearings wrote «طسم» for a «طس» that the audio holds with no mim
 *  (Whisper «طاسين», Muaalem «طَااسِۦۦۦۦن»). That one finding is all the evidence, and it is in the direction of the
 *  slip itself, so no narrower rule is safe: the teacher, who heard the audio, decides. The other direction (a letter
 *  name the transcript drops) needs no rule: a second ear that wrote the whole opening already reads the stretch
 *  right. (A first cut kept the word followed at its place but never read right: on his quiet 11-09 22:49 audio, «طسم»
 *  written «طس» at 26:1 as the session's first word, that made the word «followed» and un-muted a false «أعد» which
 *  «nothing followed yet» had always held. Off is off.) Never in salat (strict). */
export const OPENINGS_VOUCH: boolean = false;

/** The mushaf's word k is a short word opening with a hamza right after a long vowel stretched to it (madd munfasil: the
 *  word before ends with the madda sign), «وَلَمَّآ أَن», «إِلَّآ أَن», «عَلَيْكُمُۥٓ إِذْ» (599 places in Warsh): the long vowel
 *  runs into the hamza, and a transcript loses the word inside it (X15, 12-06: 29:33 «ولما أن جاءت» read right twice,
 *  11-26 23:30, 801 s and 898 s, written «ولما جاءت…» by the live transcript; the phoneme and CTC models and the second
 *  ear have «أن»). */
function afterMadd(prev: { t?: string } | undefined, W: { w: string; t?: string } | undefined): boolean {
  return !!prev?.t && !!W?.t && /\u0653[\u06D6-\u06DC]*$/.test(prev.t) && W.w.length <= 2 && /^[\u0623\u0625]/.test(W.t);
}

/** How close heard `w` is to a word as this riwaya's mushaf has it, in the spellings a transcript gives it: `c`'s «ءا» is
 *  its «ا» («ءامنوا» / «امنوا»); `c`'s «اا», the madd after a hamza carried to the word before in Warsh («قَدْ كَانَتَ اٰيَٰتِے»,
 *  c «ااياتي»; «اٰيَٰتِنَا», «اَ۬لَاٰيَٰتِ»: where the word has another dagger alif the spoken form drops both), its one alif; the
 *  spoken form; the hamza on any seat. */
function ownSim(w: string, W: { w: string; v?: string }): number {
  const a = W.w.replace(/ءا/g, 'ا');
  if (openTa(w) === W.w) return 1; // («بنعمة» is «بنعمت»: OPEN_TA)
  return Math.max(sim(w, a), a.includes('اا') ? sim(w, a.replace(/اا/g, 'ا')) : 0, W.v ? sim(w, W.v) : 0, sim(seatFold(w), seatFold(W.w)));
}

export function noiseLike(heard: string, own: string): boolean {
  const a = heard, b = own;
  const m = a.length, n = b.length;
  if (!m || !n) return false;
  const d = Array.from({ length: m + 1 }, (_, i) => Array.from({ length: n + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  const head = (s: string, k: number) => k <= 1 && s.startsWith('ال'); // a letter of «ال» at the head
  for (let i = m, j = n; i > 0 || j > 0; ) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1] && d[i][j] === d[i - 1][j - 1]) {
      i--, j--;
    } else if (i > 0 && j > 0 && d[i][j] === d[i - 1][j - 1] + 1) {
      const [x, y] = [a[i - 1], b[j - 1]]; // substitution
      // (the last letter of a long word, ى for the rasm's alif: «تراءى» is how «تَرَٰٓءَا» is written by the transcription;
      // not a short word: «إلى» / «إلا»)
      const tail = i === m && j === n && Math.min(m, n) >= 5 && /[يا]/.test(x) && /[يا]/.test(y);
      if (!(sameSeat(x, y) || tail || (i === 1 && j === 1 && PREFIX.has(x) && PREFIX.has(y)))) return false;
      i--, j--;
    } else if (j > 0 && d[i][j] === d[i][j - 1] + 1) {
      const y = b[j - 1]; // the mushaf's letter not heard
      if (j === 1 && (y === 'و' || y === 'ف')) return false; // the conjunction: a slip («قال» for «وقال»)
      if (!(SEATS.has(y) || head(b, j - 1) || j === 1 || (j === n && FADED.has(y)))) return false;
      j--;
    } else {
      const x = a[i - 1]; // a letter heard that the mushaf has not
      if (i === 1 && (x === 'و' || x === 'ف')) return false;
      if (!(SEATS.has(x) || head(a, i - 1) || i === 1)) return false;
      i--;
    }
  }
  return true;
}

// Google's transcription writes some stretches of recitation in Latin letters (11-09 campaign: 24 of 180 stretches of
// recorded reciters, 30 % of those 1–2 s long: «istamsaka bil urwatil», «fi deen», «Bismillahirrahmanirrahim»). They are
// followed by their consonant skeleton: both scripts reduced to the consonants, the long vowels, hamza and ʿayn dropped,
// «ال» before a sun letter dropped (it is not heard), emphatic and plain letters merged, a doubled letter as one.
const SK_AR: Record<string, string> = { ب: 'b', ت: 't', ث: 's', ج: 'j', ح: 'h', خ: 'k', د: 'd', ذ: 'z', ر: 'r', ز: 'z', س: 's', ش: 'x', ص: 's', ض: 'd', ط: 't', ظ: 'z', غ: 'g', ف: 'f', ق: 'k', ك: 'k', ل: 'l', م: 'm', ن: 'n', ه: 'h', و: 'w', ي: 'y' };
const SUN = new Set('تثدذرزسشصضطظلن');
const skAdd = (s: string, c: string) => (c && s[s.length - 1] !== c ? s + c : s);
/** An Arabic word (normalized) as its consonant skeleton. */
export function skeletonAr(word: string): string {
  let w = word;
  const m = w.match(/^([وفبكل]?)ال(.)/);
  if (m && SUN.has(m[2])) w = m[1] + w.slice(m[1].length + 2);
  let out = '';
  for (let i = 0; i < w.length; i++) {
    if ((w[i] === 'و' || w[i] === 'ي') && i > 0) continue; // a long vowel (a consonant و/ي inside is lost too: tolerated)
    out = skAdd(out, SK_AR[w[i]] ?? '');
  }
  return out;
}
/** A Latin transliteration as the same skeleton. */
export function skeletonLatin(text: string): string {
  const t = text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/sh/g, 'x').replace(/kh/g, 'k').replace(/gh/g, 'G').replace(/dh/g, 'z').replace(/th/g, 's').replace(/ph/g, 'f');
  const map: Record<string, string> = { b: 'b', p: 'b', t: 't', j: 'j', g: 'j', G: 'g', h: 'h', k: 'k', q: 'k', c: 'k', d: 'd', z: 'z', r: 'r', s: 's', x: 'x', f: 'f', v: 'f', l: 'l', m: 'm', n: 'n', w: 'w', y: 'y' };
  let out = '';
  for (const word of t.split(/[^a-zG]+/).filter(Boolean)) {
    for (let i = 0; i < word.length; i++) {
      if ((word[i] === 'w' || word[i] === 'y') && i > 0) continue;
      out = skAdd(out, map[word[i]] ?? '');
    }
  }
  return out;
}

/**
 * A farsh word whose Hafs form the live transcript writes only when he reads it so (campaign 2026-11-09, agent A):
 * a consonant or the word's make-up differs («نغفر»/«يغفر», «تعملون»/«يعملون», «عباد»/«عند»). Not the hamza
 * («يومنون»/«يؤمنون»: every transcriber writes the Hafs hamza for Warsh's ibdal, 13/13 on the user's sessions), not a
 * spelling («اامن»/«ءامن», «جزاؤا»/«جزاء», «بلقاء»/«بلقاي», «كلمه»/«كلمت», «وجنا»/«وجني»), not a long vowel alone
 * («ملك»/«مالك»: Gemini wrote «مالك» for Husary's «ملك»; «يخادعون»/«يخدعون» is of that kind too, agent E 11-09: it
 * was this comment's own first example until 2026-11-21). Both words as normalizeTranscript writes them.
 */
export function robustFarsh(own: string, hafs: string): boolean {
  const ortho = (w: string) => w.replace(/^(و|ف|ب|ل|ك|و?ل|و?ب|و?ف)?اا/, (_m, p?: string) => (p ?? '') + 'ءا');
  if (ortho(own) === hafs || ortho(hafs) === own) return false;
  if (SAME_SOUND.has(`${own} ${hafs}`)) return false;
  // the hamza on its seat or none, the seat itself (ؤا / ء), the rasm's ya after a long alif, the end's ta, the alif maqsura
  const spelling = [hamzaFold, (w: string) => w.replace(/[ؤئء]/g, '').replace(/اي$/, 'ا').replace(/ا+/g, 'ا').replace(/[ته]$/, 'ه').replace(/ي$/, 'ا')];
  return spelling.every((f) => {
    const [a, b] = [f(own), f(hafs)];
    return a !== b && a.replace(/ا/g, '') !== b.replace(/ا/g, '');
  });
}
/** The hamza as its seat's letter, or none (the transcript writes «يؤمنون» and «يومنون» alike). */
const hamzaFold = (w: string) => w.replace(/ؤ/g, 'و').replace(/ئ/g, 'ي').replace(/ء/g, '').replace(/ا+/g, 'ا');
/** Spelt apart, read alike: «إِيلَٰفِهِمْ» / «إِۦلَٰفِهِمْ» (106:2: both read the ya). */
const SAME_SOUND = new Set(['ايلافهم الافهم', 'ايلفهم الافهم']);

/** A robust farsh word as heard: in Hafs's form (`hafs`) or in the riwaya's own; `own` as the mushaf prints it. */
export interface FarshHeard {
  hafs: boolean;
  heard: string;
  own: string;
  ayah: { id: number; s: number; a: number };
}

/** Where a printed word reads otherwise in Hafs (user 2026-11-09: on a riwaya difference the writing marks only the
 *  differing letter or two, in place): [from, to) ranges of `printed`, each a letter with its marks. `own` and `hafs` as
 *  normalizeTranscript writes them. A letter Hafs has more marks the letter it comes before (after, at the word's end).
 *  The whole word when its letters cannot be lined up with `own`. */
export function riwayaMarks(printed: string, own: string, hafs: string): [number, number][] {
  const letters: { n: string; from: number; to: number }[] = [];
  for (let i = 0; i < printed.length; i++) {
    const n = normalizeTranscript(printed[i]);
    if (n) letters.push({ n, from: i, to: i + 1 });
    else if (letters.length) letters[letters.length - 1].to = i + 1;
  }
  const a = letters.map((l) => l.n).join('');
  if (a !== own || !letters.length) return [[0, printed.length]];
  const b = hafs;
  // edit distance, then the way back: the letters of `a` changed or dropped, and where Hafs adds one
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i ? (j ? 0 : i) : j)));
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  const marked = new Set<number>();
  for (let i = a.length, j = b.length; i > 0 || j > 0; ) {
    if (i && j && d[i][j] === d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)) {
      if (a[i - 1] !== b[j - 1]) marked.add(i - 1);
      i--, j--;
    } else if (i && d[i][j] === d[i - 1][j] + 1) marked.add(--i);
    else marked.add(Math.min(i, a.length - 1)), j--;
  }
  const out: [number, number][] = [];
  for (const k of [...marked].sort((x, y) => x - y)) {
    const last = out[out.length - 1];
    if (last && last[1] === letters[k].from) last[1] = letters[k].to;
    else out.push([letters[k].from, letters[k].to]);
  }
  return out;
}

/** The ayat he read last in one run (play_recitation's last_read). */
export interface ReadRun {
  s: number;
  from: number;
  to: number;
}

/** A stretch of ayat from..to joins the run when it starts inside it or right after it (a repetition stays inside). */
export function readRunAfter(run: ReadRun | null, s: number, from: number, to: number): ReadRun {
  return run && run.s === s && from >= run.from && from <= run.to + 1 ? { ...run, to: Math.max(run.to, to) } : { s, from, to };
}

/** Follows the reciter through the reference range using the live input transcription. */
/** How far behind his place (words) a stretch about to be followed ahead is first looked for: said again. */
const NEAR_BEHIND = 24;

export class PositionTracker {
  // idx → index in ayat; t: the word as printed; h: the word as Hafs reads it, where this riwaya differs (farsh); r: a
  // farsh the transcript keeps (robustFarsh)
  private words: { w: string; idx: number; t?: string; h?: string; r?: boolean; v?: string; pk: number }[] = [];
  private ptr = 0;
  private pending = '';
  ayat: Ayah[] = [];
  /** Set when a stretch was found further on than where the reciter was: the ayat in between were left out. */
  skipped: { from: Ayah; to: Ayah; moved: boolean } | null = null;
  // Where he was before a slip into a similar ayah further on (-1: none), and the ayah he slipped into. Until he
  // goes back, or reads on past that ayah, a fath is the words after the place he slipped from.
  private slipFrom = -1;
  private slipTo = -1;
  private slipMark: { at: number; trail: number } | null = null; // the tracker when a «أعد» set slipFrom (slipAt)
  /** The last stretch of 3+ words read in order at the place: a fath may be built from it. */
  onTrack = true;
  matched = 0; // words matched since the range was opened
  reached = 0; // furthest word reached since the range was opened
  seen = 0; // words heard, and those that matched the text (nearly) exactly
  exact = 0;
  jumps = 0; // moves forward past text: words left out, or a move to another place
  hafs = 0; // words that reached a farsh word in its Hafs form rather than this riwaya's (a possible slip)
  odd = 0; // words matched but not exact whose difference is not the transcription's kind (noiseLike): a possible slip
  /** Every word matched, in order (index into the range's words; setRange starts it again): the words the mushaf mode
   *  writes on a hidden page. */
  hits: number[] = [];
  /** The robust farsh words heard, each in Hafs's form or in this riwaya's own (rung 0 of the riwaya check, campaign
   *  2026-11-09): the session takes them (takeFarsh) and asks once when he reads Hafs's. */
  private farsh: FarshHeard[] = [];
  /** Every word heard since the range was opened, in order: the mushaf's word it was followed at, or -1 (it fits
   *  nowhere near); `loose`: the places in the trail followed but not as the mushaf has the word (another word that
   *  looks like it, Hafs's form). What since() reads: where he left the text, and whether he went back and read it right. */
  private trail: number[] = [];
  private said: string[] = []; // the words themselves, beside the trail
  private loose = new Set<number>();
  /** His place was given (startAt: a resume, the ayah he chose): a first word further on is a skip. Not given (a range
   *  opened at a surah's start): where he began (since()). */
  private placeGiven = false;
  /** The stretch being heard, as it comes in pieces (two words a piece on average): its words, and his place when it
   *  began. A piece alone is too short to be placed; the stretch so far is (11-09 23:14: back to 26:60 after «أعد»,
   *  read right in pieces of two and three words, and only «موسى» was followed, at the wrong ayah). */
  private tail: string[] = [];
  private tailAt = 0;
  private placing = 0; // words of the stretch being placed that are on the trail already (its earlier pieces)
  private better = -1; // …and how many of them the pieces followed in order: placed where it was only if that reads better
  private placed = false; // placeStretch found the stretch a place
  /** placeStretch followed the stretch just behind him, where it reads better than at the place ahead it would have
   *  jumped to: said again, no move past text (feed counts its words as read there, not as a jump). */
  private reread: { hit: number; exact: number } | null = null;
  /** A stretch's last word that is only the head of the mushaf's word there: the app's own cut fell inside the word
   *  (a stretch is cut at a dip of 200 ms, which a soft consonant makes), and the transcript writes what it got of it.
   *  2026-11-19 21:08, 183 s: «إني أخاف عليكم | عذاب يوم عظيم» read in one breath, cut after «عليكـ»; both hearings
   *  wrote «عليك», no guard could vouch for the stretch, and «أعد» played. 22:13, 14 s: «ويجعل» for «ويجعلكم». Such a
   *  word counts as read while it is the last one heard (shortAt, its place on the trail), and for good once the next
   *  cut finds it still the last (shortKept): a word after it in the same stretch means it was not the cut's doing.
   *  shortOdd: it would have counted as a word changed (odd), which is put back if it turns out not to be the last.
   *  And only when the cut was a dip inside continuous speech (`dip`): a real slip has the same shape («كتب عليك» for
   *  «عليكم», «قال» for «قالوا»), and a reciter who says the wrong word often stops right after it. A word the cut
   *  itself clipped is followed by his voice at once (the cases above: 200–300 ms of quiet); a word he stopped on is not.
   *  Not forgiven, it stays followed at its place as a word changed (loose, odd), where it is the teacher's to judge. */
  private shortAt = -1;
  private shortOdd = false;
  /** The cut that ended the stretch whose words are coming in was a dip inside continuous speech: his voice was back
   *  within a moment (the session says so, from the mic: session.ts HEAD_DIP_MS; the second ear's reading is given the
   *  session's answer). False until told: a last word cut short is then not taken as read (the second review of
   *  2026-11-21, M3: forgiven at every cut, «…كتب عليك» before a real pause was muted as a breath). */
  dip = false;
  /** The stretch whose words come in began at a cut inside his speech: the cut before it was a dip (`dip` as it stood
   *  when the next cut was made, cut()). Its words may be the rest of the phrase that cut fell in (splitRest). */
  private split = false;
  /** The last stretch read as the rest of a phrase a cut split (splitRest): what was heard and the range's words it was
   *  read at [from, to), for the session's event; the session takes it (null once told). */
  splitRead: { said: string; from: number; to: number } | null = null;
  private shortKept = new Set<number>();
  private tailOf = -1; // the range's word whose head ended the stretch last cut: its tail may open the next one
  private tailRest = ''; // …and the letters of it the head left unsaid («كم» of «ربكم» after «رب»)
  /** The next word heard opens a stretch (the transcript of the stretch just cut comes after its cut). The cut can fall
   *  on a word's first sound as it can inside its last word: «نحيي» for «لنحيي» at 25:49 (HANDOFF «Bugs»). A stretch's
   *  first word that is the mushaf's word at its place but for its first letter counts as read, as a last word cut short
   *  does (shortKept). Never a «و» or «ف» left out: that is the conjunction, a slip of his («قال» for «وقال»). */
  private opens = false;
  /** In salat (the session says so before each chunk it feeds, and the second ear for its own reading): nothing counts
   *  as read that the transcript did not write as the mushaf has it. A last word cut short, a first word missing its
   *  first letter, the opening letters of another surah, a short word dropped as a clipped word's tail: each of these
   *  rules also takes a real slip of its shape as read («ولم» for «أولم», «ذلك» for «كذلك», «عليك» for «عليكم», «طسم»
   *  for «طس»), and salat's rules are never loosened (owner; the second review of 2026-11-21, M1: each of them had
   *  muted the «سبحان الله» as «breath»). Then none of them is applied: the tracker reads as it did before them. */
  strict = false;
  /** Words of the mushaf another transcription of the same audio wrote as the mushaf has them (the second ear's reading
   *  is given the first hearing's, ear.ts): a word this one wrote at such a place as a word that only looks like it is
   *  not held against him (since()). Empty for the session's own tracker. */
  held: Set<number> = new Set();
  /** …and the mushaf's word pairs, when given: a word of this transcript that pairs with its neighbour as another place's
   *  wording is held against him all the same (heldAt). */
  heldPairs: Set<string> | null = null;
  /** A stretch followed further back than the word loop looks (placeStretch: «a deliberate return»), whose first word
   *  was also the word due at his place: his place then, where that stretch's words begin on the trail, and the word he
   *  had to go back to then. A return to an ayah behind him and a slip into it, when it opens like the words due, read
   *  the same; what tells them apart is the teacher's «أعد» (undoBack). */
  private backFrom: { ptr: number; trail: number; slip: number } | null = null;

  /** `w` is the head of the mushaf's word k, three letters at least and most of the word, one to three letters short.
   *  Or two letters, half the word at least, when what is missing begins with a stop: the cut is made at a dip of 200 ms,
   *  which the closure of a «ك» or a «ط» is in a slow recitation («عليـ|ـكم», «ويجعلـ|ـكم», «المضـ|ـطر», «أحـ|ـطت» in his 11-19
   *  audio). «…ما خلق لكم رب | كم من أزواجكم» (21:08, 386 s) came as «…لكم رب» from both hearings in every live run of
   *  11-21, and the teacher's «أعد» at that cut was played in three of six. Not «له» for «لهم», «من» for «منهم». Not a
   *  surah's whole opening either: «الم» for «المر» or «المص» is the other surahs' opening, said whole, not a word cut
   *  short (2026-12-05 23:36, 13:1 read «ألف لام ميم» with no «را»: a real «أعِد»; OPENINGS_VOUCH, M3b). */
  private headOf(w: string, k: number): boolean {
    const W = this.words[k];
    if (!W || w.length < 2 || (OPENINGS.has(w) && OPENINGS.has(W.w))) return false; // («الم» of «الملك» is a head: Codex #4, X27)
    return [W.w.replace(/ءا/g, 'ا'), W.v].some(
      (f) => !!f && f.length > w.length && f.length - w.length <= 3 && (f.startsWith(w) || seatFold(f).startsWith(seatFold(w))) &&
        (w.length >= 3 ? w.length >= f.length * 0.55 : w.length >= f.length * 0.5 && STOPS.has(f[w.length])),
    );
  }

  /** `w` is the mushaf's word k without its first letter (not a conjunction), three letters of it at least. */
  private tailless(w: string, k: number): boolean {
    const W = this.words[k];
    if (!W || w.length < 3) return false;
    return [W.w.replace(/ءا/g, 'ا'), W.v].some((f) => !!f && f.length === w.length + 1 && !'وف'.includes(f[0]) && (f.endsWith(w) || seatFold(f).endsWith(seatFold(w))));
  }

  /** The word at trail index i was cut short by a cut (see shortAt): read, as far as anyone can tell. */
  private forgiven(i: number): boolean {
    return !this.strict && (this.shortKept.has(i) || (this.dip && this.pendingShort() === i));
  }

  /** The last word heard, when it is only the head of its word and no cut has settled it yet: its place on the trail (-1: none). */
  private pendingShort(): number {
    return this.shortAt >= 0 && this.shortAt === this.trail.length - 1 ? this.shortAt : -1;
  }

  /** That word as he said it and the word of the range it is the head of: for the session's event at the next cut. */
  cutShort(): { said: string; k: number } | null {
    const i = this.pendingShort();
    return i < 0 || this.strict ? null : { said: this.said[i], k: this.trail[i] };
  }

  /** How many words heard since the mark were cut short by a cut. */
  private shortSince(m: { trail?: number }): number {
    if (m.trail === undefined || this.strict) return 0;
    let n = this.dip && this.pendingShort() >= m.trail ? 1 : 0;
    for (const i of this.shortKept) if (i >= m.trail) n++;
    return n;
  }

  /** Words heard since the mark that are the mushaf's own at their place (a last word cut short by the cut among them). */
  exactSince(m: { exact: number; trail?: number }): number {
    return this.exact - m.exact + this.shortSince(m);
  }

  /** A word heard, onto the trail: followed at word k of the range (-1: nowhere), as the mushaf has it or not. */
  private walked(w: string, k: number) {
    // a word after one taken as cut short, in the same stretch: that one was not the stretch's last
    if (this.shortAt >= 0 && this.shortAt === this.trail.length - 1) {
      if (this.shortOdd) this.odd++;
      this.shortAt = -1;
    }
    this.trail.push(k);
    this.said.push(w);
    if (k >= 0 && this.strays(w, k)) this.loose.add(this.trail.length - 1);
  }

  /** Heard `w` at word k: not that word as the mushaf has it (the transcription's own kind of difference apart), or
   *  Hafs's form of it. */
  private strays(w: string, k: number): boolean {
    const W = this.words[k];
    const own = ownSim(w, W);
    const noise = own >= 0.88 || noiseLike(w, W.w) || (!!W.v && noiseLike(w, W.v));
    return !noise || (!!W.h && sim(w, W.h) > own);
  }

  private trim(n: number) {
    this.trail.length = Math.min(this.trail.length, Math.max(0, n));
    this.said.length = this.trail.length;
    for (const i of [...this.loose]) if (i >= this.trail.length) this.loose.delete(i);
    for (const i of [...this.shortKept]) if (i >= this.trail.length) this.shortKept.delete(i);
    if (this.shortAt >= this.trail.length) this.shortAt = -1;
    if (this.backFrom && this.backFrom.trail >= this.trail.length) this.backFrom = null;
  }

  /** The words (index into the range's words) last heard in Hafs's form at a robust farsh: his line marks their
   *  differing letters (wordAt). Read again in this riwaya's form, the mark goes. */
  private hafsAt = new Set<number>();

  /** The opening letters at his place, as the mushaf has them, when the transcript wrote the letters of another opening
   *  that begins like it or that it begins («طسم» for «طس», «الم» for «المص»). The transcription cannot tell them apart:
   *  al-Naml's «طس» said right (2026-11-19 21:08, 733 s; Whisper «طاسين», Muaalem «طَااسِۦۦۦۦن», no mim) was written «طسم»
   *  by the live transcript and «ط س م» by the second ear, and «أعد» played; he then tried al-Shuʿarāʾ's wording. Only
   *  where the mushaf has opening letters within two words of his place. */
  private openingLetters(text: string): string {
    let own = '';
    for (let k = Math.max(0, this.ptr - 2); k <= this.ptr + 2 && k < this.words.length && !own; k++) {
      const W = this.words[k];
      if (OPENINGS.has(W.w) && (k === 0 || this.words[k - 1].idx !== W.idx || OPENINGS.has(this.words[k - 1].w))) own = W.w;
    }
    if (!own || this.strict || !OPENINGS_VOUCH) return text;
    return text
      .split(' ')
      .map((w) => (w !== own && OPENINGS.has(w) && (w.startsWith(own) || own.startsWith(w)) ? own : w))
      .join(' ');
  }

  /** The range's words that are a surah's opening letters (index into words). */
  private openings = new Set<number>();
  private forms(k: number): string[] {
    const W = this.words[k];
    if (!W) return [];
    const a = W.w.replace(/ءا/g, 'ا');
    return [W.w, ...(a !== W.w ? [a] : []), ...(W.v ? [W.v] : [])];
  }
  /** `s` is the mushaf's word k, letter for letter (in one of the forms a transcript writes it in). */
  private isWord(k: number, s: string): boolean {
    return this.forms(k).some((f) => seatFold(f) === seatFold(s));
  }

  /** The transcript's words as the mushaf has them where he is due (`from`: the word due when the text begins), when
   *  the two write the same sounds in another number of words:
   *  - a surah's opening letters said by their names, or letter by letter: the mushaf's one word;
   *  - two words that make one word of the mushaf there («إن ما» / «إِنَّمَا», «ها أنتم» / «هَآنتُمْ», «يا ابن أم» / «يَبْنَؤُمَّ»): joined;
   *  - one word that is two of the mushaf's there («فيما» / «فِے مَا», «ألا» / «أَن لَّا»): the two;
   *  - «ما لهذا» for «مَالِ هَٰذَا», the lam the rasm leaves with «ما».
   *  Each only where the mushaf has that writing nearer to the word due (FIT_NEAR) than the transcript's own. */
  private fit(text: string, from = this.ptr): string {
    const ws = text.split(' ').filter(Boolean);
    const W = this.words;
    if (!W.length || !ws.length) return text;
    const out: string[] = [];
    let n = 0; // the words so far (two letters or more: the others are not followed)
    const push = (...xs: string[]) => {
      for (const x of xs) {
        out.push(x);
        if (x.length >= 2) n++;
      }
    };
    words: for (let i = 0; i < ws.length; ) {
      const e = from + n, lo = Math.max(0, e - FIT_NEAR), hi = Math.min(W.length, e + FIT_NEAR + 1);
      const a = ws[i], b = ws[i + 1];
      // (the nearest word of the mushaf that passes, as its distance from the word due and its index)
      const near = (ok: (k: number) => boolean): [number, number] => {
        let d = Infinity, at = -1;
        for (let k = lo; k < hi; k++) if (Math.abs(k - e) < d && ok(k)) [d, at] = [Math.abs(k - e), k];
        return [d, at];
      };
      // opening letters, by their names or one by one
      for (let k = Math.max(0, e - 2); k < Math.min(W.length, e + 3) && this.openings.size; k++) {
        if (!this.openings.has(k)) continue;
        const own = W[k].w;
        let letters = '', j = i;
        while (j < ws.length && letters.length < own.length) {
          const l = asLetters(ws[j]);
          if (!l || !own.startsWith(letters + l)) break;
          letters += l;
          j++;
        }
        if (letters !== own || (j - i === 1 && a === own && !W[k].v)) continue;
        push(W[k].v ?? own);
        i = j;
        continue words;
      }
      // a word of the mushaf that is several words said
      for (let k = lo; k < hi; k++) {
        const seq = (SAID_AS[W[k].w] ?? []).find((q) => q.every((w, j) => ws[i + j] === w));
        if (!seq) continue;
        push(W[k].w);
        i += seq.length;
        continue words;
      }
      if (b !== undefined) {
        // two words for one of the mushaf's
        const J = joined(a, b).map(seatFold);
        // («أن لا» is «أَلَّا», never the exception «إِلَّا»: «لا إله أن لا هو» is a slip; Codex on int-1206 #2, X27)
        const anLa = a.replace(/^[وف](?=..)/, '') === 'ان' && b === 'لا';
        const [dJ, kJ] = near((k) => this.forms(k).some((f) => J.includes(seatFold(f))) && !(anLa && /^[وف]?\u064E?\u0625/.test(W[k].t ?? '')));
        const [dP] = near((k) => this.isWord(k, a) && this.isWord(k + 1, b));
        if (dJ < dP) {
          push(this.forms(kJ).find((f) => J.includes(seatFold(f)))!);
          i += 2;
          continue;
        }
        // «مَالِ هَٰذَا»: «ما لهذا»
        const [dL, kL] = near((k) => /^ف?مال$/.test(W[k].w) && a === W[k].w.slice(0, -1) && this.forms(k + 1).some((f) => seatFold('ل' + f.replace(/^ال/, 'ل')) === seatFold(b)));
        if (dL < dP) {
          push(W[kL].w, this.forms(kL + 1).find((f) => seatFold('ل' + f.replace(/^ال/, 'ل')) === seatFold(b))!);
          i += 2;
          continue;
        }
      }
      // one word for two of the mushaf's
      if (a.length >= 3) {
        const A = seatFold(a);
        const two = (k: number) => {
          for (const x of this.forms(k)) for (const y of this.forms(k + 1)) if (x.length >= 2 && y.length >= 2 && joined(seatFold(x), seatFold(y)).includes(A)) return [x, y];
          return null;
        };
        const [dS, kS] = near((k) => !!two(k));
        const [dW] = near((k) => this.isWord(k, a));
        if (dS < dW) {
          push(...two(kS)!);
          i++;
          continue;
        }
      }
      push(a);
      i++;
    }
    return out.join(' ');
  }

  /** The last words of the text so far (`tail`) may be the first of the several words a transcript writes for one word
   *  of the mushaf due there (`at`): the opening letters' names so far («الف لام» of «الٓمِّٓ»), or a word that makes
   *  the mushaf's with a small word after it («إن» of «إِنَّمَا», «لكي» of «لِكَيْلَا», «ها» of «هَآنتُمْ», «ما» of «مَالِ»). feed
   *  keeps them until the next word comes, as it keeps a «يا». Never a word that is the mushaf's own there. `near`: the
   *  words on either side of `at` it may be. */
  private opensWord(tail: string[], at: number, near = 1): boolean {
    const W = this.words;
    const ks = [at - 1, at, at + 1].filter((k) => k >= 0 && k < W.length && Math.abs(k - at) <= near);
    if (tail.length === 1 && ks.some((k) => this.isWord(k, tail[0]))) return false;
    const letters = tail.map(asLetters);
    // (a word that is a whole opening is no piece: «طس» for «طسم» stays the teacher's to judge, OPENINGS_VOUCH; nor are
    // names that spell one: «ألف لام ميم» is 2:1's «الم» said whole, not the head of 13:1's «المر»: 12-05 23:36, no «را»)
    if (letters.every(Boolean) && !tail.some((w) => OPENINGS.has(w)) && !OPENINGS.has(letters.join('')) && ks.some((k) => this.openings.has(k) && W[k].w.length > letters.join('').length && W[k].w.startsWith(letters.join('')))) return true;
    if (ks.some((k) => (SAID_AS[W[k].w] ?? []).some((q) => q.length > tail.length && tail.every((w, j) => q[j] === w)))) return true;
    if (tail.length !== 1) return false;
    // (the particles alone: «ربك» is a clipped «رَبِّكُمَا», never «ربك ما», w-kou-055 55:13)
    const a = tail[0], tails = a === 'ها' ? ['انتم'] : SPLIT_HEAD.test(a) ? JOINED_TAILS : [];
    return ks.some((k) =>
      tails.some((y) => joined(a, y).some((j) => this.isWord(k, j))) ||
      (a === 'وي' && W[k].w.startsWith('ويك')) || (/^ف?مال$/.test(W[k].w) && a === W[k].w.slice(0, -1)));
  }

  /** The range's words that hold the vocative «يا» joined to them (VOCATIVE), in every form a transcript may write once
   *  its «يا» and the word after it are put together (joinVocative). */
  private vocative = new Set<string>();

  /** «يا موسى», «يا أيها», «ويا قوم»: two words in every transcript, one in the mushaf. Followed word by word, «يا»
   *  fitted nowhere and the word after it reached its place only by its tail («موسي» against «ياموسيا», never exact): no
   *  guard could vouch for a stretch that holds one, nor could the second ear (2026-11-19 21:08, 969 s and 999 s: 27:10
   *  read right twice after a «أعد», «second ear: … not right (not read: «يَٰمُوس۪ىٰ»)», «أعد» played both times). A «يا»
   *  (or «ويا», «فيا») is put together with the word after it when the two make a word of the range. */
  private joinVocative(text: string): string {
    if (!this.vocative.size || !/(^| )[وف]?يا /.test(text)) return text;
    const ws = text.split(' ');
    const out: string[] = [];
    for (let i = 0; i < ws.length; i++) {
      const w = ws[i], next = ws[i + 1];
      if (next && next.length >= 2 && /^[وف]?يا$/.test(w)) {
        const both = w + next;
        if (this.vocative.has(both) || [...this.vocative].some((v) => sim(both, v) >= 0.85)) {
          out.push(both);
          i++;
          continue;
        }
      }
      out.push(w);
    }
    return out.join(' ');
  }

  /**
   * A whole stretch (the transcript arrives per stretch): where in the range does it fit best? If clearly
   * further on than the current place, the reciter jumped (often to a similar ayah) and left ayat out.
   */
  private placeStretch(ws: string[]): void {
    if (ws.length < 4) return;
    // start: the first word that fits (the search from k looks up to 6 words ahead for it)
    const fits = (k: number) => {
      let hit = 0, j = k, start = k;
      const at: number[] = [], said: string[] = [], per: number[] = [];
      for (const w of ws) {
        let found = -1;
        for (let t = j; t < Math.min(j + (hit ? 3 : 6), this.words.length); t++) {
          if (simWord(w, this.words[t]) >= 0.8) { if (!hit) start = t; hit++; j = t + 1; at.push(t); said.push(w); found = t; break; }
        }
        per.push(found);
      }
      return { hit, start, end: j, at, said, per };
    };
    const took = (f: { at: number[]; said: string[]; per: number[] }) => {
      if (this.slipFrom >= 0 && f.at.includes(this.slipFrom)) this.slipFrom = -1; // read again from where he left it
      this.hits.push(...f.at);
      f.at.forEach((k, i) => this.heardFarsh(f.said[i], k));
      // the stretch's words on the trail: each where it was placed (its pieces, already there, are taken back first)
      this.trim(this.trail.length - this.placing);
      f.per.forEach((k, i) => this.walked(ws[i], k));
      const end = f.per[ws.length - 1];
      if (!this.strict && end >= 0 && !this.exactly(ws[ws.length - 1], end) && this.headOf(ws[ws.length - 1], end)) [this.shortAt, this.shortOdd] = [this.trail.length - 1, false];
      // ...and the words heard just before it that the mushaf has just before its place: a first piece cut off from the
      // stretch («فأتبعوهم مشرقين» | «فلما تراءى الجمعان…», back at 26:60 after a «أعد»: 11-09 23:14) is his reading too
      const head = this.trail.length - ws.length;
      for (let j = head - 1, k = f.at[0] ?? 0; j >= Math.max(0, head - 6) && k > 0 && this.trail[j] < 0 && simWord(this.said[j], this.words[k - 1]) >= 0.8; j--) {
        k--;
        this.trail[j] = k;
        this.hits.push(k);
        if (this.strays(this.said[j], k)) this.loose.add(j);
      }
      this.placed = true;
    };
    const here = fits(Math.max(0, this.ptr - 3));
    if (here.hit >= ws.length * 0.5) {
      // continues where it was. Word by word it may still have been led astray (one wrong word matched eight words on,
      // and the ayah read again right after it was followed nowhere: the 11-10 replay of 23:10, 88–95 s): then the
      // stretch is taken as it reads here
      if (this.better >= 0 && here.hit > this.better) {
        this.ptr = here.end;
        took(here);
      }
      return;
    }
    const enough = (f: { hit: number; start: number }) => f.start >= 0 && f.hit >= Math.max(4, ws.length * 0.7);
    const none = { hit: 0, start: -1, end: 0, at: [] as number[], said: [] as string[], per: [] as number[] };
    if (this.matched < 6) {
      // The starting place is not confirmed yet (a range opened at the surah's start, or a quick restart where the
      // last session stopped, while he reads elsewhere in it): go where the stretch clearly fits, ahead or behind,
      // unless it fits as well somewhere else (a refrain). Not a skip: he had not started here.
      let best = none;
      const all: ReturnType<typeof fits>[] = [];
      for (let k = 0; k < this.words.length; k++) {
        const f = fits(k);
        all.push(f);
        if (f.hit > best.hit) best = f;
      }
      if (!enough(best) || all.some((f) => f.hit >= best.hit && Math.abs(f.start - best.start) > 8)) return;
      this.ptr = this.reached = best.end;
      this.matched += best.hit;
      took(best);
      return;
    }
    let best = none;
    // from where `here` stopped looking (a start up to ptr+2), nearest first: a phrase found again further on loses
    // to the same phrase just after a few words the transcript dropped (from ptr+8, 24:49 won over 24:46, 2026-11-02)
    for (let k = this.ptr + 3; k < this.words.length; k++) {
      const f = fits(k);
      if (f.hit > best.hit) best = f;
    }
    // Back to where he was before a slip into a similar ayah further on (after «أعد»): the ayah he slipped from,
    // with the one before and after it. Its opening words may fit the similar ayah just as well, so this place
    // goes first.
    if (this.slipFrom >= 0) {
      const ayahOf = (i: number) => this.words[Math.min(i, this.words.length - 1)].idx;
      const at = ayahOf(this.slipFrom);
      let back = none;
      for (let k = 0; k < this.words.length && this.words[k].idx <= at + 1; k++) {
        if (this.words[k].idx < at - 1) continue;
        const f = fits(k);
        if (f.hit > back.hit) back = f;
      }
      // (here three words of four do: going back to the slip's own ayah is what he does after «أعد», and the word loop
      // alone took «أن اضرب بعصاك الحجر», back at 26:63, to the «إن» of 26:67: 11-09 23:14 replayed, 31 s)
      const backEnough = enough(back) || (back.start >= 0 && back.hit >= 3 && back.hit >= ws.length * 0.7);
      if (backEnough && back.hit >= best.hit) {
        this.ptr = this.reached = back.end; // what he read in the similar ayah was never reached
        this.slipFrom = -1;
        took(back);
        return;
      }
    }
    if (enough(best)) {
      // Before a jump ahead: the same words just behind him, where they read better, or as well and nearer. He said
      // again what he had just read. 2026-11-26 23:55, 324 s: «وما يجحد بآياتنا إلا الكافرون», 29:47's ending, said
      // again from the opening of 29:48, was taken as 29:49's «…إلا الظالمون» (4 of 5 words, the look ahead from ptr+3
      // never saw the exact words five behind): «skip 29:47→29:49» and a false «أعد». 11-22 23:33, 51 s: after the
      // «أعد» on «وما أنت…» he read «فأت بآية إن كنت | ما أنت إلا بشر مثلنا», 26:154 right, and its head went to the
      // twin 26:186 «وما أنت…» again (J1 #7).
      let near = none;
      for (let k = this.ptr - 4; k >= Math.max(0, this.ptr - NEAR_BEHIND); k--) {
        const f = fits(k);
        if (f.hit > near.hit && f.end <= this.ptr + 1) near = f; // nearest first
      }
      if (near.hit > best.hit || (near.hit === best.hit && near.hit > 0 && this.ptr - near.end < best.start - this.ptr)) {
        this.ptr = near.end;
        took(near);
        this.reread = { hit: near.hit, exact: near.at.filter((k, i) => this.exactly(near.said[i], k)).length };
        return;
      }
    }
    if (!enough(best)) {
      // Further back (a deliberate return, or a repetition that starts more than feed's 8 words behind): follow
      // only a place the words cannot also be read at elsewhere (a refrain, a repeated phrase), here and ahead
      // included: a noisy stretch at his place may read better at the same phrase behind.
      const behind: ReturnType<typeof fits>[] = [];
      for (let k = this.ptr - 9; k >= 0; k--) behind.push(fits(k)); // nearest first
      const back = behind.reduce((b, f) => (f.hit > b.hit ? f : b), none);
      // …or its head alone: four words or more from an ayah's first word, one after the other, when the rest of the
      // stretch reads nowhere. He took the passage up again from its beginning and left the text at the same place
      // (2026-11-10 12:41, 183 s: «واتل عليهم نبأ إبراهيم إذ | جاء ربه بقلب سليم» came back as one piece, 5 of 9 words
      // under the 70 %: not followed back, and the «أعِد» and the fath he then asked for were two ayat further on)
      if (!(enough(back) || this.headRun(back) >= 4) || back.hit <= best.hit) return;
      if (behind.some((f) => f.hit >= back.hit && Math.abs(f.start - back.start) > 8)) return;
      // …nor, far behind (more than two ayat), a phrase of that place inside other words: neither the stretch's first
      // word nor its last is followed there, and it does not open the ayah. 2026-11-26 23:30, 1079 s: after 29:36 he
      // slipped into Hud's «بقية الله خير لكم إن كنتم مؤمنين» (11:85); «الله … خير لكم إن كنتم» was followed back to
      // 29:15 «اعبدوا الله واتقوه ذلكم خير لكم إن كنتم تعلمون», 21 ayat behind: the «أعد» named 29:15, and his right
      // «ولا تعثوا في الأرض» was then «skip 29:15→29:36», a false «أعد» (J3 #17, #18; the same at 23:55, 55 s → 29:31)
      const far = this.words[Math.max(0, Math.min(this.ptr, this.words.length) - 1)].idx - this.words[back.start].idx > 2;
      if (far && back.per[0] < 0 && back.per[ws.length - 1] < 0 && this.headRun(back) < 4) return;
      for (let k = Math.max(0, this.ptr - 8); k < this.ptr + 8 && k < this.words.length; k++) if (fits(k).hit >= back.hit) return;
      const was = this.ptr, slip = this.slipFrom;
      this.ptr = back.end;
      took(back);
      // (the stretch begins with the word that was due: the place behind and his own open alike, see backFrom)
      // ...or it slid, halfway through his ayah, into the ENDING of an ayah two or more behind (not from its first word, up
      // to its last word or the one before): memory sliding over a look-alike ending, which a «أعد» then names. 12-07
      // 16:59, 126 s: mid 33:17 «…أو أراد بكم رحمة | وكان الله بما تعملون خبيرا» (33:2's ending) was followed back to
      // 33:9 «…وكان الله بما تعملون بصيرا»: the «أعد» named «بصيرا» (33:9), the fath he asked for gave «بصيرا», and his
      // wrong reading was then written as right under 33:9 twice (S1 #1). With no «أعد» it stays followed, as before.
      this.backFrom = was < this.words.length && (simWord(ws[0], this.words[was]) >= 0.8 || this.endSlid(was, back.start, back.end)) ? { ptr: was, trail: this.trail.length - ws.length, slip } : null;
      return;
    }
    const from = this.ayat[this.words[Math.max(0, Math.min(this.ptr, this.words.length) - 1)].idx]; // last ayah reached
    const to = this.ayat[this.words[best.start].idx];
    // a finished ayah, then a fresh start at the beginning of another: a deliberate move (to review the
    // mutashabihat, say), not a slip into a similar ayah halfway through
    const finished = this.ptr >= this.words.length || this.words[this.ptr].idx !== this.words[this.ptr - 1]?.idx;
    const fresh = best.start === 0 || this.words[best.start - 1].idx !== this.words[best.start].idx;
    // Into another surah halfway through an ayah: a phrase found again there («إن الله على كل شيء قدير» of 31:28 said for
    // «سميع بصير», followed into 33:27 «…على كل شيء قديراً»: a fath of al-Ahzab three times, his next session placed at
    // 33:29, 11-27 20:48 and 20:57), not where he is. Left unfollowed at his place: the slip is the teacher's to judge.
    if (to.s !== from.s && !(finished && fresh)) return;
    if (to.id - from.id >= 2) {
      // ...except one ayah left out in the same surah: reciting on, he dropped it («لا، أنا قفزت الآية», recording
      // 10-26 00:12). A short one stays a move: the transcript can lose 2-4 words whole.
      const left = to.id - from.id === 2 && to.s === from.s ? this.ayat.find((x) => x.id === from.id + 1) : undefined;
      const dropped = !!left && normalizeTranscript(left.c || left.t).split(' ').filter(Boolean).length >= 5;
      // ...nor when the ayah he finished ends like the one before the ayah he went to: he slid from one ending to what
      // follows its twin (11-09 22:52: after 26:35 «…في المدائن حاشرين» he went on with 26:54, which follows 26:53
      // «…في المدائن حاشرين»: followed in silence as a move, and no «أعد» came)
      const slid = finished && fresh && this.twinEnd(this.ptr, best.start);
      const moved = finished && fresh && !dropped && !slid;
      this.skipped = { from, to, moved };
      if (moved) this.slipFrom = -1;
      else {
        if (this.slipFrom < 0) {
          this.slipFrom = this.ptr; // slipping again: the right place is still the first one
          this.slipMark = null;
        }
        this.slipTo = this.words[best.start].idx;
      }
    }
    // in the same ayah or the next, words the transcript dropped (or a short skip feed's window cannot reach): follow
    this.ptr = best.end;
    took(best);
  }

  setRange(ayat: Ayah[], keepPosition = false, diffs: HafsDiffs = {}) {
    const curId = keepPosition ? this.current()?.id : undefined;
    this.ayat = ayat;
    this.words = [];
    this.vocative = new Set();
    this.openings = new Set();
    // (a cut inside his speech in the range he left is no split in this one: Codex on int-1206 #6, X27)
    this.split = false;
    this.splitRead = null;
    ayat.forEach((x, idx) => {
      // letters only: the sajda sign «۩» is a token of its own in `c` (13 ayat), which put every printed word out of line
      // and a waqf mark printed inside a word before its last alif («مَفْعُولۖاً» 4:46, «حِوَلۖاٗ» 18:103) split it in two
      const ws = normalizeTranscript(x.c || x.t)
        .split(' ')
        .filter((w) => /[\u0621-\u064A]/.test(w))
        .reduce<string[]>((out, w) => (w === 'ا' && out.length ? (out[out.length - 1] += w) : out.push(w), out), []);
      const printed = x.t.split(/\s+/).filter((t) => /[\u0621-\u064A\u0671-\u06D3]/.test(t));
      const hafs = new Map<number, string>();
      for (const [r, h, at] of diffs[`${x.s}:${x.a}`] ?? []) {
        const [nr, nh] = [normalizeTranscript(r), normalizeTranscript(h)];
        if (nr === nh || nr.includes(' ') || nh.includes(' ')) continue; // same once unvowelled, or several words
        // the word's own place where the ayah has it more than once: 2:8 «يخادعون الله … وما يخادعون», the second of
        // which Hafs reads «يخدعون». Tied to the first, Hafs's form said at the second was no Hafs form at all, only
        // an alif the transcription dropped, and the «followed» guard vouched for it (agent U, 2026-11-21)
        const k = at !== undefined && printed.length === ws.length && ws[at] === nr && !hafs.has(at) ? at : ws.findIndex((w, i) => w === nr && !hafs.has(i));
        if (k >= 0) hafs.set(k, nh);
      }
      // pk: the printed word it is in. Word for word where the two counts agree: every ayah of the eight riwayat today
      // (test/flow_writing.ts holds it so), the two of Warsh and the one of Qaloon whose last word a waqf mark splits
      // («مَفْعُولۖاً» 4:46, «حِوَلۖاٗ» 18:103) too, which were right only because the guess below falls on k there. An ayah
      // where they differ (none now): by the printed words' own split, else a guess, which can leave a place out or give
      // one twice, and the Quran-only writing (flowItems.ts) then shows a «⋯» that is no missing word (review R1 §2)
      const pk: number[] = [];
      if (printed.length !== ws.length) printed.forEach((t, i) => normalizeTranscript(t).split(' ').filter(Boolean).forEach(() => pk.push(i)));
      const at = (k: number) => (printed.length === ws.length ? k : pk.length === ws.length ? pk[k] : Math.min(printed.length - 1, Math.floor((k * printed.length) / ws.length)));
      ws.forEach((w0, k) => {
        let w = w0;
        const t = printed.length === ws.length ? printed[k] : undefined;
        // (else a tanween merged into the next word's «و»/«ي»: idghamForm)
        const v = t ? spokenForm(t) ?? idghamForm(t, printed[k + 1], w0) : undefined;
        const h = hafs.get(k);
        // (the word with its small ya or nun as the letter it is: what the transcript writes; see SMALL_LETTER)
        if (t && SMALL_LETTER.test(t)) w = normalizeTranscript(saidSmall(t)).split(' ').join('') || w;
        // (the spoken form drops the dagger alif, as in «هذا»: where that is Hafs's own reading of the word, «يُخَٰدِعُونَ» /
        // «يخدعون», it is no form of this riwaya's word, or Hafs's reading counted as the mushaf's)
        // a surah's opening letters: one word here, said letter by letter (fit); the one-letter ones («صٓ», «قٓ», «نٓ») by
        // their names, which is all a transcript can write of them (they were never followed: a word under two letters)
        // (not «أَلَمْ» opening 94:1 and 105:1: the letters' names are said long, with the madd sign)
        const opening = x.a === 1 && (OPENINGS.has(w) || !!ONE_LETTER[w]) && ws.slice(0, k).every((p) => OPENINGS.has(p)) && !(w === 'الم' && t && !/\u0653/.test(t));
        if (opening) this.openings.add(this.words.length);
        this.words.push({ w, idx, t, h, r: !!h && robustFarsh(w, h), v: opening && ONE_LETTER[w] ? ONE_LETTER[w] : v !== w && v !== h ? v : undefined, pk: at(k) });
        if (t ? VOCATIVE.test(t) : w.length >= 5 && /^[وف]?يا/.test(w)) for (const f of [w, v]) if (f) this.vocative.add(f);
      });
    });
    this.ptr = 0;
    if (curId !== undefined) {
      const k = this.words.findIndex((x) => ayat[x.idx].id === curId);
      if (k >= 0) this.ptr = k;
    }
    this.pending = '';
    this.matched = 0;
    this.hits = [];
    this.trim(0);
    this.tail = [];
    this.tailOf = -1;
    this.tailRest = '';
    this.opens = false;
    this.backFrom = null;
    this.hafsAt.clear();
    this.placeGiven = false;
    this.reached = this.ptr;
    this.slipFrom = -1;
    this.onTrack = true;
  }

  /** Start in this ayah at this word (a new session going on from where the last one stopped). */
  startAt(ayah: Ayah, word: number) {
    const first = this.words.findIndex((x) => this.ayat[x.idx].id === ayah.id);
    if (first < 0) return;
    let k = first;
    while (k < first + word && this.words[k + 1]?.idx === this.words[first].idx) k++;
    this.ptr = this.reached = k;
    this.slipFrom = -1;
    this.onTrack = true;
    this.tail = [];
    this.placeGiven = true;
  }

  /** Start at word `k` of the range (the second ear's reading of a stretch, ear.ts: from the word he was at when its
   *  audio began). */
  startAtWord(k: number) {
    this.ptr = this.reached = Math.max(0, Math.min(k, this.words.length));
    this.slipFrom = -1;
    this.onTrack = true;
    this.tail = [];
    this.placeGiven = true;
  }

  /** The ayah the reciter is in and how many of its words are behind him. */
  position(): { ayah: Ayah; word: number } | undefined {
    const ayah = this.current();
    if (!ayah) return undefined;
    let word = 0;
    while (this.ptr - word - 1 >= 0 && this.ayat[this.words[this.ptr - word - 1].idx] === ayah) word++;
    return { ayah, word };
  }

  /** Index of the next word to recite. */
  at(): number {
    return this.ptr;
  }

  /** Digits in the transcript stand for a number word the hearing wrote as a figure («7 أيام» for «ستة أيام», 25:59 on
   *  2026-11-08 00:34: two false «أعد»). The mushaf has no figures: one where the mushaf has a number word next is
   *  that word (we cannot tell which number he said, and when unsure there is no «أعد»). */
  private numbersAsWords(text: string): string {
    let k = this.ptr;
    const ts = text.split(' ');
    return ts
      .map((t, i) => {
        if (!/^[0-9٠-٩]+[،.؟!]?$/.test(t)) {
          if (t.length >= 2) k++;
          return t;
        }
        for (let j = k; j < Math.min(k + 2, this.words.length); j++)
          if (isNumberWord(this.words[j].w)) {
            // one figure for a number of two words («تِسْعَةَ عَشَرَ»: «19»), unless the second is written after it («100 ألف»)
            // ...nor when the figure is the first word's own value: «عليها 9 وما جعلنا» is «تسعة» said with no «عشر» (Codex
            // on int-1206 #1; X27): a word left out, not read
            const two = this.words[j + 1], after = normalizeTranscript(ts[i + 1] ?? '');
            const alone = numberValue(this.words[j].w) === Number(t.replace(/[،.؟!]$/, '').replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660)));
            if (two && two.idx === this.words[j].idx && isNumberWord(two.w) && !alone && sim(after, two.w) < 0.72) return (k = j + 2), `${this.words[j].w} ${two.w}`;
            return (k = j + 1), this.words[j].w;
          }
        return t;
      })
      .join(' ');
  }

  /** Where the complete words of `pending` end (`lastSpace`), less its last words when they wait for the word after
   *  them (opensWord): the space before them, or -1 when nothing else is left. */
  private heldFrom(lastSpace: number): number {
    if (!this.words.length) return lastSpace;
    const text = this.pending.slice(0, lastSpace);
    const raw = [...text.matchAll(/\S+/g)];
    const norm = (t: string) => normalizeTranscript(t);
    for (let n = Math.min(5, raw.length); n >= 1; n--) {
      const tail = raw.slice(-n).map((m) => norm(m[0]));
      if (tail.some((w) => !w || w.length > 5)) continue; // (the pieces are short words)
      const head = text.slice(0, raw[raw.length - n].index);
      const at = this.ptr + this.fit(this.joinVocative(joinLetters(norm(head)))).split(' ').filter((w) => w.length >= 2).length;
      if (!this.opensWord(tail, at)) continue;
      // (the space before the held words; none: they are all there is)
      return head.trimEnd().length ? head.trimEnd().length : -1;
    }
    return lastSpace;
  }

  /** Feed incremental transcription chunks. Returns true when the position moved. */
  feed(chunk: string): boolean {
    // a piece held at the end of the stretch before (heldFrom, a «يا»), and this stretch, after the cut, opens with the
    // whole word it was a piece of, or says the piece again: he began the word anew, the piece is gone. Kept, it was
    // read as a word of its own before the word («…وأهلي من» held at a cut, then «مما يعملون»: «من مما يعملون», the
    // stretch not followed; R1-review-int F4, P5 12-15).
    if (this.opens && this.pending.trim() && chunk.trim()) {
      const H = normalizeTranscript(this.pending).split(' ').filter(Boolean), C = normalizeTranscript(chunk).split(' ').filter(Boolean);
      // (…not when the piece and the same letters after it are the mushaf's one word: «من | من» is «مِمَّن» written in two, 2:113)
      const again = C.length >= H.length && H.every((w, j) => w === C[j]) && this.fit([...H, ...C.slice(0, H.length)].join(' ')).split(' ').length === 2 * H.length;
      const whole = !!C.length && [this.ptr - 1, this.ptr, this.ptr + 1].some((k) => k >= 0 && k < this.words.length && this.isWord(k, C[0]) && this.opensWord(H, k, 0));
      if (H.length && (again || whole)) this.pending = '';
    }
    this.pending += chunk;
    // Only consume complete words (a chunk may end mid-word).
    let lastSpace = this.pending.lastIndexOf(' ');
    if (lastSpace < 0) return false;
    // ...and a «يا» with the word it calls: one that ends the text so far waits for it (the next chunk's first word)
    const held = this.vocative.size ? this.pending.slice(0, lastSpace).match(/(^|\s)[وف]?يا\s*$/) : null;
    if (held) lastSpace = held.index! + held[1].length - 1;
    // ...and the first of the several words a transcript writes for one word of the mushaf due there (opensWord)
    else lastSpace = this.heldFrom(lastSpace);
    if (lastSpace < 0) return false;
    const done = this.openingLetters(this.fit(this.joinVocative(joinLetters(normalizeTranscript(this.numbersAsWords(this.pending.slice(0, lastSpace)))))));
    this.pending = this.pending.slice(lastSpace + 1);
    const before = this.ptr;
    const heard = done.split(' ').filter((w) => w.length >= 2);
    // the stretch before ended inside a word (its head was heard): what opens this one may be that word's tail, no word
    if (this.tailOf >= 0 && heard.length && !this.strict) {
      const W = this.words[this.tailOf], due = this.words[this.ptr];
      if (W && [W.w, W.v].some((f) => !!f && f.length > heard[0].length && f.endsWith(heard[0]))) heard.shift();
      // …or what the transcript made of that tail: a word of three letters at most that is neither the word due nor the
      // clipped word said again, with the word due right after it («وكن من أزواجكم» for «ـكم من أزواجكم», the same runs).
      // It must hold the sound the tail begins with, and the tail be a syllable (two letters or more): any short word
      // was dropped, a real one he added too («إني أخاف عليك | من عذاب يوم عظيم», 26:135, «من» gone and the «أعد» on it
      // muted as «followed»: the second review of 11-21, S2)
      else if (W && due && heard.length >= 2 && heard[0].length <= 3 && this.tailRest.length >= 2 && heard[0].includes(this.tailRest[0]) && simWord(heard[0], due) < 0.72 && simWord(heard[0], W) < 0.72 && simWord(heard[1], due) >= 0.88) heard.shift();
      this.tailOf = -1;
    }
    const ws = heard;
    const opening = this.opens && ws.length > 0; // its first word opens a stretch
    if (ws.length) this.opens = false;
    if (ws.length >= 4) this.tail = []; // a piece long enough to be placed by itself
    if (!this.tail.length) this.tailAt = this.ptr;
    this.placed = false;
    this.placing = 0;
    this.reread = null;
    this.placeStretch(ws);
    if (this.reread) {
      // said again just behind him: read there, word for word (no jump)
      const r: { hit: number; exact: number } = this.reread;
      this.reread = null;
      this.seen += ws.length;
      this.matched += r.hit;
      this.exact += r.exact;
      this.reached = Math.max(this.reached, this.ptr);
      this.onTrack = true;
      this.wentOn();
      this.tail = [];
      return true;
    }
    if (this.ptr !== before) {
      this.jumps++;
      this.reached = Math.max(this.reached, this.ptr);
      this.onTrack = true;
      this.wentOn();
      this.tail = [];
      return true;
    }
    // a short piece (with the pieces before it that fitted nowhere) that reads at the word he must go back to: followed
    // there before the word loop takes one of its words for a like word near his place («عليهم», 27:72)
    const kept = this.tail.length, all = kept + ws.length;
    if (this.slipFrom >= 0 && ws.length && all >= 2 && all < 4 && this.trail.slice(this.trail.length - kept).every((k) => k < 0) && this.backToSlip([...this.tail, ...ws], kept)) {
      this.seen += ws.length;
      this.matched += all;
      this.exact += all;
      this.reached = Math.max(this.reached, this.ptr);
      this.onTrack = true;
      this.wentOn();
      this.tail = [];
      return true;
    }
    let words = 0, inOrder = 0;
    const sure = this.matched >= 6, h0 = this.hits.length; // (placeStretch's rule: no skip before the place is confirmed)
    for (let i = 0; i < ws.length; i++) {
      const w = ws[i];
      this.seen++;
      words++;
      let best = -1, bestScore = 0.72;
      // search a little backwards (repetition after «أعد») and forwards (skips, mis-hearings)
      const from = Math.max(0, this.ptr - 8);
      let to = Math.min(this.words.length, this.ptr + 14);
      const pick = (from: number) => {
        best = -1;
        bestScore = 0.72;
        for (let k = from; k < to; k++) {
          const sc = simWord(w, this.words[k]) - Math.abs(k - this.ptr) * 0.004;
          if (sc > bestScore) { bestScore = sc; best = k; }
        }
      };
      pick(from);
      // A word alone does not take him back: followed behind his place (two words or more) only when the word after it
      // in the piece reads on from there, or, a piece of one word, it is the word he must go back to or an ayah's first
      // word. (A piece's last word after others stays as it was: «…رب نجني وأهلي من», cut inside «مما», whose «من» is
      // followed at «من القالين» five words back, and the «أعد» on it muted as a breath: F's run f2-najjayna.) 2026-11-26
      // 23:30, 1079 s: of Hud's «بقية الله خير لكم إن كنتم مؤمنين», said after «…ولا تعثوا في الأرض», «الله» was followed
      // eight words back at «اعبدوا الله», so the «أعد» named «وارجوا اليوم الآخر»; then «اليوم», a word of the
      // transcript's for other sounds, took him back again, and his right «ولا تعثوا في الأرض» had passed «الآخر» over.
      if (best >= 0 && best < this.ptr - 1 && !this.placed) {
        const next = ws[i + 1], b = best;
        const reads = next !== undefined ? [b + 1, b + 2].some((k) => k < this.words.length && simWord(next, this.words[k]) >= 0.72)
          : ws.length > 1 || b === this.slipFrom || b === 0 || this.words[b - 1].idx !== this.words[b].idx;
        if (!reads) pick(Math.max(from, this.ptr - 1));
      }
      // …nor ahead past a whole ayah: «لكم» of the same phrase would have gone from 29:36's last word into 29:38, over
      // 29:37. Unless the word after it reads on from there.
      if (best > this.ptr + 3 && !this.placed && this.words[best].idx > this.words[Math.min(this.ptr, this.words.length - 1)].idx + 1) {
        const next = ws[i + 1], b = best;
        if (next === undefined || ![b + 1, b + 2].some((k) => k < this.words.length && simWord(next, this.words[k]) >= 0.72)) {
          to = Math.min(this.words.length, this.ptr + 4);
          pick(Math.max(from, this.ptr - 1));
        }
      }
      // the last word so far, only the head of the mushaf's word at its place (the due word, when it reached none):
      // the cut fell inside it (shortAt)
      // (forced: it reached that word only as its head. Should the cut turn out to be no dip, it is no word of the
      // mushaf there: a word changed, whatever the transcription's own kind of difference allows)
      let short = false, forced = false;
      if (i === ws.length - 1 && !this.strict) {
        const k = best >= 0 ? best : this.ptr;
        if (k <= this.ptr + 1 && !this.exactly(w, k) && this.headOf(w, k)) [short, forced, best] = [true, best < 0, k];
      }
      // …the stretch's first word, the mushaf's at its place (the due word, when it reached none) but for its first letter
      let headless = false;
      if (i === 0 && opening && !short && !this.strict) {
        const k = best >= 0 ? best : this.ptr;
        if (k <= this.ptr + 1 && !this.exactly(w, k) && this.tailless(w, k)) [headless, best] = [true, k];
      }
      if (!this.placed) this.walked(w, best); // (a stretch placeStretch took where it was is on the trail already)
      if (forced && !this.placed) this.loose.add(this.trail.length - 1);
      if (best >= 0) {
        // exact only in this riwaya's own form: a Hafs form reaches the word but may be a real slip
        const W = this.words[best]; // «ءامنوا» is transcribed «امنوا»; the spoken form is this riwaya's own word too
        const own = ownSim(w, W);
        const changed = !noiseLike(w, W.w) && !(W.v && noiseLike(w, W.v));
        if (short) [this.shortAt, this.shortOdd] = [this.trail.length - 1, changed || forced];
        else if (headless) this.shortKept.add(this.trail.length - 1); // (counted as the mushaf's own through shortSince)
        else if (own - Math.abs(best - this.ptr) * 0.004 >= 0.88) this.exact++;
        else if (changed) this.odd++;
        if (W.h && sim(w, W.h) > own) this.hafs++;
        if (best >= this.ptr && best <= this.ptr + 2) inOrder++;
        this.hits.push(best);
        this.heardFarsh(w, best);
        // (the first word followed in a range opened with no place given is where he began, no words passed over: 1:2
        // said first, 1:1 before the place opened, made the stretch after it «unfollowed», J1 J1, 11-22 23:10)
        if (best > this.ptr && (this.matched > 0 || this.placeGiven)) this.jumps++;
        this.ptr = best + 1;
        this.matched++;
        // the word he had to go back to, read right: his place is his place again (the second «افتح» of 23:02 gave the
        // first one's words: he had read them in between, word by word)
        if (best === this.slipFrom && !this.strays(w, best)) this.slipFrom = -1;
      }
    }
    // a word or two tell nothing; otherwise the place must explain the stretch (words matched here and there
    // around a wrong place moved it, but it does not read there)
    if (words >= 3) this.onTrack = inOrder >= words * 0.5;
    if (sure && !this.skipped) this.skipped = this.leftOut(before, this.hits.slice(h0));
    this.reached = Math.max(this.reached, this.ptr);
    this.wentOn();
    if (sure && this.splitRest(this.tail.length + ws.length)) return true;
    if (this.pieced(ws)) return true;
    return this.ptr !== before;
  }

  /** The stretch began at a cut inside his speech (`split`), and its words so far, three at most, were followed nowhere:
   *  they are the rest of the phrase that cut fell in, as a transcript that lost the phrase's edge writes them. 2026-12-05
   *  23:36, 42–44 s: «…عبرة لأولي الألباب ما كان» said in one breath, cut at a dip inside «لأولي» (his voice back within
   *  0.2 s), the middle stretch written «إلى الباب.» (Whisper: «لأولى الباب», «لِأُولِلَ الْبَابِ»): followed nowhere,
   *  written «(تلاوة لم أتابعها)», the app went over to talk (his next 14 s were one stretch), and the two words stayed
   *  owed: «ما كان» was followed past them, and the «أعِد» 20 s later named them as the place to go back to. Read at the
   *  words due where the stretch began, as many as it has, when the stretch reads like them: its letters, put together,
   *  near theirs (SPLIT_NEAR), each word near its own (SPLIT_WORD) and its last one nearer (SPLIT_LAST, a word changed
   *  at its end, «قالوا» for «قال», is a slip of his). Counted as read there, like a word the cut clipped (shortKept).
   *  Never in salat (strict). */
  private splitRest(n: number): boolean {
    if (!this.split || this.strict || n < 1 || n > 3 || this.trail.length < n || this.trail.slice(-n).some((k) => k >= 0)) return false;
    const at = this.tailAt, W = this.words;
    if (at + n > W.length) return false;
    const said = this.said.slice(-n), due = W.slice(at, at + n);
    if (said.some((w, i) => simWord(w, due[i]) < (i === n - 1 ? SPLIT_LAST : SPLIT_WORD))) return false;
    const heard = said.join('');
    if (Math.max(sim(heard, due.map((x) => x.w).join('')), sim(heard, due.map((x) => x.v ?? x.w).join(''))) < SPLIT_NEAR) return false;
    for (let i = 0; i < n; i++) {
      const j = this.trail.length - n + i;
      this.trail[j] = at + i;
      this.loose.delete(j);
      this.shortKept.add(j); // (the mushaf's own, as far as anyone can tell: shortSince)
      this.hits.push(at + i);
    }
    this.matched += n;
    this.ptr = at + n;
    this.reached = Math.max(this.reached, this.ptr);
    this.onTrack = true;
    this.splitRead = { said: said.join(' '), from: at, to: at + n };
    this.wentOn();
    this.tail = [];
    return true;
  }

  /** The stretch so far, in its pieces, does not read where the pieces were followed (under half its words in order):
   *  placed as one stretch from where it began, as a transcript that came whole would have been. */
  private pieced(ws: string[]): boolean {
    this.tail.push(...ws);
    if (this.tail.length > 14) this.tail.splice(0, this.tail.length - 14);
    const n = this.tail.length;
    if (n >= 2 && n < 4 && this.trail.slice(-n).every((k) => k < 0) && this.backToStart(this.tail)) {
      this.jumps++;
      this.onTrack = true;
      this.wentOn();
      this.tail = [];
      return true;
    }
    if (n < 4) return false;
    if (this.softOpening(this.tail)) {
      this.onTrack = true;
      this.tail = [];
      return true;
    }
    let inOrder = 0, p = -1;
    for (const k of this.trail.slice(-n)) {
      if (k >= 0 && (p < 0 || (k > p && k <= p + 3))) inOrder++;
      if (k >= 0) p = k;
    }
    if (inOrder >= n * 0.5) return false;
    const saved = this.ptr;
    this.ptr = this.tailAt;
    this.placed = false;
    this.placing = n;
    this.better = inOrder;
    this.reread = null;
    this.placeStretch(this.tail);
    this.placing = 0;
    this.better = -1;
    if (!this.placed) {
      this.ptr = saved;
      return false;
    }
    this.placed = false;
    if (!this.reread) this.jumps++; // (said again just behind him: no move past text)
    this.reread = null;
    this.reached = Math.max(this.reached, this.ptr);
    this.onTrack = true;
    this.wentOn();
    this.tail = [];
    return true;
  }

  /** His place is not known yet (a range opened, nothing given, under six words followed) and the stretch so far, four
   *  words or more, was followed only in part where the range opens: it is the opening of one ayah further on, word
   *  for word, as a transcript writes it (every word near the mushaf's, half of them its own), and of that ayah alone.
   *  He began there. 2026-11-23 01:22, 6 s: the page opened at 26:160 «كذبت قوم لوط المرسلين», he began at 26:176
   *  «كذب أصحاب ليكة المرسلين», written «كذبت أصحاب ليلة المرسلين»: followed at 26:160 with two words wrong, the «أعد»
   *  sent him back to 26:160, and the next stretches were judged against Lut's ayat (J1 #9, #10). */
  private softOpening(ws: string[]): boolean {
    if (this.placeGiven || this.matched >= 6 || this.strict || ws.length < 4) return false;
    const W = this.words, n = ws.length;
    if (this.trail.length < n || this.trail.slice(-n).every((k) => k >= 0)) return false;
    const reads = (k: number) => k + n <= W.length && ws.every((w, i) => simWord(w, W[k + i]) >= 0.7) && ws.filter((w, i) => this.exactly(w, k + i)).length >= n / 2;
    let found = -1;
    for (let k = 0; k < W.length; k++) {
      if ((k > 0 && W[k - 1].idx === W[k].idx) || !reads(k)) continue; // an ayah's first word
      if (found >= 0) return false; // two ayat open so
      found = k;
    }
    if (found < 0 || W[found].idx <= W[Math.min(this.tailAt, W.length - 1)].idx) return false;
    this.hits.length = Math.max(0, this.hits.length - this.trail.slice(-n).filter((k) => k >= 0).length);
    this.matched -= this.trail.slice(-n).filter((k) => k >= 0).length;
    this.trim(this.trail.length - n);
    ws.forEach((w, i) => {
      this.hits.push(found + i);
      this.walked(w, found + i);
    });
    this.matched += n;
    this.ptr = this.reached = found + n;
    this.slipFrom = -1;
    this.skipped = null;
    return true;
  }

  /** A stretch ended (the session cut it): the pieces that come next are another stretch. */
  cut() {
    this.tail = [];
    this.opens = true;
    // the last word heard is the head of its word: this cut's stretch comes next, so the one before ended inside it
    // …when that cut was a dip in his voice (`dip`). After a real pause the word stands as he said it: a word changed
    this.tailOf = -1;
    this.tailRest = '';
    const short = this.pendingShort();
    if (short >= 0 && this.dip && !this.strict) {
      this.shortKept.add(short);
      this.tailOf = this.trail[short];
      const W = this.words[this.tailOf], head = this.said[short];
      const form = W && [W.w.replace(/ءا/g, 'ا'), W.v].find((f) => !!f && f.length > head.length && (f.startsWith(head) || seatFold(f).startsWith(seatFold(head))));
      this.tailRest = form ? form.slice(head.length) : '';
    } else if (short >= 0 && this.shortOdd) this.odd++;
    this.shortAt = -1;
    // (the words that come next are of the stretch this cut ends, which began at the cut before it: inside his speech
    // when that one was a dip)
    this.split = this.dip && !this.strict;
    this.dip = false; // (this cut's own: not known until his voice is back)
  }

  /** How many of a stretch's first words a fit follows one after the other from an ayah's first word (0: its first
   *  word is not followed, or not at an ayah's beginning). */
  private headRun(f: { start: number; per: number[] }): number {
    const W = this.words;
    if (f.start < 0 || f.per[0] !== f.start || (f.start > 0 && W[f.start - 1].idx === W[f.start].idx)) return 0;
    let n = 0;
    while (n < f.per.length && f.per[n] === f.start + n) n++;
    return n;
  }

  /** The two words before index `a` (an ayah's last) are the two before index `b` (the last of the ayah before the
   *  one he went to): the same ending in two places. */
  private twinEnd(a: number, b: number): boolean {
    if (a < 2 || b < 2 || a === b) return false;
    const W = this.words;
    return W[a - 1].idx === W[a - 2].idx && W[b - 1].idx === W[b - 2].idx && W[a - 1].w === W[b - 1].w && W[a - 2].w === W[b - 2].w;
  }

  /** Two or three words that follow nowhere near, and are the mushaf's own, one after the other, in the ayah he must go
   *  back to (slipFrom) or the one before it, there alone: he went back. After a slip into a similar ayah far ahead his
   *  place is there, out of the word loop's reach and of backToStart's 80 words, and what he reads back at his place
   *  comes two and three words a piece (2026-11-19 22:10: «فانظر كيف كان عاقبة المجرمين» said for 27:60 «فساء مطر
   *  المنذرين» was followed at 27:71; after the «أعد» he read «وأمطرنا عليهم مطرا | فساء مطر المنذرين» right, written
   *  «(تلاوة لم أتابعها)»). */
  private backToSlip(ws: string[], held: number): boolean {
    if (this.slipFrom < 0 || this.slipFrom >= this.words.length) return false;
    const W = this.words, at = W[this.slipFrom].idx;
    let found = -1;
    for (let k = 0; k + ws.length <= W.length && W[k].idx <= at; k++) {
      if (W[k].idx < at - 1 || !ws.every((w, i) => this.exactly(w, k + i))) continue;
      if (found >= 0) return false; // the words stand twice there
      found = k;
    }
    if (found < 0 || found > this.slipFrom) return false; // (from the word he must go back to at the latest)
    // …and not the words due at his place as well (a refrain: he may be reading on)
    for (let k = this.ptr; k <= this.ptr + 1; k++) if (ws.every((w, i) => this.exactly(w, k + i))) return false;
    this.trim(this.trail.length - held); // the pieces before it, which fitted nowhere, are its first words
    ws.forEach((w, i) => {
      this.hits.push(found + i);
      this.walked(w, found + i);
    });
    this.ptr = found + ws.length;
    if (this.ptr > this.slipFrom) this.slipFrom = -1; // read again, right, from where he left it
    return true;
  }

  /** Two or three words that follow nowhere near, and are the first words of an ayah a little behind him, of that one
   *  alone: he went back to its beginning (after a «أعد» he often takes it up two or three ayat back; 11-09 23:14:
   *  «فأتبعوهم مشرقين», 26:60, from 26:65: unfollowed, and «أعد» again). Too short for placeStretch. */
  private backToStart(ws: string[]): boolean {
    const W = this.words;
    const fitsAt = (k: number) => ws.every((w, i) => this.exactly(w, k + i));
    let found = -1;
    for (let k = Math.min(this.tailAt, W.length) - 1; k >= Math.max(0, this.tailAt - 80); k--) {
      if (k > 0 && W[k - 1].idx === W[k].idx) continue; // not an ayah's first word
      if (!fitsAt(k)) continue;
      if (found >= 0) return false; // two ayat begin so
      found = k;
    }
    if (found < 0) return false;
    this.trim(this.trail.length - ws.length);
    ws.forEach((w, i) => {
      this.hits.push(found + i);
      this.walked(w, found + i);
    });
    this.ptr = found + ws.length;
    return true;
  }

  /** Heard `w` is word k as this riwaya's mushaf has it. */
  private exactly(w: string, k: number): boolean {
    const W = this.words[k];
    return !!W && ownSim(w, W) >= 0.88;
  }

  /** His last one or two words: each the mushaf's own at its place, one after the other up to his place, stopped
   *  inside an ayah or making up a whole short one (shortRight's rule, on the trail: it holds for words taken up
   *  further back too). */
  shortClean(n: number): boolean {
    if (n < 1 || n > 2 || n > this.trail.length) return false;
    const at = this.trail.length - n;
    const t = this.trail.slice(at);
    if (t.some((k, i) => k < 0 || !this.exactly(this.said[at + i], k) || (i > 0 && k !== t[i - 1] + 1))) return false;
    return t[n - 1] + 1 === this.ptr && (this.midAyah() || this.wholeAyah(t[0]));
  }

  /** Words heard since the mark that followed nowhere. */
  unfollowedSince(m: { trail?: number }): number {
    return this.trail.slice(m.trail ?? this.trail.length).filter((k) => k < 0).length;
  }

  /** Every word heard since the mark is the mushaf's own at its place: each written as the mushaf has it (none that only
   *  looks like the word, none in Hafs's form), one after the other from where he was, none passed over, no going back.
   *  True when none was heard. What «the same «أعد» said again» goes by (session.ts VOUCHED): a word followed at a place
   *  as a word changed «fits», and may be the slip itself («كتب عليهم» for «كتب على الذين», 2:182). */
  ownSince(m: { seen: number; exact: number; at?: number; trail?: number }): boolean {
    const r = this.since(m), seen = this.seen - m.seen;
    return !r.broke && r.pass === r.words && r.words === seen && this.exactSince(m) === seen;
  }

  /** Since the mark, what a second reading of the same audio is held to (ear.ts): how many words were heard; the furthest
   *  word of the range one of them was followed at as the mushaf has it, plus one (0: none); and the first word of the
   *  mushaf passed over between two words heard one after the other, each as the mushaf has it, one to three words apart
   *  (-1: none): this transcript's own witness that he left it out. Not across a cut (`cuts`: the trail at the cuts since
   *  the mark): a word is lost there by the transcription itself. */
  heardSince(m: { trail?: number }, cuts: number[] = []): { words: number; reach: number; passed: number; head: string; own: number[]; near: { k: number; said: string }[] } {
    const from = m.trail ?? this.trail.length;
    let reach = 0, passed = -1;
    const own: number[] = [], near = this.longerSince(m);
    for (let i = from; i < this.trail.length; i++) {
      const k = this.trail[i];
      const off = (j: number) => this.loose.has(j) && !this.forgiven(j);
      if (k >= 0 && this.exactly(this.said[i], k)) own.push(k);
      if (k < 0 || off(i)) continue;
      reach = Math.max(reach, k + 1);
      const p = i > from ? this.trail[i - 1] : -1;
      // (not a short word lost inside the long vowel before it, afterMadd: the first hearing is no witness there that he
      // left it out, and a second reading that has it is believed; X15)
      if (passed < 0 && p >= 0 && !off(i - 1) && k > p + 1 && k <= p + 4 && !cuts.includes(i) && !(k === p + 2 && !this.strict && afterMadd(this.words[p], this.words[p + 1]))) passed = p + 1;
    }
    return { words: this.trail.length - from, reach, passed, head: this.said[from] ?? '', own, near };
  }

  /** Since the mark: the words followed at a word of the mushaf that hold a letter more than that word has, written or
   *  spoken («وإنا» for «وإن», «لنظنك» for «نظنك»), each with its place. The transcription's own spellings of a word are
   *  not among them: they change a letter or drop one («تراءى» for «ترٰءا», «أولو» for «أولوا», «إسرائيل» for «إسرٰءيل»).
   *  Such a word, written alike by two transcriptions of the same audio, is what he said (ear.ts). */
  longerSince(m: { trail?: number }): { k: number; said: string }[] {
    const out: { k: number; said: string }[] = [];
    for (let i = m.trail ?? this.trail.length; i < this.trail.length; i++) {
      const k = this.trail[i], w = this.said[i];
      if (k < 0 || this.exactly(w, k) || this.forgiven(i)) continue;
      const W = this.words[k];
      if (w.length > Math.max(W.w.length, W.v?.length ?? 0, W.h?.length ?? 0)) out.push({ k, said: w });
    }
    return out;
  }

  /** The mushaf's word k as the transcript is matched against it (letters only), '' past the range. */
  plainAt(k: number): string {
    return this.words[k]?.w ?? '';
  }

  /** Since the mark: the word said where the mushaf's word k was due and not read as the mushaf has it (one followed
   *  there only loosely, or one that fits nowhere said in its place), its place among the words said since the mark, and
   *  the word said before it. null: none (word k was passed over, or read right). ear.ts detectorSpelling. */
  saidFor(m: { at?: number; trail?: number }, k: number): { said: string; i: number; before: string } | null {
    const from = m.trail ?? this.trail.length;
    let due = m.at ?? this.ptr;
    for (let i = from; i < this.trail.length; i++) {
      const x = this.trail[i];
      if ((x === k && this.loose.has(i)) || (x < 0 && due === k && this.said[i]))
        return { said: this.said[i] ?? '', i: i - from, before: i > from ? this.said[i - 1] ?? '' : '' };
      if (x >= 0) due = x + 1;
    }
    return null;
  }

  /** The mushaf's word k as Hafs reads it, letters only, where this riwaya reads it otherwise (farsh); '' elsewhere. */
  hafsPlainAt(k: number): string {
    return this.words[k]?.h ?? '';
  }

  /** Since the mark: the words he said that were followed nowhere, each with the word of the mushaf due when it was said
   *  (the one after the last word followed before it) and the word he said just before it. The second ear's reading is
   *  held against these where one is a similar ayah's own word (session.ts earOpinion). */
  strayedSince(m: { at?: number; trail?: number }): { said: string; due: number; before: string }[] {
    const out: { said: string; due: number; before: string }[] = [];
    let due = m.at ?? this.ptr;
    for (let i = m.trail ?? this.trail.length; i < this.trail.length; i++) {
      const k = this.trail[i];
      if (k >= 0) due = k + 1;
      else if (this.said[i]) out.push({ said: this.said[i], due, before: i > 0 ? this.said[i - 1] : '' });
    }
    return out;
  }

  /** Since the mark: the words followed at a place though not written letter for letter as the mushaf has the word
   *  there, each with the mushaf's word and the words he said before and after it. What «followed»
   *  cannot vouch for when the word he said is another place's own wording (session.ts twinWording). */
  nearSince(m: { trail?: number }): { said: string; own: string; before: string; after: string }[] {
    const out: { said: string; own: string; before: string; after: string }[] = [];
    for (let i = m.trail ?? this.trail.length; i < this.trail.length; i++) {
      const k = this.trail[i];
      if (k < 0 || !this.said[i] || this.said[i] === this.words[k].w || this.said[i] === this.words[k].v) continue;
      out.push({ said: this.said[i], own: this.words[k].w, before: i > 0 ? this.said[i - 1] : '', after: this.said[i + 1] ?? '' });
    }
    return out;
  }

  /** Since the mark he began an ayah behind his place again and that is all he has said: two words or more followed one
   *  after the other as the mushaf has them, up to his place now, inside the ayah; before them at most two words that
   *  were followed nowhere and are the mushaf's own words just before that run, back to the ayah's first word (a short
   *  first word, «ما», «إن», is not placed alone that far back). A «أعد» on it is on an ayah begun again, right so far
   *  (session.ts rereadRight; 11-27 20:57, 44 s: «ما خلقكم ولا» after a reconnect, his place at 31:27's ninth word). */
  beganAgain(m: { at?: number; trail?: number }): boolean {
    const from = m.trail ?? this.trail.length;
    const t = this.trail.slice(from);
    const n = t.findIndex((k) => k >= 0);
    if (n < 0 || n > 2 || t.length - n < 2 || t.length > 8) return false;
    const s = t[n] - n;
    if (s < 0 || m.at === undefined || t[n] >= m.at || !this.midAyah() || t[t.length - 1] + 1 !== this.ptr) return false;
    if ((s > 0 && this.words[s - 1].idx === this.words[s].idx) || this.words[this.ptr - 1].idx !== this.words[s].idx) return false;
    return t.every((k, i) => (i < n ? this.said[from + i] === this.words[s + i].w : k === s + i && this.exactly(this.said[from + i], k)));
  }

  /** Since the mark: the ayah his first followed word is in has, behind that word, a run of three words or more that
   *  were never followed since the range was opened, with a word of the same ayah followed before the run: a phrase
   *  he left out between two stretches and never went back to (the words of the run, '' when none). The guards that
   *  vouch for a stretch look at that stretch alone (session.ts leftOut). */
  holeBehind(m: { trail?: number }): string {
    const from = m.trail ?? this.trail.length;
    const k0 = this.trail.slice(from).find((k) => k >= 0);
    if (k0 === undefined) return '';
    const read = new Set(this.trail.filter((k) => k >= 0));
    const idx = this.words[k0].idx;
    let end = -1, n = 0;
    for (let j = k0 - 1; j >= 0 && this.words[j].idx === idx; j--) {
      if (!read.has(j)) {
        if (!n) end = j;
        n++;
      } else if (n >= 3) return this.words.slice(end - n + 1, end + 1).map((w) => w.w).join(' ');
      else n = 0;
    }
    return '';
  }

  /** Words of the mushaf left out between the mark and `upTo` on the trail and never read (at any time since the range
   *  was opened): two words at least, fourteen at most, passed over between two words heard one after the other, each as
   *  the mushaf has it; [first, last + 1], or null. What a reading of the stretches after `upTo` cannot vouch for
   *  (ear.ts; 2026-11-27 20:48, 31:14: «…فلا تطعهما | إلي مرجعكم…», then back to «واتبع سبيل من أناب إلي ثم إلي
   *  مرجعكم…»: «وصاحبهما في الدنيا معروفا» was never said, and the second ear, which heard the last two stretches
   *  right, took the «أعِد» back). */
  leftOutSince(m: { trail?: number }, upTo = Infinity): [number, number] | null {
    const off = (j: number) => this.loose.has(j) && !this.forgiven(j);
    const read = new Set<number>();
    this.trail.forEach((k, i) => k >= 0 && !off(i) && read.add(k));
    for (let i = (m.trail ?? this.trail.length) + 1; i < Math.min(upTo, this.trail.length); i++) {
      const p = this.trail[i - 1], k = this.trail[i];
      if (p < 0 || k < 0 || off(i - 1) || off(i) || k - p < 3 || k - p > 15) continue;
      const un: number[] = [];
      for (let w = p + 1; w < k; w++) if (!read.has(w) && this.words[w].w.length >= 2) un.push(w);
      if (un.length >= 2) return [un[0], un[un.length - 1] + 1];
    }
    return null;
  }

  /** The word written at trail place i, followed at the mushaf's word k in a near form, is not held against him: another
   *  transcription wrote the mushaf's own word there (`held`), this one's form is not the mushaf's word with a ta, fa, waw,
   *  alif or ya more or less at one end (gender, number, person, «فقالوا» for «قالوا»: his slip as likely as the transcription's), and it makes
   *  with neither neighbour a pair that stands elsewhere in the mushaf (another place's wording). */
  private heldAt(i: number, k: number): boolean {
    if (!this.held.has(k)) return false;
    const a = this.said[i] ?? '', b = this.words[k].w;
    const ends = (x: string, y: string) => x.length === y.length + 1 && (('تفواي'.includes(x[0]) && x.slice(1) === y) || ('تفواي'.includes(x[x.length - 1]) && x.slice(0, -1) === y));
    if (ends(a, b) || ends(b, a)) return false;
    const P = this.heldPairs;
    if (P && ((this.said[i + 1] && P.has(`${a} ${this.said[i + 1]}`)) || (i > 0 && this.said[i - 1] && P.has(`${this.said[i - 1]} ${a}`)))) return false;
    return true;
  }

  /** The longest leap ahead since the mark: how many words of the mushaf lie between two words heard one after the
   *  other, both followed, the second further on (the word heard just before the mark counts as the first). 0: none,
   *  or the word before the leap was followed nowhere. A leap of his own from where he was being followed (session.ts
   *  newJump). */
  leapSince(m: { trail?: number }): number {
    let most = 0;
    for (let i = Math.max(1, m.trail ?? this.trail.length); i < this.trail.length; i++) {
      const p = this.trail[i - 1], k = this.trail[i];
      if (p >= 0 && k > p) most = Math.max(most, k - p - 1);
    }
    return most;
  }

  /** `words` end with the mushaf's words k and k + 1 letter for letter, in a spelling a transcript gives them (`exactly`
   *  takes a word of nine letters with one changed: «فسيكفيكم» for «فسيكفيكهم»; session.ts answersRedo). */
  endsOwn(words: string[], k: number): boolean {
    const n = words.length, A = this.words[k], B = this.words[k + 1];
    return n >= 2 && !!A && !!B && ownSim(words[n - 2], A) === 1 && ownSim(words[n - 1], B) === 1;
  }

  /** `words` hold the mushaf's words k and k + 1, one after the other, as the mushaf has them. */
  holds(words: string[], k: number): boolean {
    return words.some((w, i) => i + 1 < words.length && this.exactly(w, k) && this.exactly(words[i + 1], k + 1));
  }

  /** `words` END with the mushaf's words in order, as the mushaf has them, two at least, the word k among them: a reading
   *  that stopped on or just after word k (session.ts earOpinion, rule 4's witness; R4 B). */
  endsThrough(words: string[], k: number): boolean {
    const n = words.length;
    for (let e = k; e < k + n && e < this.words.length; e++) {
      const s = Math.min(k, e - 1); // (the run e … s: k and a neighbour at least)
      if (s < 0 || n - 1 - (e - s) < 0) continue;
      let ok = true;
      for (let x = e; x >= s && ok; x--) ok = this.exactly(words[n - 1 - (e - x)], x);
      if (ok) return true;
    }
    return false;
  }

  /** `words`, a reading that went on past word k, hold it at its place: the word before it and word k as the mushaf has
   *  them, then, one for one, the words `next` begins with (`next`: a later reading of the audio that follows word k).
   *  The reading's last word is cut short at its cut («فان» for «فإني», «من» for «مما»): it may be the head of `next`'s
   *  word, or anything once two words before it agree. session.ts earOpinion, rule 4's second witness. */
  holdsBefore(words: string[], k: number, next: string[]): boolean {
    for (let i = 1; i + 1 < words.length; i++) {
      if (!this.exactly(words[i - 1], k - 1) || !this.exactly(words[i], k)) continue;
      const y = words.slice(i + 1), last = y.length - 1;
      if (y.length > next.length || !y.slice(0, last).every((w, j) => w === next[j])) continue;
      if (y[last] === next[last] || last >= 2 || (y[last].length >= 2 && next[last].startsWith(y[last]))) return true;
    }
    return false;
  }

  /** How many words of the range from `at` (0–2) a reading that ends in `words` holds as the mushaf has them, right after
   *  the word before `at`: the second ear's reading of the stretch before its window (ear.ts), when the first hearing lost
   *  the word(s) at that cut (22:52 replayed, 166 s: «…إنا رسول | العالمين | فاتيا فرعون فقولا»: «رب» lost at the cut, his
   *  place left at «رب», and the ear's own window began with «العالمين»; its reading of the stretch before ended «رسول رب»). */
  heardOn(at: number, words: string[]): number {
    for (let k = 2; k >= 1; k--) {
      if (at < 1 || at + k > this.words.length || words.length < k + 1) continue;
      if (words.slice(-(k + 1)).every((w, i) => this.exactly(w, at - 1 + i))) return k;
    }
    return 0;
  }

  /** A whole ayah left out between two words the word loop followed one after the other (a short one: the loop looks
   *  14 words ahead), the new place read on in order for two more words: reported like a stretch placed further on, and
   *  the session's voice tells whether he said it and the transcript lost it (11-09 campaign: al-Kouchi's 18:3
   *  «ماكثين فيه أبدا» left out inside the stretch «حسنا وينذر الذين قالوا» was followed silently, never corrected). */
  private leftOut(start: number, hits: number[]): { from: Ayah; to: Ayah; moved: boolean } | null {
    const seq = [start - 1, ...hits];
    for (let i = 0; i + 3 < seq.length; i++) {
      const p = seq[i], q = seq[i + 1];
      if (p < 0 || q <= p + 1 || q >= this.words.length) continue;
      const from = this.ayat[this.words[p].idx], to = this.ayat[this.words[q].idx];
      if (to.id - from.id < 2) continue;
      const after = seq.slice(i + 2);
      if (!(after[0] > q && after[0] <= q + 2 && after[1] > after[0] && after[1] <= after[0] + 2) || after.some((x) => x < q)) continue;
      const finished = this.words[p + 1].idx !== this.words[p].idx;
      const fresh = this.words[q - 1].idx !== this.words[q].idx;
      const left = to.id - from.id === 2 && to.s === from.s ? this.ayat.find((x) => x.id === from.id + 1) : undefined;
      const dropped = !!left && normalizeTranscript(left.c || left.t).split(' ').filter(Boolean).length >= 5;
      return { from, to, moved: finished && fresh && !dropped && !this.twinEnd(p + 1, q) };
    }
    return null;
  }

  /** A stretch the transcription wrote in Latin letters: the run of words near his place whose consonant skeleton it
   *  reads as is followed (the place, the words written). The words count as heard and followed, but as `odd`: no guard
   *  trusts a transliteration to mute a «أعد». Returns whether the place moved. */
  feedLatin(text: string): boolean {
    const S = skeletonLatin(text);
    if (S.length < 3 || !this.words.length) return false;
    const need = S.length <= 4 ? 0.8 : 0.7;
    let best = -1, bestN = 0, bestScore = 0;
    for (let k = Math.max(0, this.ptr - 4); k < Math.min(this.words.length, this.ptr + 12); k++) {
      let W = '';
      for (let n = 1; n <= 14 && k + n <= this.words.length; n++) {
        for (const c of skeletonAr(this.words[k + n - 1].w)) W = skAdd(W, c);
        if (W.length > S.length * 1.5 + 2) break;
        const sc = sim(S, W) - Math.abs(k - this.ptr) * 0.01;
        if (sc >= need && sc > bestScore) [best, bestN, bestScore] = [k, n, sc];
      }
    }
    if (best < 0) return false;
    for (let k = best; k < best + bestN; k++) {
      this.hits.push(k);
      this.trail.push(k); // followed, but never trusted as read right (loose)
      this.said.push('');
      this.loose.add(this.trail.length - 1);
    }
    this.tail = [];
    if (best > this.ptr) this.jumps++;
    this.seen += bestN;
    this.matched += bestN;
    this.odd += bestN;
    this.ptr = best + bestN;
    this.reached = Math.max(this.reached, this.ptr);
    this.onTrack = true;
    this.wentOn();
    return true;
  }

  /** A robust farsh word matched: in which form was it heard? Each form scored with and without the hamza (the
   *  transcript writes «نؤتيهم» for Warsh's «نوتيهم»); only a clear lead counts («تستطيعون» is 0.89 like «يستطيعون»). */
  private heardFarsh(heard: string, k: number) {
    const W = this.words[k];
    if (!W.r || !W.h) return;
    const score = (form: string) => Math.max(sim(heard, form), sim(hamzaFold(heard), hamzaFold(form)));
    const own = Math.max(score(W.w.replace(/ءا/g, 'ا')), W.v ? score(W.v) : 0);
    const hafs = score(W.h);
    if (Math.max(own, hafs) < 0.88 || own === hafs) return;
    if (hafs > own) this.hafsAt.add(k);
    else this.hafsAt.delete(k);
    const a = this.ayat[W.idx];
    this.farsh.push({ hafs: hafs > own, heard, own: W.t ?? W.w, ayah: { id: a.id, s: a.s, a: a.a } });
  }

  /** The robust farsh words heard since the last call. */
  takeFarsh(): FarshHeard[] {
    return this.farsh.splice(0);
  }

  /** He read on into the ayah after the one he slipped into: he stays there now. So too when, after a «أعد», he read
   *  on from where he was, three words or more as the mushaf has them (the «أعد» was not his mistake, or he let it be:
   *  the 11-10 live run of 23:10, a false «أعد» at 26:55, three ayat read on, then «افتح» at 26:58 gave «لغائظون»). */
  private wentOn() {
    if (this.slipFrom < 0) return;
    const p = this.position();
    if (p && this.ayat.indexOf(p.ayah) > this.slipTo && p.word >= 3) this.slipFrom = -1;
    else if (this.slipMark) {
      const r = this.since(this.slipMark);
      if (!r.broke && r.pass >= 3 && r.pass === r.words) this.slipFrom = -1;
    }
    if (this.slipFrom < 0) this.slipMark = null;
  }

  /** Where a fath starts: his place, or the place he slipped from while he has not gone back there. */
  private fathAt(): number {
    return this.slipFrom >= 0 ? this.slipFrom : this.ptr;
  }

  /** The word he is to read next as the teacher has it: his place, or the word a «أعد» sent him back to (or that he
   *  slipped from into a similar ayah) while he has neither gone back to it nor read on. The page stays with it. */
  dueAt(): number {
    return this.fathAt();
  }

  /** The ayah the reciter is in (or about to start). */
  current(): Ayah | undefined {
    if (!this.words.length) return undefined;
    const k = Math.min(this.ptr, this.words.length - 1);
    return this.ayat[this.words[k].idx];
  }

  /** True when the reciter stopped inside an ayah (not at its end): in salat that pause may be a lapse. */
  midAyah(): boolean {
    if (!this.ptr || this.ptr >= this.words.length) return false;
    return this.words[this.ptr].idx === this.words[this.ptr - 1].idx;
  }

  mark() {
    return { seen: this.seen, exact: this.exact, jumps: this.jumps, matched: this.matched, hafs: this.hafs, odd: this.odd, at: this.ptr, trail: this.trail.length };
  }

  /** The whole state, to take a chunk back (his talk matched a word or two here and there: «اقرأ لي ثلاث آيات من
   *  سورة الشعراء» moved him to 26:3, 11-08 23:04). */
  save() {
    const { ptr, pending, reached, matched, seen, exact, jumps, hafs, odd, slipFrom, slipTo, onTrack, skipped, tailAt } = this;
    return { ptr, pending, reached, matched, seen, exact, jumps, hafs, odd, slipFrom, slipTo, onTrack, skipped, tailAt, hits: this.hits.length, trail: this.trail.length, tail: [...this.tail], ayat: this.ayat };
  }

  restore(s: ReturnType<PositionTracker['save']>) {
    if (s.ayat !== this.ayat) return; // the range changed meanwhile: nothing to take back here
    Object.assign(this, { ptr: s.ptr, pending: s.pending, reached: s.reached, matched: s.matched, seen: s.seen, exact: s.exact, jumps: s.jumps, hafs: s.hafs, odd: s.odd, slipFrom: s.slipFrom, slipTo: s.slipTo, onTrack: s.onTrack, skipped: s.skipped, tailAt: s.tailAt, tail: s.tail });
    this.hits.length = Math.min(this.hits.length, s.hits);
    this.trim(s.trail);
  }

  /**
   * His words since the mark, read against the mushaf from the place he was at then (`upTo`: only so far along the
   * trail). `brk`: the first word of the mushaf he has not read right — passed over, or another word said in its place,
   * or a word that only looks like it — and has not gone back to and read right since (-1: none). `broke`: there was
   * such a word at some point. `pass`: the words of his last run read right in order, up to his place. `caught`: that
   * run has come up to the furthest word he had reached before going back. `lost`: the words passed over or said wrong
   * and not read right again since; `run`: the most of them side by side;
   * `wrong`: those another word was said in place of (not passed over).
   * (11-09 23:02: «قالوا يا موسى إما أن تلقي…» said for 26:42 was followed two ayat on, by «وقالوا», «موسى», «تلقف», and
   * the fath he then asked for was «ما يافكون»; 23:14: «…بعصاك الحجر. أن اضرب بعصاك البحر فانفلق…», put right by himself
   * in the same breath, got «أعد».)
   */
  since(m: { at?: number; trail?: number }, upTo = Infinity): { words: number; brk: number; broke: boolean; pass: number; caught: boolean; start: number; mended: boolean; lost: number; run: number; wrong: number } {
    // every word of the mushaf he passed over or said wrong, until he goes back to it and reads it right (`mended`:
    // none is left, whether or not that run came up to where he had got to)
    const lost = new Set<number>();
    const said = new Set<number>(); // (of those, the words another word was said in place of: a slip's kind, not a drop's)
    // p: the word due next, counting a word that fits nowhere as said in the due word's place; t: the text really
    // reached; far: the furthest of it
    let p = m.at ?? this.ptr, t = p, far = p, brk = -1, broke = false, pass = 0, words = 0, back = false, start = p;
    const lose = (k: number) => {
      lost.add(k);
      brk = brk < 0 ? k : Math.min(brk, k);
      broke = true;
      pass = 0;
      back = false;
      far = Math.max(far, k + 1);
    };
    // the first word followed since the range was opened: where he began, not words passed over (the teacher opened
    // 29:1 and he began at 29:8, 31:1 and he went on at 31:28: the «أعد» on the slip sent him back to ayah 1, 11-27
    // 15:50 and 20:57; al-Fatiha's first ayah, said before its place was opened, was «left out», 11-22 23:10)
    let begun = this.placeGiven;
    for (let j = 0; j < (m.trail ?? this.trail.length) && !begun; j++) begun = this.trail[j] >= 0;
    for (let i = m.trail ?? this.trail.length; i < Math.min(upTo, this.trail.length); i++) {
      const k = this.trail[i];
      words++;
      if (k < 0) {
        lose(t); // a word that fits nowhere near, said where word t was due (or added before it: a mistake too)
        said.add(t);
        p = Math.max(p, t) + 1;
        continue;
      }
      if (!begun) {
        begun = true;
        // (in a later ayah only: words lost at the head of the ayah opened stay the teacher's to judge, the «طس» written
        // «طسم» of 11-19 21:08 kept as the second review decided, study_1119)
        if (k > p && p < this.words.length && this.words[k].idx > this.words[p].idx) p = t = far = start = k;
      }
      if (k > p) {
        lose(t); // words passed over
        for (let j = t + 1; j < k; j++) lost.add(j);
      }
      else if (k < p - 1) {
        pass = 0; // he went back: another run (k = p - 1 is the last word again: a stutter, a doubled word)
        back = true;
      }
      if (this.loose.has(i) && !this.forgiven(i) && !this.heldAt(i, k)) (lose(k), said.add(k));
      else {
        if (back) lost.delete(k);
        if (k === brk && back) brk = -1; // gone back to and read right this time (the due word after an added one is no mending)
        pass++;
      }
      p = t = k + 1;
      far = Math.max(far, t);
    }
    // caught: his last run has come up to the furthest word he had reached (what he said wrong lies behind him, read again)
    let run = 0;
    for (const k of lost) if (!lost.has(k - 1)) { let n = 1; while (lost.has(k + n)) n++; run = Math.max(run, n); }
    let wrong = 0;
    for (const k of said) if (lost.has(k)) wrong++;
    return { words, brk, broke, pass, caught: t >= far, start, mended: broke && lost.size === 0, lost: lost.size, run, wrong };
  }

  /** The word of his not yet complete (feed keeps it until the next one comes) fits the next word of the mushaf. */
  pendingFits(): boolean {
    const last = normalizeTranscript(this.pending).trim();
    return !last || this.ptr >= this.words.length || this.callsNext(last) || simWord(last, this.words[this.ptr]) >= 0.72;
  }

  /** A stretch followed back from word `was` (due) to words start..end-1 (end: the next due there) that is a slide into an
   *  ayah's ending: `was` is inside its ayah (not its first word), the ayah behind is two or more before it, the stretch
   *  did not begin at that ayah's first word, and it reached that ayah's last word or the one before it. */
  private endSlid(was: number, start: number, end: number): boolean {
    const W = this.words, a = W[start]?.idx;
    if (a === undefined || was <= 0 || was >= W.length || W[was].idx !== W[was - 1].idx || W[was].idx - a < 2) return false;
    if (start === 0 || W[start - 1].idx !== a) return false;
    let last = start;
    while (last + 1 < W.length && W[last + 1].idx === a) last++;
    return end >= last;
  }

  /** Since the mark he was followed back to a place behind him (backFrom): the word that was due before that, or -1. */
  wentBackSince(m: { trail?: number }): number {
    return this.backFrom && m.trail !== undefined && this.backFrom.trail >= m.trail ? this.backFrom.ptr : -1;
  }

  /** That going back was the slip itself, not a return: a «أعد» fell on it. His place is the word that was due again
   *  (returned). 2026-11-19 21:47, 185 s: due 27:43 «فلما جاءت قيل أهكذا عرشك», he said «فلما جاء سليمان قال أهكذا…», the
   *  opening of 27:37: followed back there as a return; the «أعد» named 27:37 as the place to go back to, and 27:43 read
   *  right next was «skip 27:37→27:43», a second «أعد» (221 s). */
  undoBack(): number {
    const b = this.backFrom;
    this.backFrom = null;
    if (!b) return -1;
    this.ptr = Math.min(b.ptr, this.words.length);
    this.slipFrom = b.slip;
    this.skipped = null;
    this.tail = [];
    this.onTrack = true;
    return this.ptr;
  }

  /** The word of his not yet complete is a «يا» waiting for the word it calls (feed), and the mushaf's next word holds
   *  one: it fits. */
  private callsNext(last: string): boolean {
    if (/^[وف]?يا$/.test(last) && this.vocative.has(this.words[this.ptr]?.w)) return true;
    // ...or the first of the words a transcript writes for the word due (opensWord): the names of its opening letters so
    // far («الف لام» of «الٓمِّٓ»), «من» of «مِمَّا» before a cut (f2-najjayna 26:169: muted «breath» before, as the «من» was
    // followed back to 26:168's own; a half word is not judged)
    return this.opensWord(last.split(' '), this.ptr, 0);
  }

  /** After a «أعد»: word k is where he must go back to. A fath starts there, and a stretch that reads there is
   *  followed back to it first, until he goes back or reads on past the ayah he is in now. */
  slipAt(k: number, since?: { at: number; trail: number }) {
    if (k < 0 || k >= this.ptr) return;
    this.slipFrom = k; // the last «أعد» tells (an older place he neither went back to nor read on from gives way)
    this.slipTo = this.words[Math.min(this.ptr, this.words.length - 1)].idx;
    // (since: the tracker when the «أعد» was said, when it is played a moment later: what he read meanwhile counts as read on)
    this.slipMark = since ?? this.mark();
    this.wentOn();
  }

  /** Where he is to go on from: his place, or after a «أعد» the word he must go back to (the next session starts there). */
  resumeAt(): { ayah: Ayah; word: number } | undefined {
    const k = this.fathAt();
    const w = this.words[Math.min(k, this.words.length - 1)];
    if (!w) return undefined;
    let word = 0;
    while (k - word - 1 >= 0 && this.words[k - word - 1].idx === w.idx) word++;
    return k >= this.words.length ? this.position() : { ayah: this.ayat[w.idx], word };
  }

  /** Since the mark: 3+ words heard and every one of them followed at the place, in order (going back over words read
   *  is a repeat, no mistake), none left out between them, none in its Hafs form at a farsh word, none changed beyond
   *  the transcription's own kind of error (noiseLike: «ينزل» for «ننزل» is; «بالتي» for «بالذي» is not); at an ayah end
   *  too. On such a stretch the transcript cannot tell a slip from a mishearing. */
  followed(m: { seen: number; jumps: number; matched?: number; hafs?: number; odd?: number }): boolean {
    const seen = this.seen - m.seen;
    // (a last word cut short that is not taken as read, the cut being no dip, is a word changed already: see shortOdd)
    const odd = this.odd + (this.shortOdd && this.pendingShort() >= 0 && !this.forgiven(this.shortAt) ? 1 : 0);
    if (m.matched === undefined || seen < 3 || this.matched - m.matched !== seen || this.jumps !== m.jumps || this.hafs !== (m.hafs ?? 0) ||
        odd !== (m.odd ?? 0) || !this.onTrack)
      return false;
    const last = normalizeTranscript(this.pending).trim(); // a word not yet complete: it must fit too
    return !last || this.ptr >= this.words.length || this.callsNext(last) || simWord(last, this.words[this.ptr]) >= 0.72;
  }

  /** Since the mark: 3+ words, each as printed, in order with nothing left out (going back over them is a restart), up
   *  to a stop inside an ayah. The stretch is right, so far: a stop there is a breath. */
  /** Since the mark: one or two words, each exactly the mushaf's next at his place (going back to read them again is no
   *  jump), none in its Hafs form, stopped inside an ayah: he paused after a word or two and goes on. A «أعد» on that is
   *  the model taking an unfinished phrase for a wrong one (11-09 campaign: «طسم» alone, resumed at 26:2). */
  shortRight(m: { seen: number; exact: number; jumps: number; hafs?: number; at?: number; trail?: number }): boolean {
    const seen = this.seen - m.seen;
    return seen >= 1 && seen <= 2 && this.exactSince(m) === seen && this.jumps === m.jumps && this.hafs === (m.hafs ?? 0) && this.onTrack &&
      (this.midAyah() || this.wholeAyah(m.at));
  }

  /** The words since `at` are one whole ayah, its first word to its last: a short ayah read as printed («طسم», «يس»,
   *  «والقرآن الحكيم»; his 11-08 23:00 and 23:02 sessions and the 11-09 campaign: «أعد» on each). */
  private wholeAyah(at?: number): boolean {
    if (at === undefined || at >= this.ptr || this.ptr > this.words.length) return false;
    const idx = this.words[at].idx;
    return this.words[this.ptr - 1].idx === idx && (at === 0 || this.words[at - 1].idx !== idx) &&
      (this.ptr === this.words.length || this.words[this.ptr].idx !== idx);
  }

  readRight(m: { seen: number; exact: number; jumps: number; trail?: number }): boolean {
    const seen = this.seen - m.seen;
    if (!(seen >= 3 && this.exactSince(m) === seen && this.jumps === m.jumps && this.onTrack && this.midAyah())) return false;
    const last = normalizeTranscript(this.pending).trim(); // feed keeps a word until it is complete: the stretch's last one
    return !last || this.callsNext(last) || sim(last, this.words[this.ptr].w.replace(/ءا/g, 'ا')) >= 0.88;
  }

  /** Is this word in the text around the reciter's place? In salat the teacher may only say those (a fath). */
  isNear(word: string): boolean {
    if (word.length < 2) return false;
    const near = (at: number) => this.words
      .slice(Math.max(0, at - 40), at + 25) // behind: the fath for a skipped ayah
      .some((x) => x.w.startsWith(word) || word.startsWith(x.w) || simWord(word, x) >= 0.75);
    return near(this.ptr) || (this.slipFrom >= 0 && near(this.slipFrom));
  }

  /** The words of the fath as printed in the mushaf: from the reciter's place (after a slip into a similar ayah,
   *  from where he slipped) to the next waqf mark or the end of the ayah, so the teacher says exactly what is needed. */
  nextPhrase(): string {
    const k0 = this.fathAt();
    const n = this.fathRun(k0);
    return this.words
      .slice(k0, k0 + n)
      .map(({ t, w }) => (t ?? w).replace(/[\u06D6-\u06DB]/g, ''))
      .join(' ');
  }

  /** How many words (from index k0) a fath covers: up to the next waqf mark, or the ayah end (user 2026-11-06: «to the
   *  next waqf mark»), however far it is: a fath never stops inside a jumla (owner 2026-11-13). Until then one further
   *  than 10 words was cut at 6 (11 % of the mushaf's words are that far from a mark: a stop in the middle of a phrase,
   *  and in the recording a cut in the voice). The recording decides the rest (session fathSpan): where the reciter
   *  reads through that mark, his clip runs on to the next one he stops at. */
  private fathRun(k0: number): number {
    let n = 1;
    for (let k = k0; k < this.words.length; k++, n++) {
      const { t, idx } = this.words[k];
      if (/[\u06D6-\u06DB]/.test(t ?? '') || this.words[k + 1]?.idx !== idx) break;
    }
    return Math.min(n, Math.max(1, this.words.length - k0));
  }

  /** Where a fath starts and how many printed words it covers (the words of nextPhrase): the recorded fath (fath.ts)
   *  plays those words of the reciter's recording, and on to his stop. */
  fathPlace(): { ayah: Ayah; word: number; count: number } | undefined {
    const k0 = this.fathAt();
    const w0 = this.words[k0];
    if (!w0) return undefined;
    const last = this.words[k0 + this.fathRun(k0) - 1];
    return { ayah: this.ayat[w0.idx], word: w0.pk, count: last.pk - w0.pk + 1 };
  }

  /** The mushaf's own words from index `from` to `to` (exclusive), as printed in this riwaya, with the number after
   *  each ayah that ends inside: what a stretch read right is shown as. */
  printed(from: number, to: number): string {
    const out: string[] = [];
    for (let k = Math.max(0, from); k < Math.min(to, this.words.length); k++) {
      const { t, w, idx } = this.words[k];
      out.push(t ?? w);
      if (this.words[k + 1]?.idx !== idx) out.push(this.ayat[idx].a.toLocaleString('ar-EG'));
    }
    return out.join(' ');
  }

  /** A word the transcript cannot be matched on (one letter: «صٓ», «قٓ», «نٓ», which feed skips). */
  tooShort(k: number): boolean {
    return (this.words[k]?.w.length ?? 2) < 2;
  }

  /** Word index k as the mushaf prints it: the ayah's id and its printed word (0-based). */
  /** The mushaf's word k as printed, and the ayah's number when it is the ayah's last word (as printed() writes them). */
  wordAt(k: number): { text: string; num?: string; hafs?: [number, number][] } | undefined {
    const x = this.words[k];
    if (!x) return undefined;
    const text = x.t ?? x.w;
    const hafs = x.h && this.hafsAt.has(k) ? riwayaMarks(text, x.w, x.h) : undefined;
    return { text, num: this.words[k + 1]?.idx !== x.idx ? this.ayat[x.idx].a.toLocaleString('ar-EG') : undefined, ...(hafs && { hafs }) };
  }
  printedAt(k: number): { id: number; k: number } | undefined {
    const w = this.words[k];
    return w && { id: this.ayat[w.idx].id, k: w.pk };
  }

  /** The words followed since hit `from` read `phrase` (two words, e.g. «الله اكبر») where the mushaf has it, in order
   *  from his place: the word before it followed too, or his place at its first word when `from` began (`startedAt`).
   *  A takbir that is the ayah's own (29:45 «ولذكر الله اكبر») is recitation, not the start of a salat. */
  readPhrase(phrase: RegExp, from: number, startedAt: number): boolean {
    const h = this.hits;
    for (let i = Math.max(1, from + 1); i < h.length; i++) {
      const k = h[i - 1];
      if (h[i] !== k + 1 || !this.words[k] || !phrase.test(`${this.words[k].w} ${this.words[k + 1].w}`)) continue;
      if (startedAt === k || (i >= 2 && h[i - 2] === k - 1)) return true;
    }
    return false;
  }

  /** The ayah of the word at index k. */
  ayahAt(k: number): Ayah | undefined {
    const w = this.words[k];
    return w && this.ayat[w.idx];
  }

  /** The index after the last word of the ayah word k is in. */
  ayahEnd(k: number): number {
    const i = Math.max(0, Math.min(k, this.words.length - 1));
    let e = i;
    while (e < this.words.length && this.words[e].idx === this.words[i].idx) e++;
    return e;
  }

  /** What the teacher said, when it is the mushaf's words at a place in the range, as printed there, nearest place
   *  first (the transcript of its voice carries wrong vowels and stray letters: «يَשْعُرُونَ»). */
  asPrinted(said: string): string | undefined {
    const ws = normalizeTranscript(said.replace(/[…«»"]/g, ' ')).split(' ').filter(Boolean);
    const redo = ws[0] === 'اعد' && ws.length > 1;
    if (redo) ws.shift();
    if (ws.length < 2 && (ws[0]?.length ?? 0) < 6) return undefined;
    const last = this.words.length - ws.length;
    const places = Array.from({ length: Math.max(0, last + 1) }, (_, k) => k).sort((a, b) => Math.abs(a - this.ptr) - Math.abs(b - this.ptr));
    const k = places.find((p) => ws.every((w, i) => simWord(w, this.words[p + i]) >= 0.8));
    if (k === undefined) return undefined;
    return (redo ? 'أعِد: ' : '') + this.printed(k, k + ws.length);
  }

  /** Words left in the current ayah (the transcript often drops the last word of a stretch). */
  leftInAyah(): number {
    let n = 0;
    while (this.ptr + n < this.words.length && this.words[this.ptr + n].idx === this.words[this.ptr].idx) n++;
    return n;
  }

  /** The next words to recite (without tashkeel), from the reciter's place: the hint for a fath. */
  nextWords(n = 3): string {
    return this.words.slice(this.ptr, this.ptr + n).map((x) => x.w).join(' ');
  }

  /** Last ayah fully passed. */
  lastDone(): Ayah | undefined {
    if (!this.ptr) return undefined;
    const idx = this.words[this.ptr - 1].idx;
    const endOfAyah = this.ptr >= this.words.length || this.words[this.ptr].idx !== idx;
    return endOfAyah ? this.ayat[idx] : idx > 0 ? this.ayat[idx - 1] : undefined;
  }

  progress(): number {
    return this.words.length ? this.ptr / this.words.length : 0;
  }
}
