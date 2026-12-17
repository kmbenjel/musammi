// The second ear: before a «أعِد» is played, what he said is read once more from another transcription of the same
// audio, and the «أعِد» is dropped when that one reads the mushaf's words right (user, 2026-11-10: of the 29 «أعد» of
// his 11-09 night sessions 13 were false, nearly all on stretches Google's live transcript had written wrong, so no
// guard could vouch for them; N1 report). It can only take a «أعِد» back, never add one, and with no answer in time the
// «أعِد» plays as before.
//
// Speed first (the user's first priority): the ear does not wait for a «أعِد» to be asked. The mic goes to it while he
// recites, as it goes to the teacher, in the same stretches; each stretch's words come back ~0.2 s after its cut (probe
// 2026-11-10: the final 200–220 ms after activityEnd for audio sent as it was spoken, then generationComplete), which is
// before the teacher's reply (~1 s after the cut, 0.6 s at the soonest in 130 replies). So when a «أعِد» comes the second
// reading is already there, and nothing is added to the time it takes. (The same audio sent in one burst once the «أعِد»
// is known took 1–2 s, 0.2 s + a quarter of its length: rejected.)
//
// - secondOpinion(): the verdict, pure. The second transcript is read against the mushaf from the word he was at when
//   the audio began, by a tracker of its own, with the rule the session's guards use on the first transcript
//   (tracker.since: nothing passed over, nothing said in a word's place, or put right by himself before the reply).
// - LiveEar: the transport, a connection of its own on the live transcription model (as stopword.ts has): manual
//   activity, one activity per stretch. An activity opened before the last one's final has come loses that final
//   (stopword.ts), so the next stretch's frames wait for it (a fifth of a second) and follow at once.
// What it cannot do: the transcription knows the Qur'an and sometimes writes the mushaf's word where he said another
// or none («قالوا أرجه وابعث» heard as «قالوا أرجه وأخاه», his 11-09 22:52 audio, twice of twice). So it vouches only as
// far as the first transcript itself got, and never for a word it did not write.
import { joinLetters, PositionTracker, type Ayah, type HafsDiffs } from './reference';
import { normalizeTranscript } from '../utils/arabic';

/** What the ear heard when a stretch ended: the words, and how many stretches they cover (2: the stretch before it
 *  was heard again with it, as one). */
export interface Heard {
  text: string;
  stretches: number;
}

export interface Ear {
  /** One mic frame (PCM 16 kHz mono, base64) on its way to the teacher, in order, and whether his voice is in it; null:
   *  a frame the ear is not given (the teacher's link is slow and comes first), so that it knows the stretch is not whole. */
  feed(data: string | null, voiced?: boolean): void;
  /** The stretch ends here (the session cut it): what this ear heard ('' when no word), or null when it cannot tell
   *  (no connection, no answer in time, audio lost). */
  cut(): Promise<Heard | null>;
  /** He recites: connect now, so that the stretches to come are heard. */
  warm?(): void;
  /** The teacher's own connection is back after a drop: an ear that gave up on the same outage tries again now. */
  revive?(): void;
  /** Off for a while after its connections failed (MAX_FAILS): no second ear to ask now. */
  off?(): boolean;
  /** Nothing to hear for a while: the connection is let go. */
  rest?(): void;
  close(): void;
}

export interface Opinion {
  right: boolean;
  why: string; // right: 'followed' | 'corrected'; else what kept it from vouching
  words: number; // words the second transcript holds
}

/** What the first transcript made of the same audio: how many words it wrote; the furthest word of the range it
 *  followed as the mushaf has it, plus one (0: none); and a word of the mushaf it heard him pass over, between two words
 *  it followed one after the other inside a stretch (-1: none). */
export interface FirstHearing {
  words: number;
  reach: number;
  passed: number;
  /** A word it wrote in another's place that is a similar ayah's own word there («ماذا», al-Ṣāffāt 85, for 26:70's «ما»):
   *  what to call it in the reason. Unset: none. */
  twin?: string;
  /** The first word it wrote of that audio ('' or unset: none). */
  head?: string;
  /** The words of the mushaf it wrote as the mushaf has them (index into the range's words). Unset: none. */
  own?: number[];
  /** The words it followed at a word of the mushaf that hold a letter more than that word has, each as written. */
  near?: { k: number; said: string }[];
}

/** G5 step 4 (12-15 §4.2; VETO17 12-17): the second ear's line read as G5's ear-detector (det.py `eq`) reads it.
 *  `detector`: a word of its window that the strict reading found nowhere is taken for the mushaf's word in three
 *  spellings that are the transcription's or the cut's doing, never his (detectorSpelling); and a single head word of
 *  the window that neither hearing wrote is no word «not read» when the ear's own earlier reading of that audio holds
 *  it between the word before it and this window's words (I1 #29, the «passed over» rule). The wait for the ear's
 *  words is the one the app already has (session.ts EAR_WAIT_MS, 0.5 s): nothing here waits. */
export const EAR_VETO = { detector: true };
// det.py TANWIN_T: what a ta marbuta with its tanwin run into the next word is written as («ائمتي يهدون» for «أئمةً يهدون»)
const TANWIN_T = new Set(['ت', 'تي', 'تن', 'تم', 'تو', 'تا']);
const foldSeat = (w: string) => w.replace(/ا/g, '').replace(/[ؤ]/g, 'و').replace(/[ئ]/g, 'ي').replace(/ء/g, '');

/** Is `said`, a word of the ear's window that its strict reading found nowhere, the mushaf's word `own` (letters only;
 *  `hafs`: Hafs's form of it where Warsh reads otherwise) as the transcription or the cut writes it? Never Hafs's form:
 *  a Warsh word said as Hafs reads it is his slip («وتوكل» for «فتوكل»). `head`: the window's first word; `firstOwn`:
 *  the first hearing wrote the mushaf's word there; `firstHead`: the first hearing's own first word of that audio.
 *  - the tanwin run into the next word (only where the first hearing wrote the word as the mushaf has it: «رحمتي» for
 *    «رحمةً» could be his «ورحمتي»): r84 «ائمتي» for 32:24 «أئمة», 4 of G5's 20 false «أعِد»;
 *  - the head word's first letter lost where the ear's audio began, as the first hearing wrote it too: r19 «توكل» for
 *    26:216 (Warsh) «فتوكل» at the clip's first second (2 of 20);
 *  - the same word begun twice and written as one, the head of the word said again («واويجعلكم» for «ويجعلكم»: «وا…
 *    ويجعلكم»; f5-amman, the false «أعِد» of his own 11-29 session). Not «وقال» for «قال»: the letters before are no
 *    head of the word. */
export function detectorSpelling(said: string, own: string, hafs: string, head: boolean, firstOwn: boolean, firstHead: string, headDip = false): boolean {
  if (!said || !own) return false;
  const fs = foldSeat(said), fo = foldSeat(own);
  if (hafs && (said === hafs || fs === foldSeat(hafs))) return false;
  if (firstOwn && own.length >= 3 && own.endsWith('ه') && said.length > own.length - 1 && foldSeat(said.slice(0, own.length - 1)) === foldSeat(own.slice(0, -1)) && TANWIN_T.has(said.slice(own.length - 1))) return true;
  if (!head) return false;
  // (RV17 F2) the head letter lost at the cut: only where the cut before the window fell inside his voice (`headDip`:
  // his voice back within HEAD_DIP_MS, session.ts), the one place a cut can take a letter. After a real pause both
  // hearings writing «سبح» for 110:3 «فسبح» is his own dropped «ف», and keeps its «أعِد».
  if (headDip && fs.length >= 3 && fo.length === fs.length + 1 && fo.endsWith(fs) && said === firstHead) return true;
  // (RV17 F2) the word begun twice: the head said again as a syllable of its own («وا… ويجعلكم» written «واويجعلكم»),
  // two letters or more as written. One letter more («ووجوه» for «وجوه», «ففسبح») is an added «و»/«ف»: his slip.
  const extra = fs.length - fo.length;
  return fo.length >= 3 && extra >= 1 && extra <= 2 && said.length - own.length >= 2 && fs.endsWith(fo) && fo.startsWith(fs.slice(0, extra));
}

const COVER = 0.7; // the second transcript must hold this share of the words the first one wrote
// What is said before a surah and is no word of it: the transcript writes it with the stretch, and each of its words
// counted as a word said in the first word's place.
const BEFORE = ['اعوذ بالله من الشيطان الرجيم', 'بسم الله الرحمن الرحيم'].map((x) => x.split(' '));

/**
 * Does `heard`, a second transcript of the audio a «أعِد» is about, read the mushaf right? From word `at` of the range
 * (his place when that audio began): every word followed in order, none passed over, none said in another's place, or
 * whatever he said wrong gone back to and read right up to where he had got (the session's «followed» and «corrected»).
 * It vouches only for what it heard, and not against what the first transcript heard plainly:
 * - a transcript shorter than the first one, or that stops before the furthest word the first one followed, leaves that
 *   word unheard, and the mistake may be there («قالوا أرجه وأخاه» for «قالوا أرجه وابعث»: three right words, and the
 *   «وابعث» the first transcript had heard is not among them);
 * - a word the first transcript heard him pass over, its two neighbours each heard as the mushaf has them, is not made
 *   good by a second one that writes it: the transcription fills such a word in from its own knowledge of the text
 *   (the same audio as «قالوا أرجه وأخاه وابعث في المدائن حاشرين», the whole ayah, 4 readings of 9);
 * - nor is a word the first transcript wrote in another's place when it is a similar ayah's own word there: that is the
 *   slip between two mutashabih ayat itself, which no transcript writes by chance, while the second one, given the ayah
 *   before again as its lead, writes the surah's own word (12:41 replayed 31 times before this rule, his «…وقومه ماذا
 *   تعبدون» for 26:70 «…وقومه ما تعبدون» right after 26:69: the first hearing wrote «ماذا» 21 times, the second «ما» 31
 *   times of 31, and it took the «أعِد» back 19 times; said after «قالوا نعبد أصناما» instead, both wrote «ماذا» every
 *   time. With the rule, 6 runs: the «أعِد» played in all 4 where the first hearing had «ماذا»).
 */
export function secondOpinion(ayat: Ayah[], diffs: HafsDiffs, at: number, heard: string, first: FirstHearing, how: { strict?: boolean; dip?: boolean; pairs?: Set<string>; headHeard?: number[]; headDip?: boolean } = {}): Opinion {
  // the opening letters spelled apart are one word (the tracker joins them, but only if they reach it: «ط س م» for 26:1,
  // his 22:49 audio replayed, was dropped letter by letter here and «طسم» counted as not read)
  const plain = normalizeTranscript(heard).split(' ').filter(Boolean);
  let said = joinLetters(plain.join(' ')).split(' ').filter((w) => w.length >= 2);
  const no = (why: string): Opinion => ({ right: false, why, words: said.length });
  if (said.length < 2) return no('too short');
  if (said.length < Math.ceil(first.words * COVER)) return no(`short of the first hearing (${said.length} of ${first.words} words)`);
  const read = (words: string[], from = at) => {
    const t = new PositionTracker();
    t.setRange(ayat, false, diffs);
    t.strict = !!how.strict; // (in salat it vouches for no word the transcript did not write as the mushaf has it)
    // each hearing is taken on the words it wrote as the mushaf has them: a word this one wrote as one that only looks
    // like the mushaf's, where the first hearing wrote the mushaf's own, is not held against him (2026-11-26 23:30,
    // 905 s, 29:33 read right: the live transcript «…وضاق بهم ذرعا … إن منجوك», the ear «…وضاقت بهم ذرعا … انا منجوك»,
    // «not read: «وَضَاقَ»», and «أعِد» on «إن منجوك»; J3 #16). Not in salat.
    // Not a word this one wrote that makes, with its neighbour, a pair standing elsewhere in the mushaf (`how.pairs`),
    // nor one that is the mushaf's word with a ta, waw, alif or ya more or less at one end («كانت» for «كان»: his own
    // slip of gender, number or person, which the live transcript fills in with the mushaf's word; R3 §3. The session's
    // own «وضاقت» for «وضاق» is of that shape and is held against him again).
    if (!how.strict) {
      t.held = new Set(first.own ?? []);
      t.heldPairs = how.pairs ?? null;
    }
    t.dip = !!how.dip; // (its reading ends at the stretch's own cut: a last word cut short is read only if that was a dip)
    t.matched = 6; // his place is known: a stretch that reads further on is a skip, not a start
    t.startAtWord(from);
    const m = t.mark();
    t.feed(words.join(' ') + ' ');
    return { t, m, r: t.since(m) };
  };
  // The istiʿadha and the basmala said before the surah are no words of it (they fit nowhere, and counted as four words
  // said in the first word's place); and the opening letters said alone after them, spelled letter by letter by this
  // transcript and the mushaf's own at his place, are a whole stop read right: one word, where three are asked of any
  // other stretch (2026-11-24 20:00, 95 s, 28:1: the ear's «بسم الله الرحمن الرحيم ط س م» was «no run of right words at
  // the end», and «أعِد» played on the live transcript's «طه»; J2 #1). Never where the mushaf's own words at his place
  // are the basmala's (al-Fatiha 1:1 in Hafs).
  let lead = 0;
  for (const b of BEFORE) if (b.every((w, i) => said[lead + i] === w) && said.length > lead + b.length) lead += b.length;
  if (lead && !how.strict) {
    const t = read([]).t;
    if (t.plainAt(at) !== said[0]) {
      const rest = said.slice(lead);
      const spelled = plain.length >= 2 && plain.slice(-2).every((w) => w.length === 1); // its last word is letters said one by one
      if (rest.length === 1 && spelled) {
        const y = read(rest);
        const ok = y.r.brk < 0 && !y.r.broke && y.r.pass === 1 && y.t.heardSince(y.m).own.length === 1;
        return ok ? { right: true, why: 'followed', words: said.length } : no(`not read: «${y.t.printed(at, at + 1)}»`);
      }
      if (rest.length >= 2) said = rest;
    }
  }
  let x: ReturnType<typeof read> & { relaxed?: string } = read(said);
  // The window opens inside a word: what is left of it comes back as a word of its own, which fits nowhere and counted as
  // a word said in the due word's place (2026-11-19 21:08, 410 s: «…مما | يعملون | فنجيناه وأهله» read right, the ear
  // wrote «ما يعملون فنجيناه واهله», the «ما» of «مما», and its verdict was «not read: «يَعْمَلُونَ»»; 22:13, 14 s: «في السوء…»
  // from «ويكشف السوء»). Such a first word is left out when the rest then reads right: one that is the tail of the
  // mushaf's word just before his place, or of three letters at most; never one the first hearing wrote too (a word
  // both heard there was said).
  const edge = said[0];
  const stray = x.t.strayedSince(x.m)[0];
  if (x.r.brk >= 0 && said.length >= 3 && stray?.said === edge && stray.before === '' && edge !== first.head) {
    const before = at > 0 ? x.t.plainAt(at - 1) : '';
    if (edge.length <= 3 || (before.length > edge.length && before.endsWith(edge))) {
      const y = read(said.slice(1));
      if (y.r.brk < 0) x = y;
    }
  }
  // Its words begin a word or two after his place, and the first hearing wrote those words as the mushaf has them: they
  // were said, and this reading is taken from the word after them (2026-11-27 20:48, 143 s, 31:15 read right: the live
  // transcript «من خردل | فأتكم», the ear «خردل فتكن في», «not read: «مِّنْ»», and «أعِد» played; J4 #4).
  // Only with a witness that its audio began late: its own reading of an earlier stretch holds those words
  // (`how.headHeard`, session.ts). The live transcript alone fills a short word in from the text: 31:16 «من» left out at
  // the head of a stretch, written «من خردل» by it, was vouched for (R3 §3).
  if (x.r.brk >= 0 && !how.strict) {
    const own = new Set(first.own ?? []), late = new Set(how.headHeard ?? []);
    for (let k = at; k < at + 2 && own.has(k) && late.has(k); k++) {
      const y = read(said, k + 1);
      if (y.r.brk >= 0 || y.r.broke) continue; // (its own words in order from there, none gone back to)
      x = y;
      break;
    }
    // (EAR_VETO.detector, I1 #29: the same with ONE head word neither hearing wrote, when its own earlier reading is the
    // witness: w27 29:11 (Warsh) «…للذين آمنوا اتبعوا سبيلنا ولنحمل» at one cut, «سبيلنا ولنحمل خطاياكم» at the next, the first
    // hearing «سبيلنا»: «not read: «اُ۪تَّبِعُواْ»», a false «أعِد» in 2 of 5 runs)
    if (x.r.brk === at && EAR_VETO.detector && !own.has(at) && late.has(at)) {
      const y = read(said, at + 1);
      if (y.r.brk < 0 && !y.r.broke) x = { ...y, relaxed: `«${y.t.printed(at, at + 1)}» heard at the cut before` };
    }
  }
  // (EAR_VETO.detector: a word found nowhere that is the mushaf's word as the transcription or the cut writes it,
  // detectorSpelling; read again with the mushaf's word in its place, three words at most)
  if (x.r.brk >= 0 && !how.strict && EAR_VETO.detector) {
    let words = [...said];
    const notes: string[] = [];
    for (let n = 0; n < 3 && x.r.brk >= 0; n++) {
      const k = x.r.brk;
      const s = x.t.saidFor(x.m, k);
      if (!s) break;
      // (its place among the words read: as the tracker counts them, else the same word after the same word)
      const i = words[s.i] === s.said ? s.i : words.findIndex((w, j) => w === s.said && (j === 0 ? !s.before : words[j - 1] === s.before));
      const own = x.t.plainAt(k);
      if (i < 0 || !detectorSpelling(s.said, own, x.t.hafsPlainAt(k), i === 0, !!first.own?.includes(k), first.head ?? '', !!how.headDip)) break;
      words = words.map((w, j) => (j === i ? own : w));
      notes.push(`«${s.said}» for «${x.t.printed(k, k + 1)}»`);
      const y = read(words);
      if (y.r.brk >= 0 && y.r.brk <= k) break; // (no further on: the word was not what kept it)
      x = { ...y, relaxed: notes.join(', ') };
    }
  }
  const { t, m, r } = x;
  if (r.brk >= 0) return no(`not read: «${t.printed(r.brk, r.brk + 1)}»`);
  if (r.pass < Math.min(3, r.words)) return no('no run of right words at the end');
  if (r.broke && !r.caught) return no('put right, but not up to where he had got');
  // (as far as it got: a reading that went back over its words afterwards heard them, 22:52 replayed at 166 s: «العالمين |
  // فاتيا فرعون فقولا», back to the ayah's start after «أعد»)
  if (t.heardSince(m).reach < first.reach) return no(`stops before «${t.printed(first.reach - 1, first.reach)}», which the first hearing has`);
  if (first.passed >= 0) return no(`the first hearing has «${t.printed(first.passed, first.passed + 1)}» passed over`);
  if (first.twin) return no(`the first hearing has ${first.twin}`);
  // What both hearings wrote alike, letter for letter, in a word's place, with a letter more than that word has, is what
  // he said, not the transcription's doing: this reading took it for the mushaf's word on its likeness alone (2026-11-23 01:22,
  // 85 s, 26:186 «وَإِن نَّظُنُّكَ»: he said «وإنا لنظنك», 7:66's wording; the live transcript wrote «وإنا لنظن», the ear
  // «وإنا لنظنك», «followed», and the «أعِد» was dropped; J5 M5).
  const both = t.longerSince(m).find((n) => first.near?.some((f) => f.k === n.k && f.said === n.said));
  if (both) return no(`both hearings have «${both.said}» for «${t.printed(both.k, both.k + 1)}»`);
  return { right: true, why: (r.broke ? 'corrected' : 'followed') + (x.relaxed ? ` (read as the detector reads it: ${x.relaxed})` : ''), words: said.length };
}

const WS_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained?access_token=';
// The final comes ~0.2 s after a stretch closes, later when the stretch was short and the one sent again before it long
// (audio sent in a burst is read at about four times its speed): by then it is not coming.
const FINAL_WAIT_MS = 1500;
const QUEUE_MAX = 300; // frames (30 s) kept while the connection is not up: more is a stretch too old to matter
const AGAIN_MAX = 80; // frames (8 s), from his first sound: a stretch longer than this is not sent again before the next one
const LEAD_FRAMES = 3; // the quiet kept before his first sound
// ~2 s of audio waiting in its own socket beyond what this stretch's start sent at once (the stretch before, again: up to
// ~350 KB in one go, which alone tripped this check and left 45 % of the stretches unvouched in a live run, 11-10): the
// link is slow, a frame more would only take from the teacher's
const BEHIND_BYTES = 90_000;
const MAX_FAILS = 3; // connections in a row that never came up or dropped at once: no second ear for a while
const RETRY_MS = 60_000; // ...then one more try when he next recites
const LIVED_MS = 5000; // a connection that lasted this long was no failure

interface Frame {
  data: string;
  voiced: boolean;
}

interface Cut {
  done: (heard: Heard | null) => void;
  text: string;
  stretches: number;
  whole: boolean; // every frame of its stretch went out
  timer?: ReturnType<typeof setTimeout>;
}

/** The second ear on the live transcription model (token.ts mintEarToken: text out, manual activity, verbatim). */
export class LiveEar implements Ear {
  private ws: WebSocket | null = null;
  private live = false; // setup complete
  private connecting = false;
  private wanted = false; // warm: frames are taken, a lost connection is opened again
  private closed = false;
  private fails = 0;
  private retryAt = 0;
  private gaveUp = false; // off after MAX_FAILS while wanted (revive)
  private upAt = 0;
  private open = false; // an activity is open on the connection
  private joined = false; // ...and it began with the stretch before, sent again
  private burst = 0; // the bytes of that stretch, sent at once when this activity opened
  private early = ''; // a final that came while its activity was still open
  private awaiting: Cut | null = null; // activityEnd sent: its final is awaited, and nothing goes out meanwhile
  private queue: (Frame | Cut)[] = []; // frames and cuts not yet sent, in order
  private whole = true; // no frame of the stretch being said was lost
  private missed = false; // a frame of the stretch being said came while it was not listening
  private cur: string[] = []; // the frames of the stretch being said, as sent
  private voicedAt = -1; // the first of them with his voice
  private prev: string[] | null = null; // the stretch before it, whole: sent again ahead of the next one

  constructor(
    private getToken: () => Promise<{ token: string; model: string }>,
    private note: (what: string) => void = () => {},
  ) {}

  warm() {
    if (this.closed) return;
    if (!this.wanted && this.fails >= MAX_FAILS) {
      if (Date.now() < this.retryAt) return;
      this.fails = MAX_FAILS - 1; // one try
    }
    // the stretch under way began before it listened (not when it is warmed before the stretch's first frame, as at the
    // session's start: its first stretch was «not whole» for nothing, and a «أعِد» on it could not be checked)
    if (!this.wanted && this.missed) this.whole = false;
    this.missed = false;
    this.wanted = true;
    this.gaveUp = false;
    if (!this.ws && !this.connecting) void this.connect();
  }

  /** (Its tries come 0.3 s and 0.6 s apart: a phone's outage of a few seconds, which the teacher's connection rides out,
   *  put it off for RETRY_MS, 12-15 21:24: «second ear off: Failed to fetch» at 9 s, the teacher back at 13 s.) Only an
   *  ear that gave up while wanted: one let go (rest) stays so. */
  revive() {
    if (this.closed || this.wanted || !this.gaveUp) return;
    this.retryAt = 0;
    this.fails = 0; // its full tries again, not the one try of warm() (Codex 12-16: one blip after a revive put it off again)
    this.warm();
  }

  off() {
    return this.gaveUp;
  }

  rest() {
    this.gaveUp = false;
    this.wanted = false;
    this.fail();
    this.drop();
  }

  close() {
    this.closed = true;
    this.rest();
  }

  feed(data: string | null, voiced = true) {
    if (!this.wanted) {
      this.missed = true;
      return;
    }
    if (data === null) return this.spoil();
    this.queue.push({ data, voiced });
    if (this.queue.length > QUEUE_MAX) {
      // not up for 30 s: the oldest frame goes, and the stretch it belongs to cannot be vouched for
      const old = this.queue.shift()!;
      if ('done' in old) old.done(null);
      else this.spoil();
    }
    this.pump();
  }

  cut(): Promise<Heard | null> {
    if (!this.wanted) {
      this.missed = false; // (the next stretch begins here)
      return Promise.resolve(null);
    }
    return new Promise((done) => {
      this.queue.push({ done, text: '', stretches: 1, whole: true });
      this.pump();
    });
  }

  /** A frame was not sent: the first cut still waiting in the queue (or the stretch being said) lost audio. */
  private spoil() {
    const next = this.queue.find((x): x is Cut => 'done' in x);
    if (next) next.whole = false;
    else this.whole = false;
  }

  private pump() {
    while (this.live && !this.awaiting && this.queue.length) {
      const x = this.queue.shift()!;
      if (!('done' in x)) {
        if (!this.open) {
          this.send({ realtimeInput: { activityStart: {} } });
          this.open = true;
          // the stretch before goes first: the two are read as one, and a word at the cut between them keeps its neighbours
          // (not on a link already behind: the window is then the stretch alone)
          if ((this.ws?.bufferedAmount ?? 0) > BEHIND_BYTES) this.prev = null;
          this.joined = !!this.prev;
          this.burst = 0;
          for (const f of this.prev ?? []) this.burst += this.send({ realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: f } } });
          this.prev = null;
        }
        this.audio(x.data);
        if (this.voicedAt < 0 && x.voiced) this.voicedAt = this.cur.length;
        this.cur.push(x.data);
        continue;
      }
      if (!this.whole) x.whole = false;
      this.whole = true;
      // the stretch as it will be sent again: from just before his first sound (the silence he kept before it is left out)
      const said = this.voicedAt < 0 ? [] : this.cur.slice(Math.max(0, this.voicedAt - LEAD_FRAMES));
      this.cur = [];
      this.voicedAt = -1;
      if (!this.open) {
        x.done(x.whole ? { text: '', stretches: 1 } : null); // no frame went out for it: nothing was said
        continue;
      }
      this.send({ realtimeInput: { activityEnd: {} } });
      this.open = false;
      x.text = this.early;
      x.stretches = this.joined ? 2 : 1;
      this.early = '';
      this.prev = x.whole && said.length > 0 && said.length <= AGAIN_MAX ? said : null;
      this.awaiting = x;
      x.timer = setTimeout(() => this.answered(x, false), FINAL_WAIT_MS);
    }
  }

  private audio(data: string) {
    if ((this.ws?.bufferedAmount ?? 0) > BEHIND_BYTES + this.burst) {
      this.whole = false; // not sent: the stretch cannot be vouched for
      return;
    }
    this.send({ realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data } } });
  }

  /** The stretch's final is in (`ended`: the server closed its turn), or it is not coming. */
  private answered(cut: Cut, ended: boolean) {
    if (this.awaiting !== cut) return;
    clearTimeout(cut.timer);
    this.awaiting = null;
    const text = cut.text.trim();
    cut.done(cut.whole && (ended || text) ? { text, stretches: cut.stretches } : null);
    this.pump();
  }

  /** Whatever waits is answered null: the connection is gone or let go. */
  private fail() {
    const a = this.awaiting;
    this.awaiting = null;
    if (a) {
      clearTimeout(a.timer);
      a.done(null);
    }
    for (const x of this.queue) if ('done' in x) x.done(null);
    this.queue = [];
    this.open = this.joined = false;
    this.burst = 0;
    this.whole = true;
    this.early = '';
    this.cur = [];
    this.voicedAt = -1;
    this.prev = null;
  }

  /** The bytes it put in the socket (0: not open). */
  private send(obj: unknown): number {
    if (this.ws?.readyState !== WebSocket.OPEN) return 0;
    const m = JSON.stringify(obj);
    this.ws.send(m);
    return m.length;
  }

  private drop() {
    const ws = this.ws;
    this.ws = null;
    this.live = false;
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    ws.close();
  }

  private async connect() {
    this.connecting = true;
    let token: string, model: string;
    try {
      ({ token, model } = await this.getToken());
    } catch (e) {
      this.connecting = false;
      return this.lost(String((e as Error)?.message ?? e));
    }
    this.connecting = false;
    if (this.closed || !this.wanted) return;
    const ws = new WebSocket(WS_URL + encodeURIComponent(token));
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => this.send({ setup: { model } });
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.lost(e.reason || `code ${e.code}`);
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      const msg = JSON.parse(typeof e.data === 'string' ? e.data : new TextDecoder().decode(e.data));
      if (msg.setupComplete !== undefined) {
        this.live = true;
        this.upAt = Date.now();
        // what queued while it connected: stretches already cut are too old to wait for, the one being said goes out
        let last = -1;
        this.queue.forEach((x, i) => 'done' in x && (last = i));
        for (const x of this.queue.splice(0, last + 1)) if ('done' in x) x.done(null);
        this.pump();
        return;
      }
      const cut = this.awaiting;
      const sc = msg.serverContent;
      if (!sc) return;
      const final: string = sc.inputTranscription?.text ?? '';
      if (!cut) {
        if (final && this.open) this.early += final; // (not seen in the probes: a final before its activity's end)
        return;
      }
      cut.text += final;
      if (sc.generationComplete || sc.turnComplete) this.answered(cut, true);
    };
  }

  /** The connection ended (Google limits one to 10 minutes) or never came up: what waited is answered null, and another
   *  one is opened while he recites, unless they keep failing. */
  private lost(why: string) {
    if (this.closed) return;
    const lived = this.live && Date.now() - this.upAt >= LIVED_MS;
    this.live = false;
    this.fail();
    if (lived) this.fails = 0;
    else if (++this.fails >= MAX_FAILS) {
      this.wanted = false;
      this.gaveUp = true;
      this.retryAt = Date.now() + RETRY_MS;
      return this.note('second ear off: ' + why.slice(0, 80));
    }
    this.whole = false; // the stretch under way lost its beginning
    if (this.wanted && !this.connecting) setTimeout(() => this.wanted && !this.ws && !this.connecting && void this.connect(), 300 * this.fails);
  }
}
