// The whole live session: mic → Gemini Live → speaker, like the Gemini Live app, tuned for recitation.
//
// Turn-taking (verified against gemini-3.8-live in test/live_check.ts):
// - Automatic VAD drops melodic recitation, so turns are driven manually at the reciter's pauses.
// - After activityEnd the next activityStart must wait until the model has answered
//   (generationComplete), or ~1.5 s of no output (it chose silence); a start sent earlier is either
//   dropped or cancels the answer. Audio recorded meanwhile is held and flushed after the start.
// - The server ends a generation with two messages: generationComplete, then turnComplete (30 ms later as a rule, up
//   to seconds after a spoken answer); one cut short by the next activityStart ends with «interrupted», then
//   turnComplete. The turn reopens on the first of them. The turnComplete that trails behind is not an answer to a
//   stretch cut meanwhile (an owed cut falls on the first mic frame after the reopen, 10 ms after it): the turn stays
//   closed for that stretch's own answer. Every generation is known by the turn it began in (genBegins), and an end
//   that belongs to a turn before the last cut reopens nothing (staleTurnEnd).
// - After a tool call (open_mushaf, exam_question) the spoken answer («تفضّل») comes in a later
//   generation, so the stretch stays closed until a generation with audio completes (or 8 s).
// - A stretch ends at a short pause while reciting and at a longer one while talking, so talking is not
//   cut mid-sentence. The transcript only arrives when a stretch closes, so the mode comes from the last
//   stretch (did it follow the mushaf?), and open_mushaf switches to reciting right away.
// - A dropped connection resumes with the last handle (or a new context if the server refuses it). Nothing says
//   whether the model's context survived, so the new turn carries a note of where we are (salat, exam, place).
// - Google closes a connection at ~600 s without a goAway (sessions 2026-10-28 11:08, 12:53), so after 7.5 min the
//   session hands over at a quiet moment: the model has answered, the mic is held as between stretches, the old
//   connection is closed and a new one resumes with the handle. Verified live 2026-10-29: the handle names the
//   whole session (3.8-live sends one, at setup, and never another) and resuming it restores the latest context;
//   a second connection is refused while the first is open («session is already connected to an existing client»).
// - A resumed session keeps the system instruction and the tools it was opened with: the new token's are ignored (probe
//   2026-11-10, N4). A mode or riwaya switch therefore hands over into a new context, told where we are (contextNote).

import { DEFAULT_PAUSES, LOUD, loudSpan, PauseSegmenter } from './pauses';
import { isNumberWord, joinLetters, readRunAfter, type ReadRun, type FarshHeard, formatReference, MushafLocator, PositionTracker, rangeFrom, readsLike, seatFold, sim, skeletonAr, skeletonLatin, type Ayah, type HafsDiffs, type SurahInfo } from './reference';
import { normalizeTranscript } from '../utils/arabic';
import { libraryNote, riwayaBrief } from './prompt';
import { translationTool, foreignReply, readingTranslation, readingSpoke, readingGenerationEnd, endReading } from '../translations/tool'; // the translation tool (client/src/translations/)
import { marksOf, namesAnEnd, phraseSpan, printedWords, recitationSpan, reciterOf, RECITERS, recitersText, surahWords, type AyahWords, type Span, type WordPlace } from './audio';
import { FathPlayer } from './fath';
import { riwayaOf, type RiwayaKey } from './riwayat';
import { frameLevel, holdsStopWord, hushIn, saysStop, StopListener } from './stopword';
import { asked, askedRange, askedToPlay, askedToSee, ayahWith, partRange, PART_NAME, thinPlayRequest, unreadPlay, type Athman, type Played } from './requests';
import { namedPassage, passageEnd, type Passage } from './passage';
import { QUIET, QuietGain, SALAT_GAIN } from './quiet';
import { similarAyah, twinSlip, twinWording, warmTwins } from './similar';
import { bestHits, findPhrase } from './phrase';
import { secondOpinion, type Ear, type FirstHearing, type Heard, type Opinion } from './ear';
import { translationTool as playTranslationTool, type Clip } from './translationAudio';

/** The mushaf of one riwaya, as the session needs it. */
export interface MushafData {
  key: RiwayaKey;
  quran: Ayah[];
  surahs: SurahInfo[];
  diffs: HafsDiffs;
  toHafs: Record<string, number>;
  athman?: Athman; // the hizb's eighths (requests.ts partRange); none for a riwaya not built yet
}

// lost: the connection dropped and is not back after LOST_MS: the teacher does not hear him, the app is still trying,
// and the screen must say so (2026-11-10 12:41: «لحظة، أستأنف الجلسة…» for ten minutes)
export type SessionState = 'connecting' | 'listening' | 'reconnecting' | 'lost' | 'closed';
// sending: his voice is leaving the phone; stalled: it is queuing on a connection that has stopped carrying it;
// unheard: stretches go out and no word comes back (a mic too quiet for Google, 2026-11-03 05:07 and 07:29)
export type VoiceLink = 'quiet' | 'sending' | 'stalled' | 'unheard';

export interface ShownCard {
  title: string;
  text: string; // Warsh text
  id?: number; // the ayah's id (show_ayah): its translation opens from the card
}

/** A word of his line as the mushaf writes it: followed (matched) or not (a doubt: not heard, or not transcribed). */
export interface YouWord {
  t: string;
  ok: boolean;
  at?: number; // its place in the mushaf (ayah id × 1000 + printed word; 999: the ayah's number): a repeat rewrites it
  d?: [number, number][]; // heard in Hafs's form: the letters of t that differ, marked in place (user 2026-11-09)
}
// What the tracker makes of the stretch as it goes: every word followed; a word not followed (a doubt, not a verdict: the
// transcription errs too); nothing followed (talk); the «أعد» played on it.
export type Verdict = 'right' | 'doubt' | 'talk' | 'redo';

export interface SessionEvents {
  onState: (s: SessionState, detail?: string) => void;
  // live transcript of the current stretch; mushaf: its words as printed, when read right; words: the mushaf's words it
  // reached, each followed or not (the line is written from them, not from the transcript, while he recites)
  onYou: (text: string, done: boolean, mushaf?: string, words?: YouWord[]) => void;
  onVerdict?: (v: Verdict) => void;
  onTeacher: (text: string, mushaf?: string) => void; // what the teacher said (one turn); mushaf: as printed, when it is the mushaf's words
  onSpeaking: (on: boolean) => void;
  onLevel: (level: number) => void;
  onLink: (link: VoiceLink) => void;
  onHeard: () => void; // words came back from Google: the only proof that the audio arrived
  onPosition: (label: string) => void;
  onCard: (card: ShownCard) => void;
  onReciting: (where: { s: number; a: number }) => void;
  onPrayer: (on: boolean) => void;
  onMushafAudio: (label: string | null) => void; // the recorded mushaf is playing (a tap or «حسبك» stops it)
  onEvent: (what: string) => void; // kept with the saved session, to see later why a session stopped
  onNotice?: (text: string) => void; // a short line for the page's toast (HIDDEN_LOST_LINE)
  // The mushaf mode (deps.mode): the page is the screen.
  onWords?: (words: WordAt[], undo: boolean) => void; // recited right (a hidden page writes them); undo: a «أعد» fell on them
  onMiss?: (at: WordAt | null) => void; // where the «أعد» fell
  /** The word he is expected to read right next, after a «أعد»: the first word of the mushaf his stretch did not read
   *  right (the word to go back to). null: he has read it, read on past it, or opened another place. */
  onExpected?: (at: WordAt | null) => void;
  onPlace?: (at: WordAt) => void; // the next word to recite moved: the page follows
  onShow?: (ayahId: number, recording: boolean) => void; // turn to this ayah's page and show it (show_ayah, a recording)
  onPlayWord?: (at: WordAt | null) => void; // the word the recording is at
}

/** A generation of the model: the turn it answers (the count of activityEnd sent when it began), whether its
 *  generationComplete has come, whether it was cut short («interrupted»), and when its last message came. */
interface GenOf {
  turn: number;
  ended: boolean;
  cut?: boolean;
  at?: number;
}

/** A printed word of the mushaf: the ayah's id and the word (0-based, tokens with letters). */
export interface WordAt {
  id: number;
  k: number;
}

export interface SessionDeps {
  getToken: (resumeHandle: string | null, riwaya: RiwayaKey) => Promise<{ token: string; model: string }>;
  getListenToken: () => Promise<{ token: string; model: string }>; // stopword.ts
  mushaf: MushafData;
  switchRiwaya: (key: RiwayaKey) => Promise<MushafData>; // loads it and updates the screen
  fromHafs: (surah: number, ayah: number) => Promise<{ s: number; a: number } | null>; // Kufi number → this riwaya
  pastSessions: () => string;
  today?: () => string; // his earlier sessions today on this device, for session_review (utils/history.ts todayText)
  tafsir: (hafsId: number, book?: string) => Promise<Record<string, unknown>>;
  library: (book: string, query: string) => Promise<Record<string, unknown>>;
  nextExamQuestion: (opts: { surah?: number; juz?: number }) => Promise<{ n: number; title: string; cue: string; question: string; expected: string; ayat: { s: number; a: number }[] }>;
  resume?: Place & { ago: number }; // the last session stopped here a few minutes ago (ago: minutes)
  saved?: Place & { ago: number }; // where the last session stopped, however long ago (play_recitation last_read: unreadPlay)
  options?: Options; // the saved settings (set_option with save=true), applied at the start
  setOption?: (name: OptionName, value: string, save: boolean) => void; // the app's side of a setting (the screen, storage)
  record?: (stream: MediaStream) => () => void; // keeps the session's audio (recorder.ts, the owner only); returns its stop
  // 'mushaf': the page is on the screen and can be shown at any time: no fath of the app's own there (salat), only the
  // one he asks for («افتح», the recording, as on the conversation: owner 2026-12-07)
  mode?: 'mushaf';
  // the second ear (ear.ts): hears the audio a «أعِد» is about once more before it is played; none: every «أعِد» plays at once
  ear?: Ear;
}

/** Where the reciter is: the ayah, and how many of its words he has recited. */
export interface Place {
  riwaya: RiwayaKey;
  s: number;
  a: number;
  w: number;
  read?: { from: number; to: number }; // the ayat of his last run, for «شغّل ما قرأت» after a restart
}

const WS_BASE = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.';
const ARABIC = /[ء-ي]/;
const QUOTA = /quota|RESOURCE_EXHAUSTED|rate.?limit|exceeded/i;
const QUOTA_MSG = 'انتهت الحصة المجانية من Gemini لهذا اليوم. تتجدّد غداً إن شاء الله.';
const QUOTA_RETRY_MS = 10_000; // a reconnect's try refused for the quota: the next one after this (see reconnectLoop)
const IDLE_MS = 3 * 60 * 1000; // no recitation and no reply from the teacher for this long → end (saves the quota)
const PRAYER_IDLE_MS = 20 * 60 * 1000; // sujud, tashahhud and du'a are long silences
const LAPSE_MS = 3500; // in salat: silence inside an ayah this long → the fath (outside salat only when asked, user 2026-11-06)
// The salat lapse when his voice went on under the pause line (owner 12-16, review-1215 s-lapse lean 1: «verify before a
// salat fath, only when the stretch had voice»; X24b §3.1, P2 §2: b111 68.1 s and d32 23.4 s, the fath played words he had
// just said, his quiet stretch never cut so never written): the stretch since the last cut holds voice the transcript has
// not had (a frame over the line, or LAPSE_MURMUR_MS of murmur: over MURMUR_K × the noise floor and MURMUR_MIN, under the
// line) → cut first, and choose the fath once its words are back (LAPSE_SETTLE_MS after the first ones), at the held
// turn's end, or at LAPSE_VERIFY_MS with nothing back: then from the place as it was (no worse than before). A stretch
// already cut (the usual stop: written, then silence) gets its fath at once, as before.
const LAPSE_VERIFY_MS = 500;
const LAPSE_SETTLE_MS = 100;
const LAPSE_MURMUR_MS = 200;
const MURMUR_K = 3;
const MURMUR_MIN = 0.003;
// («ماذا بعد؟» too: 11-09 23:10, 135 s, the teacher said the words in its own voice; «فماذا بعد الحق» 10:32 has its «ف»)
const FATH_ASKED = /(^| )(ا?فتح|تفتح|ما بعدها|ما بعده|و?ماذا بعد(ها|ه)?)( |$)/; // «افتح» / «افتح عليّ» / «ما بعدها؟»
// A chunk that is the request alone: never his recitation, even where the mushaf's next word is «فَافْتَحْ» (11-22 23:10:
// after 26:115 his «افتح» was followed as 26:118's first word, 116–117 were passed over and the fath gave 118's rest)
const FATH_ONLY = /^(ا?فتح|تفتح|افتحي)( (ا?فتح|تفتح|افتحي|علي|عليا|الان|يا شيخ|من فضلك))*$/;
// His «أعد» alone: «play again what I just heard», the recording or the teacher's words (owner 2026-11-28: «repeat the
// recording I just listened or what you just said, depends»), never recitation and never a word for the teacher's «أعِد»
const REPEAT_ME = /^(اعد|اعيد|عاود|اعدها|اعده|عاودها|كرر|كررها)( (من فضلك|يا شيخ|لي|علي|عليا|مره اخري|مره ثانيه|تاني))*$/;
const REPEAT_WITHIN_MS = 60_000; // what he heard this long ago is no longer «what I just heard»
// «افتح المصحف», «أرني الصفحة»: the mushaf page on the screen (set_option screen), not a fath
const SCREEN_ASKED = /(^| )(المصحف|الصفحه|وضع المصحف|شاشه الكلام)( |$)/;
const IDLE_MSG = 'انتهت الجلسة تلقائياً بعد 3 دقائق دون تلاوة أو حوار، توفيراً للحصة.';
// Takbir starts the salat and taslim ends it: the reciter does not have to announce the prayer.
const TAKBIR = /الله ?اكبر/;
const TASLIM = /السلام عليكم/;
// He says he will pray (prayer_mode by the model is run on this or a takbir only): «سأصلي», «أريد أن أصلي», «وضع الصلاة»
const PRAYER_SAID = /الله ?اكبر|(^| )(سا?صلي|ساصلي|سنصلي|نصلي|اصلي|اريد ان اصلي|بغيت نصلي|غادي نصلي|وضع الصلاه|ابدا الصلاه|سادخل في الصلاه)( |$)/;
// (punctuation out: with the transcription's vocabulary «افتح» comes back as «افتح. افتح.», and every pattern below ends
// on a space or the end: the 11-10 replay of his 23:02 audio got no fath, and the teacher recited 26:48 in its own voice)
const plain = (t: string) =>
  t.replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, '').replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/[.،,؛;:!؟?«»"()…]+/g, ' ').replace(/ {2,}/g, ' ');
const STANDING = /كل مره|دائما|وهكذا/;
// Words of talk, not of the mushaf, in his stretch («هل أخطأت؟», «ماذا أعيد؟», «صحيح»: each got «أعد» on 2026-11-05/06).
// Only with a stretch that hardly reads at his place: «لا» and «أنا» are in the Quran too.
// («أتمم», «لا لا»: his words to the teacher after a «أعِد», 11-23 07:41 at 178-190 s, judged as recitation: J1's J14)
const TALK = /(^| )(هل|ماذا|لماذا|كيف|صحيح|طيب|يا شيخ|اعيد|الخطا|انا|قلت|نعم|اسف|عفوا|شكرا|اتمم|اكمل|كمل|لا لا)( |$)/;
// He asks for the next words, as the second ear wrote it when the first transcript garbled the request («مثلنا ماذا
// بعدها؟» written «مثلنا ما ذهبتا», 11-23 07:41 at 193 s: «أعِد» on it, J1's J15)
// A question about words he quotes («ما فصل الخطاب؟», «ما معنى…», «فسّر…»): answered even when the words are followed
// («أين فصل الخطاب؟», «وين…», «فين…», «كم…»: RV 12-15 #4)
const QUESTION_OF = /(^| )(ما|معني|معنا|تفسير|فسر|اشرح|يعني|اين|وين|فين|كم)( |$)/;
const ASKS_NEXT = /(^| )(ما بعدها|ماذا بعد(ها|ه)?)( |$)/;
// A surah's opening letters as a transcript writes them, joined or by their names (surahEnded)
const OPENING_SAID = /^(الم|المص|الر|المر|كهيعص|طه|طسم|طس|يس|حم|عسق|حمعسق|طا|طاء|ها|هاء|يا|ياء|حا|حاء|را|راء|سين|ميم|لام|الف|عين|صاد|قاف|نون|كاف)$/;
// A request to hear or learn a passage («اقرأ لي ثلاث آيات من سورة الشعراء»): its «آيات» and «من» are in the mushaf too,
// and were written on the screen as his recitation, half of it red (2026-11-08 23:04).
const REQUEST = /(^| )(اقرا|اتل|اتلو|شغل|شغلي|اسمعني|سمعني|قرا|قري|هات|حفظني|احفظني|لقني|عاود|زيد|اعطني|اريد|بغيت|حول|ارجع|اختبرني|راجع)( |$)/;
// ...and an announcement or a count (B's campaign: such a chunk moved the tracker to 26:3 and wrote its words on the page):
// with REQUEST, a chunk holding one of these and hardly followed is taken back from the tracker (handle()).
const ASKING = /(^| )(ساقرا|سنقرا|نقرا|اقرئني|سوره|مرات|التاليه|المواليه|فضلك)( |$)/;
const isTalk = (said: string) => TALK.test(said) || REQUEST.test(said) || ASKING.test(said);
// Every pair of words that stand side by side somewhere in the mushaf (one set per mushaf): what tells the wording of
// another place («فأنجيناه وأهله», «إني أنا النذير») from a word of talk or a transcription's own error.
// Built when the mushaf is given to a session (the constructor, a riwaya switch), never inside a «أعِد» decision: ~60 ms
// on a laptop, more on a phone (R3 §4).
const pairsOf = new WeakMap<Ayah[], Set<string>>();
/** The mushaf's word pairs are built (tests). */
export const pairsReady = (quran: Ayah[]) => pairsOf.has(quran);
// …and the pairs across an ayah end within a surah (the end word, the next ayah's first word), apart: only the talk check
// reads them (talkIn). 11-26 23:55, 70 s: «…إن كنتم مؤمنين وما أنا عليكم بحفيظ» (Hud 85-86) said for 29:37 was talk
// for its «أنا», «مومنين | وما» standing in no ayah (J3 M6).
const endPairsOf = new WeakMap<Ayah[], Set<string>>();
function mushafPairs(quran: Ayah[]): Set<string> {
  let set = pairsOf.get(quran);
  if (!set) {
    set = new Set();
    const ends = new Set<string>();
    let lastS = 0, lastW = '';
    for (const x of quran) {
      const ws = normalizeTranscript(x.c || x.t).split(' ').filter(Boolean);
      for (let i = 1; i < ws.length; i++) set.add(`${ws[i - 1]} ${ws[i]}`);
      if (lastS === x.s && lastW && ws.length) ends.add(`${lastW} ${ws[0]}`);
      [lastS, lastW] = [x.s, ws.at(-1) ?? ''];
    }
    pairsOf.set(quran, set);
    endPairsOf.set(quran, ends);
  }
  return set;
}
// A word of his, as the tracker counts them: two letters or more, and not the «يا» that the mushaf writes joined to the
// word it calls (the tracker follows «يا موسى» as one word: counted as two, a stretch of them read right was «in doubt»)
const isWord = (w: string) => w.length >= 2 && !/^[وف]?يا$/.test(w);
// A lesson (talqin in steps): the gap between two playbacks of «خمس مرات», and how long after his last words the next
// step may start (he may still be finishing the step; the teacher's «أعد» may still come).
const REPEAT_GAP_MS = 1500;
const CLIP_GAP_MS = 300; // between two clips of a playlist (an ayah's Arabic and its translation)
// The recorded mushaf's end: from this long before it a timer watches the element (timeupdate comes every 250 ms at
// most), and the gain goes down over the last 60 ms (playMushaf).
const MUSHAF_END_WATCH_MS = 600, MUSHAF_FADE_MS = 60;
const FATH_TAP_S = 8; // a recorded fath longer than this can be ended by a tap (playFath)
const LESSON_NEXT_MS = 1800; // a request that holds for the requests after it («…تضيف ثلاث آيات أخرى… وهكذا», 2026-11-03 16:04)
const LESSON_HOLDS = 3; // readings of a step held for words not followed, before it goes on anyway
const QUICK_TOOLS = new Set(['open_mushaf', 'show_ayah', 'set_riwaya', 'prayer_mode', 'play_recitation', 'set_option', 'play_reciter', 'session_review', 'play_translation']);
// Settings the reciter changes by voice (set_option): kept here for the session, by the app when saved.
export type OptionName = 'reciter' | 'text' | 'voice' | 'ayat_per_play' | 'screen' | PageOption;
/** The page's own settings (the settings sheet; mushaf/prefs.ts), by voice too (owner 12-07 00:40 12:27-12:50: «هذه
 *  الإعدادات ينبغي أن تكون كلها متاحة صوتيا لمن طلبها… لمن كان يقينا يطلبها… لا اشتباها مع التلاوة»): the page's tone,
 *  the larger page, how many times «استمع» repeats, the second ear. Kept on this phone, like the sheet's. */
export type PageOption = 'tone' | 'zoom' | 'repeat' | 'ear';
export const PAGE_OPTIONS: PageOption[] = ['tone', 'zoom', 'repeat', 'ear'];
// what his own words must name for each (not the model's reading of them): a set_option on one of these runs only when
// the stretch it answers names it and is talk, not recitation followed («الخيط الأسود» 2:187, «وربك فكبر» 74:3)
const OPTION_SAID: Record<PageOption, RegExp> = {
  tone: /(^| )(و|ف)?(لون|اللون|الوان|الالوان|ليلي|الليلي|ورقي|الورقي|ورقيه|ورقيا|اسود|الاسود|سوداء|ابيض|فاتح|داكن|مظلم|مظلمه|الخلفيه|خلفيه|الوضع الليلي|النهاري|نهاري)( |$)/,
  zoom: /(^| )(و|ف)?(كبر|كبري|كبرها|اكبر|تكبير|التكبير|صغر|صغرها|اصغر|تصغير|التصغير|كبير|صغير|حجم|الحجم|زووم|zoom)( |$)/,
  repeat: /(^| )(و|ف)?(استمع|مرات|مره|مرتين|تكرار|التكرار|كرر|يكرر|تكرر|تكررها|يعيد|تعيد)( |$)/,
  ear: /(^| )(و|ف)?(السمع الثاني|سمع ثاني|الاذن الثانيه|الاذن الاخري|اذن ثانيه|السمع الاخر|السمع|الاذن|التحقق)( |$)/,
};
export type Options = Partial<Record<OptionName, string>>;
const VOICE_SCALE: Record<string, number> = { low: 0.6, normal: 1, loud: 1.35 };
// The screen switched mid-session (setMode): what holds from now on, until the handover brings the mode's own prompt.
const NOTE_MUSHAF =
  '(ملاحظة آلية من التطبيق: انتقلت الشاشة إلى وضع المصحف: صفحة مصحف المدينة برواية ورش أمام القارئ، يقلّبها بإصبعه، ويُظهر كتابتها أو يخفيها بزرّ العين، فإذا أخفاها كتب التطبيق ما يقرؤه صواباً في موضعه. من الآن: لا تفتح عليه من تلقاء نفسك، لا بعد خطأ ولا عند سكوت ولا في الصلاة؛ وإذا قال «افتح» شغّله التطبيق من التسجيل وتصلك ملاحظة بذلك فاسكت. في الصلاة لا تقل غير «سبحان الله» على الخطأ. ولا رواية غير ورش. show_ayah تفتح صفحة الآية ظاهرة. وإذا طلب العودة إلى شاشة الكلام («ارجع إلى الكلام») فاستدعِ set_option بـ screen=talk. لا تقل شيئاً بسبب هذه الملاحظة.)';
const NOTE_TALK =
  '(ملاحظة آلية من التطبيق: عادت شاشة الكلام بدل صفحة المصحف: يُكتب عليها ما يقرأ وما تقول. من الآن قواعد المُسَمِّع: لا فتح من تلقاء نفسك خارج الصلاة، وإذا قال «افتح» شغّله التطبيق من التسجيل وتصلك ملاحظة بذلك فاسكت؛ وفي الصلاة «سبحان الله» على الخطأ، والفتح عند الاستطعام يشغّله التطبيق. والروايات الأخرى تعود بعد لحظة. وإذا طلب المصحف («افتح المصحف») فاستدعِ set_option بـ screen=mushaf. لا تقل شيئاً بسبب هذه الملاحظة.)';
// Reconnecting: nothing may hang the session or loop for ever.
const CONNECT_MS = 15000; // one attempt (token, socket, setup) gets this long
const START_TRIES = 3; // the first connection, when the network fails it before Google has answered
const NO_NETWORK = 'تعذّر الاتصال: الشبكة لا تستجيب. تحقّق من الإنترنت ثم اضغط الدائرة.';
const RECONNECT_MS = 60000; // after a drop, keep trying this long (a phone switching networks)
const DROPS_WINDOW_MS = 2 * 60 * 1000;
const MAX_DROPS = 4; // more drops than this within the window: the service is failing, end instead of looping
// A hidden page is two things. A phone's has no network and is frozen within a minute (11-03 16:10, 11-05 01:45: every
// try «Failed to fetch», the budget spent before he came back). A desktop tab in the background runs: mic, timers and
// network (11-10 12:41: he recited on for ten minutes while the loop waited for the page to be shown, then it ended the
// session). So a hidden page gets the same quick tries; when they are spent it is not ended but tried again every
// HIDDEN_RETRY_MS, and at once when it is shown, until HIDDEN_MAX_MS.
const HIDDEN_MAX_MS = 10 * 60 * 1000; // a page hidden this long while reconnecting ends the session
// Speech while the app is hidden is lost with no notice (12-15 21:24 s1 13.9–16.9 s, 21:25 s4 47.9–55.9 s: ~4.9 s after
// «hidden» the recorder gets pure zeros, the platform muting the mic; s4's «بسم» was cut short by it. T1-sessions-1215
// FAULTS #9). Back on the page after the mic was muted (HIDDEN_LOST_MS of pure-zero frames) or gave no frames for
// HIDDEN_GAP_MS of the time away (the page frozen) while hidden, the page says so once (onNotice). Only the notice: the
// session is not paused while hidden (e-hidden waits on the owner).
const HIDDEN_LOST_MS = 1000;
const HIDDEN_GAP_MS = 5000;
const HIDDEN_VOICE_MS = 30_000; // (RV17 F4) the zeros are a muted mic only with a voiced frame this soon before he left, or since
export const HIDDEN_LOST_LINE = 'لم يصلني صوتك وأنت خارج التطبيق';
const HIDDEN_RETRY_MS = 30_000;
// Reconnecting this long with no connection yet: the state is `lost`. Not at the first failed try: after a close the
// first one is often refused («already connected», the old connection not yet released), and a reconnect of three
// seconds flashed the alarm for one (live, 11-10).
const LOST_MS = 4000;
// No mic frame for this long (they come every 100 ms): the page slept — a phone's frozen page, a suspended laptop. Its
// socket is then taken as dead: on the phone the close event came 0–8 s after the page was shown (11-03 07:39, 11-06
// 09:38, 11-07 15:52), and what is sent into a dead socket meanwhile is lost, while a reconnect holds it and sends it.
const SLEPT_MS = 15_000;
const ORPHAN_MS = 5000; // not connected, and neither a reconnect nor a handover under way, this long: reconnect
const minutesAr = (ms: number) => {
  const n = Math.max(1, Math.round(ms / 60000));
  const h = Math.round(n / 60); // (a phone that slept on a lost connection: hours)
  if (n >= 90) return h === 2 ? 'ساعتين' : h <= 10 ? `${h} ساعات` : `${h} ساعة`;
  return n === 1 ? 'دقيقة' : n === 2 ? 'دقيقتين' : n <= 10 ? `${n} دقائق` : `${n} دقيقة`;
};
// A session that cannot recover says so and lets the mic go: since when the teacher has not heard him, and what to do.
// «وما قرأتَه بعده لم يُسمع» only when he did read after the loss: a page put away and reopened hours later was told so
// though nothing was said (S3 point 13: 12-13 10:42, hidden at 16 s, «انقطع الاتصال منذ 3 ساعات ولم يعد، وما قرأتَه بعده
// لم يُسمع»)
const LOST_MSG = (ms: number, read = true) => `انقطع الاتصال منذ ${minutesAr(ms)} ولم يعد${read ? '، وما قرأتَه بعده لم يُسمع' : ''}. اضغط الدائرة لتبدأ من جديد.`;
const DROPS_MSG = 'الاتصال ينقطع مرة بعد مرة، فانتهت الجلسة. اضغط الدائرة لتبدأ من جديد.';
const AWAY_END_MS = 5000; // a session that ends this soon after the page is shown again ended while away (endedAway)
const pageHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
// Handover before Google's ~600 s cut. localStorage hifz_handover_s shortens it for tests.
const HANDOVER_MS = (() => {
  try {
    const s = Number(globalThis.localStorage?.getItem('hifz_handover_s'));
    if (s > 0) return s * 1000;
  } catch {}
  return 450 * 1000;
})();
// Quiet = the model finished a generation since the last cut. Closing the connection 1.5 s after a cut with no
// answer yet loses the judgment of that stretch (live 2026-10-29: a skipped passage got no «أعد»). Many stretches
// end with no generation at all, so later any reopen will do, and later still a handover mid-turn.
const HANDOVER_ANY_MS = HANDOVER_MS + 60000;
const HANDOVER_FORCE_MS = HANDOVER_MS + 90000;
const HANDOVER_TRY_MS = 5000; // one handover attempt (the mic is held meanwhile; it usually takes ~1 s)
const HANDOVER_BUDGET_MS = 8000; // then the ordinary reconnect takes over
const STILL_CONNECTED = /already connected/i; // the old connection is not yet released on Google's side
// «already connected»: Google still holds the handle's session for the old socket. In 9 sessions of 12-06 → 12-14 it was
// held from 5 s to over a minute (24 refused tries; 2 of 9 outages recovered). A try without the handle was never refused
// so (sessions since 10-30: of 9 new-context tries after such refusals 7 connected at once, 2 found no network; and on
// 12-10 a new session connected 10 s after the 01:52 one's third refusal). So the handle is dropped at the first refusal
// after a drop of the network (1006, a stall, a slept page: no handle came back after one, 0 of 17 outages), at the
// second after a socket the app closed itself on a live network (the deaf check, a failed handover: 3 of 7 came back,
// at the 2nd or 3rd try), and the new context is tried at once and told his place and text (contextNote). It was kept for
// five tries (11-28, from a fake socket only), and the outage ran out on it.
const STILL_TRIES_CLEAN = 2;
const CLOSED_HERE = /^no reply in|^handover failed/; // the app closed the old socket itself, the network up
const RESUME_GONE = /handle|resum|expired|not.?found|invalid/i; // a setup refused for its resumption handle
// Mic frames (100 ms) held while the turn is closed: the whole reconnect (budget + one attempt), so that no
// recitation is lost — a gap would look like skipped ayat to the tracker (a false «أعد»).
const HELD_FRAMES = (RECONNECT_MS + CONNECT_MS) / 100;
const LINK_HOLD_MS = 1200; // «sending» outlasts a breath, so the status does not flicker with every one
const STALLED_BYTES = 90_000; // ~2 s of audio in the socket's queue...
const STALLED_MS = 1000; // ...for this long (a burst of held audio passes through the queue in a moment)
// A socket that stays stalled is dead: 2026-11-02 20:11 one sat 150 s (every cut on the hard timer, no word back) until
// Google's 1006, and the handle was refused by then. The audio queued on it is lost either way.
const STALL_RECONNECT_MS = 15000;
// see the unheard cuts: a dead connection is reconnected. Alive = a transcript or a generation, not any message: the
// 11-09 campaign had a session acknowledge every turn (voiceActivity) and send nothing else for 37 s of recitation.
// The stretches counted are those cut since it last answered: on 11-10 12:41 it was called deaf 16 s after a tool call
// and two generation ends, on the first stretch cut since (two unwritten ones before them were still counted, and a
// recording had played in between with the mic kept from it). It is the one time the check fired in a saved session.
// And twice at most since it last answered, the second time in a new context: if that one is silent too it is not
// the connection. A voice Google writes nothing of, with a teacher that has nothing to say, looks the same (runs of
// stretches with no generation end are common in the saved sessions: 39 of over a minute), and a reconnect every
// 15 s would end the session at the fifth as «dropping again and again». The «unheard» ring is what tells him then.
const DEAD_MIC = 0.05, DEAD_MS = 15_000, DEAD_CUTS = 3, DEAD_TRIES = 2;
// The stretches counted are those that held his voice: this much of it at DEAD_MIC or over (12-08 12:19, I1 #26: after
// 80 s of room noise at 0.02-0.04, four stretches no word could come back from, the cut that ended them called the
// connection deaf as he began 39:21, and it went to a resumed connection that was). A connection is deaf to a voice it
// was sent, not to a quiet one.
const DEAD_HELD_MS = 300;
// …and a connection resumed after one is on trial (12-08 12:19, 432 → 464 s): it wrote «به زرعا» of 30 s of loud
// recitation, and those two words, with two generation ends on nothing, counted as answers: the next deaf check came 17
// s later and resumed the same deaf context again. So: once the turns cut after PROBE_VOICE_MS of his voice have ended
// (their words are in) with fewer than PROBE_WORDS words written on it, it is still deaf, and the next cut goes to a new
// context (the second of DEAD_TRIES, as the deaf check's own second try). He recites ~2 words a second of voice; a scrap
// is not hearing. Words reaching PROBE_WORDS end the trial: it hears.
const PROBE_VOICE_MS = 10_000, PROBE_WORDS = 4;
// A teacher that hears him and never answers (12-08 10:23, S2 bug B): for 31 minutes (1685 → 3553 s) his words were
// written and followed, 445 stretches were cut, and no generation ended at all, through three handovers and a reconnect
// that resumed the same context; every slip went without «أعِد». The deaf check above cannot see it: words come back.
// Before it the answers had crept from ~1 s to ~2 s after the cut, where the 1.5 s wait after Google's ACTIVITY_END
// reopens the turn (an answer not begun by then is dropped without a word: no «interrupted», no turn end). A new context
// had brought them back to ~1 s at 621 s of the same session. So: MUTE_CUTS stretches with his words written and no
// generation ended, over MUTE_MS at the least → the next quiet moment hands over into a new context, told the place
// and its text (contextNote), as a mode switch does; MUTE_TRIES of them at most while nothing answers. Nothing changes
// while answers come. The model leaves many turns with no answer at all on right recitation (60 % in a live probe of
// that session's audio, FI 12-15), so runs of 12-14 stretches over 60-80 s with no generation are common in the 260
// logged live runs; two minutes and 20 stretches is past all of them but two (29 stretches in 158 s, and 44 in 182 s
// of Shu'ba read to the Warsh teacher, which never said «أعِد»: mute too).
const MUTE_CUTS = 20, MUTE_MS = 120_000, MUTE_TRIES = 2;
const FIRST_TALK_MS = 6000;
// Speed knobs (P4 «For the lead», 12-17). earlyCut: until a word of his has been followed in the mushaf (he is not placed
// yet), a stretch that holds FIRST_VOICE_MS of his voice is cut at its first breath of a recitation pause (300 ms), also
// after the model's first answer. 12-07 00:34 («انتظار طويل»): his greeting answered, then 80:1-7 recited for 14 s with
// two 400 ms breaths and no quiet of 500 ms, so nothing was cut, written or judged until 24-26 s (FIRST_TALK_MS's 500 ms
// dip, which held only until the first server message, would not have cut it either). With it, the cut falls at his
// breath at ~18 s. Its voice is counted, not the stretch's time: a request said after a silence is not cut for it. Off:
// as before. A spoken request with more than 6 s of voice may be cut at a breath.
const FIRST_VOICE_MS = 6000;
// earlyReopen: Google has acknowledged the cut (ACTIVITY_END) and the stretch was followed word for word, so that every
// guard would mute a «أعِد» on it («breath», «followed»): the turn reopens at once instead of waiting up to 1.5 s for an
// answer that would be muted or none at all (P4: 40 % of cuts reopen on that timer, mic held ~1.7 s). The answer not
// begun is dropped by the activityStart; nothing the app would play is lost. Off: the 1.5 s timer or the answer's end.
// OFF by default (W-SPEED17, 12-17 live pairs): holds fell as planned and no «أعِد» was lost, but his «افتح» said in a
// stretch begun by an early reopen went unwritten in 8 of 10 runs (p19 5 of 5, p20 3 of 5) against 4 of 10 with the
// deployed timing (p19 1 of 5, p20 3 of 5), so the recorded fath did not play; and the model spoke more over him
// («أحسنت» on r49 in 2 of 2 runs, an invitation, its English plan, twice the ayah he had just read). Turn it on only
// after those are understood.
export const SPEED = { earlyCut: true, earlyReopen: false };
const UNHEARD_CUTS = 4; // stretches cut and sent with no word back since: the mic is not reaching Google
// …stretches that held his voice: UNHEARD_HIS_MS of it at UNHEARD_HIS of his own level or over (any voice while that is
// not known). Four cuts of near silence (12-15 21:25, 57-68 s, lvl ≤ 0.005, mic max 0.034, his level 0.050) put
// «قرّب الهاتف أو ارفع صوتك» on the screen while he said nothing (T1 12-15 fault 7).
const UNHEARD_HIS = 0.5, UNHEARD_HIS_MS = 300;
// His speech that Google wrote nothing of (a question, 2026-11-03 «لماذا أعيد؟», «هل من خطأ؟»): this much voice since
// the last generation means the reply answers him, not nothing. A breath or the echo of «أعد» stays well under it.
const UNHEARD_VOICE_MS = 2000;
const FATH_VOICE_MS = 400; // «افتح» is half a second of voice; a breath is under this
// «افتح» written from a stretch too thin to hold it is asked of the second ear before the fath plays (thinFath). Live,
// 12-05 (W2, his 02:42 clip with the level line on, 2 of 12 runs): a very quiet «جاءهم نصرنا» cut as a stretch of its own
// came back as «افتح سورة» and the recording played over the rest of his recitation; the second ear had no word for it.
// That stretch: voice at 0.53 of his own level, begun 300 ms after the words before it. The nine «افتح» of his recorded
// sessions that Whisper hears too (11-26 → 11-27) hold 300 ms of voice or more at 0.74 to 1.84 of his level
// (archive/campaign-2026-12-05/W2/fath_req.py); the one of 11-10 12:41 (198 s, after a «أعِد») is at 0.62-0.70 of it but
// comes after 4.7 s of silence: a request is said after he stops, so a quiet one after a pause is not doubted (in one
// logged run that silence fell inside the stretch, after a played «أعِد»: the measure is of the stretch's last sound).
const FATH_THIN_MS = 300; // under three frames of voice
const FATH_QUIET = 0.65; // or its voice under this share of his own level (pauses.ts ownLevel)…
const FATH_PAUSE_MS = 700; // …with less than this of quiet between his words before it and its first sound
const FATH_STRETCH_MS = 3000; // the cut that closed that stretch is this recent (else its measure is not this request's)
// …unless the request's own stretch is not cut yet: Google wrote «افتح» while it was still being said (the turn reopened
// after the last cut and the mic has had voice since). That stretch is judged instead, as it stands: not thin, the fath
// at once; thin, it waits this long at most for its cut, then for the second ear's words of it (EAR_WAIT_MS). P7,
// 2026-12-15: replay r2-b3/s1241 on int-1215, «افتح» written at 34.55 s, its cut at 34.8 s: the stretch cut 1.45 s
// before (his words) was measured in its place, and the second ear's words of that one would have been asked.
const FATH_CUT_WAIT_MS = 300;
const STALE_END = 'turn end of the answer before this cut: the turn stays closed'; // (staleTurnEnd; kept with the session)
// A message of the model or a mic frame whose handling took this long on his device: kept with the session (`slow step`),
// at most SLOW_STEPS times. P4 (2026-12-15): a «أعِد» was decided in 0.4-1 s of a VM core's time before it played (the
// second ear's reading placed in the range); this tells what his phone spends. Date.now(): the replays' virtual clock
// does not move inside a step, so they never log one.
const SLOW_STEP_MS = 150;
const SLOW_STEPS = 30;
// No answer begins this soon after a cut: in 4,249 answers of the logged live runs the first message of one came
// 0.42 s after the activityEnd at the least; the four that came sooner (0.02-0.20 s) were the answer to the turn before.
// (As the client sees it, so the link's round trip is in it: 20 ms where that was measured. On a slower link an old
// message is that much later, and so is a new answer: the window grows by the round trip, measured from each
// activityStart to the «interrupted» it brings; the smallest of the last four, so that a stall of the page, which
// makes one look long, cannot widen it.)
const MIN_ANSWER_MS = 300;
const LINK_MAX_MS = 700;
// The longest silence inside one generation, before its end, was 1.55 s in 25,345 (none over 2 s): output after more
// than this, the generation before never ended (no generationComplete, no turnComplete), is a new generation's.
const GEN_GAP_MS = 3000;
const UNFOLLOWED = '(تلاوة لم أتابعها)'; // recitation followed nowhere in the mushaf: never Google's letters
const UNWRITTEN = '(كلامٌ لم يُكتب)'; // his line on the screen when he spoke and Google wrote nothing
const BACK_AYAT = 5; // ayat kept behind his place when a range is opened where he goes on from
const TURN_HOLD_MS = 10000; // a page turned this soon after words followed off the page shown: his place stays (openAt)
const SLIP_REFUSED_MS = 60000; // a place refused as his slip stays refused this long, unless his own words ask for it
// Back in the surah he left mid-ayah for another surah's ayah (opened on his words), this soon after: read past the rest
// of the ayah he left, it is a skip, «أعِد» (I1 #23, 12-07 01:08:45; RETURN17). Later, it is a new start.
const RETURN_MS = 60_000;
// His words name a place or ask for a move (what backs the model's `announced`: announceBacked)
const PLACE_ASKED = /(^| )(سوره|السوره|ايه|الايه|صفحه|الصفحه|جزء|الجزء|حزب|الحزب|انتقل|ننتقل|انتقال|اذهب|افتح|نرجع|رقم)( |$)/;
const REDO_HOLD_MS = 20000; // after «أعد» he repeats from his place: an unannounced open_mushaf elsewhere is the slip itself
// His place holds against a place found elsewhere that reads like it (twinSlip) once this many of his words were
// followed there (a lesson's step sets 6); and he has read on at that other place, so that it is a move after all, when
// a later stretch brought this many more words with none followed at his place.
const HELD_WORDS = 3;
const READ_ON_WORDS = 4;
const MOVE_PAUSE_MS = 3000; // a stretch after this much silence is a fresh start: at an ayah's head elsewhere, a move (freshMove)
const TURNED_MS = 120_000; // a page he turned to this long ago at most, with his place kept: reading on from it is a move
// In salat the voice is low. A gain stage for it (SALAT_GAIN in quiet.ts) is off since N5's live re-check (11-10):
// Gemini heard his quiet prayer better as recorded than raised.
// His own voice, played back when he disputes a correction: the last two minutes of what the teacher hears stay on the
// phone (never sent anywhere; the R2 recording is the owner's separate path), and the audio the last reply was about is
// played through the speaker with the mic kept from Gemini meanwhile (user 2026-11-06).
const TAPE_S = 120;
const TAPE_BEFORE = 1600 * 3; // 300 ms before the first voiced frame of a stretch
const JUDGED_MAX_S = 30;
const GAP_SHOWN = 4; // words left out at a stretch's start, after the last one followed, still written (in doubt)
// «شغّل ما قلت» / «أسمعني ما قلت» / «ماذا سمعت؟» — not «ماذا قلت» (also «what did you say») nor «أسمعني» alone (a playback request)
// «شغّل تلاوتي / صوتي / قراءتي» too: 15:52 333 s got play_recitation (the recorded reciter) instead of his voice
// Any wording of it (owner 12-07 01:08 08:24: «شغل ما قلت… أسمعني تلاوتي أو أي شيء من هذا القبيل، يعني ينبغي أن يفهمه،
// وليس كود هكذا»): «شغّل لي ما قلته», «شغّل الذي قرأته», «سمّعني اللي قريت», «أسمعني كلامي», «شنو سمعت مني؟». Not «اقرأ /
// اتلُ / هات / قرا ما قرأت» (the recorded reciter's ayat he read: play_recitation last_read), nor a verb alone.
const PLAY_ME_VERB = '(?:و|ف)?(?:شغل|شغلي|شغليه|شغلها|اسمعني|سمعني|اسمعيني|سمعيني|اعد|عاود|عاودلي|عيد)(?: (?:لي|ليا|علي|عليا))?';
const PLAY_ME_SAID = '(?:قلت|قلته|قلتها|قلتو|قرات|قراته|قراتها|قريت|قريته|قريتها|تلوت|تلوته|تلوتها|تليت|تليته|نطقت|نطقته|سمعته مني|سمعت مني)';
const PLAY_ME = new RegExp(`(^| )(${PLAY_ME_VERB} (?:ما|الذي|اللي|لي|داك لي|هداك لي|ذلك الذي|هذا الذي) ${PLAY_ME_SAID}|${PLAY_ME_VERB} (?:تلاوتي|صوتي|قراءتي|قراتي|قرايتي|كلامي|تسجيلي|تسجيل صوتي|تسجيل تلاوتي|التسجيل ديالي|قرايتي ديالي)|(?:ماذا|ما الذي|ما|اش|شنو|اشنو) سمعت(?: مني)?|اسمعني صوتي)( |$)`);
// «لماذا قلت أعد؟» / «ما الخطأ؟» / «أين الخطأ؟»: the model gets the facts of the last «أعد», not its memory (it invented
// «تجاوزت مما خلقنا» on 2026-11-06 22:30 and a repeated phrase on 11-03)
const WHY_REDO = /(^| )((لماذا|ليش|علاش|لم|لمذا) ?(قلت |قلتي )?(اعد|اعيد|عيد)|(ما|ماذا|ما هو|ما الذي|اش|شنو|اين|وين|فين) ?(هو )?(الخطا|خطئي|خطاي|الغلط|غلطي)|(ما|ماذا|ما الذي|اش|شنو) (قرات|قراته|قلت|قلته) (خطا|غلط|غالط|غلطا)|(اين|وين|فين|في ماذا|فيما|فاش) (اخطات|غلطت)|هل (اخطات|غلطت|من خطا)|ما(ذا)? اعيد|لم اخطئ|ما اخطات|لم اخطا)( |$)/;
// ...and a bare why right after a «أعد»: the transcription loses or mangles the word itself («لماذا قلت», «لماذا قلت آت؟»:
// 11-09 22:52 and its 11-10 replay; the answers were «تكررت منك بعض الآيات…», «تركت جزءاً من الآية», both invented), and
// «ماذا قرأت؟» asked next was answered with the ayat read so far
const WHY_BARE = /^(لا )*((و)?(لماذا|ليش|علاش|لمذا|لاش)( (قلت|قلتي|قلتها|قلت لي))?( [ء-ي]+)?|(ماذا|ما الذي|اش|شنو) (قرات|قراته|قلت|قلته)( انا)?)$/;
const WHY_AFTER_MS = 45_000;
const REDO_ECHO_MS = 6000; // his «أعد» this soon after the app's: its echo (redoEcho)
// ...but not a why about the fath («لماذا فتحت؟»: 12-07 16:59 at 199 s, Google's writing of his «ما فتحت» = «you did not give
// me the fath», sent as a why-«أعِد» note; S1 #9)
const WHY_FATH = /^(لا )*(و)?(لماذا|ليش|علاش|لمذا|لاش) (فتحت|فتحتي|فتحتها|فتح|تفتح|ما فتحت)$/;
// a reply that names what he said and the mushaf's word («لقد قلتَ «…»، والصواب هو: «…»», «قلت … بينما المصحف …», «الصواب: …»)
const CORRECTS = /(^| )(قلت|قرات|نطقت)( .*)? (والصواب|الصواب|والصحيح|الصحيح|بينما|والمصحف|وفي المصحف|بدل|بدلا من)( |$)|^(الصواب|والصواب|الصحيح|والصحيح) (هو |هي )?/;
const CORRECTS_HEAD = /^(لقد |قد )?(قلت|قرات|نطقت)( |$)|^(و)?(الصواب|الصحيح)( |$)/;
// A skip the tracker reports is trusted only when he could not have read what was left out: a stretch the transcription
// garbled looks like a skip (2026-11-05 17:51: 25:18 read whole, written as «تحتهم واباؤهم», then four «أعد» for a
// skipped ayah that was not skipped). Time enough for the words, or heard words that matched nothing, make it a doubt.
// The time he could have spent on the words left out is what the chunk's own words do not explain: the gap since the
// last followed chunk holds the stretch that brought the jump (11-09 campaign: al-Kouchi skipping 36:5 got «skip doubted:
// 4.9 s» — the 4.9 s were 36:6's own four words, and no «أعد» came). With the mic's frames, his VOICE is counted instead
// of the clock (a silence explains nothing): the voice of stretches that matched nothing, and what the jump's own stretch
// held beyond its words. Per word: his own pace in this session when known.
const SKIP_UNMATCHED = 3;
const PACE_S = 0.8; // seconds per word, pauses included, before his own is known (murattal 0.9–2, ḥadr ~0.6)
const VOICED_PACE_S = 0.6; // voiced seconds per word, likewise
// A first place is not taken from words his voice had no time for (tooFast; fault 1 of his 12-15 21:25 session: sixteen
// words of 6:20 written for the 4.0 s in which he said six of 4:165, 4.0 words a second). His own pace, words written
// over the time of his voice at its level, in the 260 replayed runs of his sessions and the reciters' corpus (W-PLACE16):
// median 1.3 words a second, see FAST_PACE's margin there.
const FAST_PACE = 3.5; // words a second
const FAST_WORDS = 8; // fewer words than this are not measured (a short stretch's seconds are too few to divide by)
const SKIP_SHARE = 0.6; // the unexplained time must hold this share of the words left out at his pace
// A connection lost (deaf, dropped) shortly before: what he recited into it may never come back as words, so a jump
// over it is doubted (11-09 campaign: al-Rahman, 23 s deaf then a reconnect; 55:4 «left out» → a false «أعد»).
const LOSS_DOUBT_MS = 45_000;
const OPENING = /^(?:(?:اعوذ بالله(?: السميع العليم)? من الشيطان الرجيم|بسم الله الرحمن الرحيم)(?: |$))+/;
const ISTIADHA = 'أعوذ بالله من الشيطان الرجيم';
// the prayer's words said aloud between the ayat: takbir, tasmi' and tahmid (salatWords)
const SALAT_WORDS = /^(?:(?:الله ?اكبر|سمع الله(?: لمن حمده)?|ربنا و?لك الحمد)(?: |$))+$/;
// the same in Latin letters, by their consonant skeletons («Bismillahirrahmanirrahim»)
const LATIN_OPENINGS = ['بسم الله الرحمن الرحيم', 'اعوذ بالله من الشيطان الرجيم', 'اعوذ بالله من الشيطان الرجيم بسم الله الرحمن الرحيم'].map((text) => ({
  text,
  sk: text.split(' ').map((w) => skeletonAr(w)).join('').replace(/(.)\1+/g, '$1'),
}));
// An invitation to start («تفضل، أنا معك»، «بسم الله، أسمعك»، «خذ وقتك») is said once: 2026-11-06 23:38 «سورة الغاشية»
// got three in 12 s, 22:30 four greetings on nothing. Judged on the reply's first words, like every mute.
const INVITE_WORDS = new Set(['بسم', 'باسم', 'الله', 'الرحمن', 'الرحيم', 'تفضل', 'تفضلي', 'انا', 'معك', 'اسمعك', 'اسمع', 'خذ', 'وقتك', 'ابدا', 'بالراحه', 'هيا', 'يلا', 'متى', 'شئت', 'في', 'انتظارك', 'لك']);
const INVITE_MS = 60000;
// His isti'adha or basmala alone is no question: the teacher says nothing and listens (owner, recording 12-07 00:20:
// «تقول له أعوذ بالله… يقول لك هو أعوذ بالله… بدل أن يستمع. تقول له بسم الله الرحمن الرحيم يقول لك بسم الله، ابدأ»).
// Sessions 12-06 23:11 (the isti'adha echoed; «بسم الله الرحمن الرحيم، تفضل، أنا معك.»), 11-29 18:19, 11-26 23:30.
const OPENING_HEARD = new Set(['اعوذ', 'بالله', 'من', 'الشيطان', 'الرجيم', 'السميع', 'العليم', 'بسم', 'باسم', 'الله', 'الرحمن', 'الرحيم']);
const OPENING_REPLY = new Set([...INVITE_WORDS, ...OPENING_HEARD, 'ابدا', 'ابدء', 'اسمعك', 'استمع', 'اليك', 'تفضل']);
// a welcome («أهلاً بك. أنا هنا في مجلسنا…») is said once a session: 12-07 00:20 said it twice, the second to his «أهلاً بك»
const WELCOME = /^(اهلا|مرحبا|حياك|حياكم)( |$)/;
const GREET_HEARD = new Set(['اهلا', 'بك', 'وسهلا', 'مرحبا', 'السلام', 'سلام', 'عليكم', 'ورحمه', 'الله', 'وبركاته', 'تعالي', 'شيخنا', 'شيخ', 'يا', 'صباح', 'مساء', 'الخير', 'النور']);
// His words said before their place was open (the talk screen, no last place: open_mushaf comes after his first stretch):
// a stretch closed with nothing followed takes its words on the screen when its place is opened this soon after
const FIRST_WORDS_MS = 20000;
// What he says before reciting that is no ayah's: the greeting («السلام عليكم ورحمة الله تعالى وبركاته», whole or cut
// short; «سلام عليكم» alone is the mushaf's, 6:54, 13:24…) and the isti'adha (the mushaf's own is «فاستعذ بالله…», 16:98;
// «أعوذ بالله أن أكون…» is 2:67). Taken out of the words kept to find his place, however the transcript was cut into
// chunks; one still being said, at the end of the words, is left until it is whole or other words follow it.
// Session 2026-12-05 15:56 (his words: «it still removes my first phrase and don't count it»): greeting, isti'adha,
// «يا أيها الذين آمنوا أطيعوا الله ورسوله»; the greeting's five words stood before the phrase, so it read at no single
// place (readsAtOne asks for all the words but one) and, when the teacher opened 8:20, not there either.
const FORMULAS: { words: string[]; skip: Set<string>; min: number; whole: number }[] = [
  { words: ['السلام', 'عليكم', 'ورحمه', 'الله', 'وبركاته'], skip: new Set(['تعالي']), min: 2, whole: 5 },
  { words: ['سلام', 'عليكم', 'ورحمه', 'الله', 'وبركاته'], skip: new Set(['تعالي']), min: 4, whole: 5 },
  { words: ['اعوذ', 'بالله', 'من', 'الشيطان', 'الرجيم'], skip: new Set(['السميع', 'العليم']), min: 4, whole: 5 },
];
function notAyahWords(ws: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < ws.length; ) {
    let end = -1;
    for (const f of FORMULAS) {
      if (ws[i] !== f.words[0]) continue;
      let j = i + 1, k = 1, last = j;
      while (j < ws.length && k < f.words.length) {
        if (ws[j] === f.words[k]) [k, last] = [k + 1, j + 1];
        else if (!f.skip.has(ws[j])) break;
        j++;
      }
      // (cut short at the very end of the words, a «تعالى» after it or not: he may still be saying it)
      if (k >= f.whole || (k >= f.min && j < ws.length)) end = Math.max(end, last);
    }
    if (end > 0) i = end;
    else out.push(ws[i++]);
  }
  return out;
}
// Words said before an ayah's own that are never his slip at its head (wrongHead): the basmala, «قال تعالى» and the like,
// the formulas' words (a piece of one the transcript wrote apart)
const NOT_SLIP = new Set(['بسم', 'باسم', 'الله', 'الرحمن', 'الرحيم', 'قال', 'وقال', 'قوله', 'يقول', 'تعالي', 'عز', 'وجل', 'سبحانه', 'صدق', 'العظيم', 'امين', 'اعوذ', 'بالله', 'الشيطان', 'الرجيم', 'السميع', 'العليم', 'السلام', 'سلام', 'عليكم', 'ورحمه', 'وبركاته',
  // (…a greeting, and the place named: «صباح الخير», «الآية», «سورة»; X28: each was held as a slip before a first word cut off)
  'صباح', 'مساء', 'الخير', 'النور', 'مرحبا', 'اهلا', 'وسهلا', 'الايه', 'ايه', 'الايات', 'ايات', 'سوره', 'الجزء', 'الحزب', 'الربع', 'الثمن']);
// …nor a word of a surah's name («يوسف» said before he begins inside 12:110: Codex #1 on X28)
const surahNameWords = new WeakMap<object, Set<string>>();
// …and what the teacher is told of it, with the text (its «أعِد» on what it heard, not on the app's word)
const slipNote = (x: { said: string; due: string; a: number }) =>
  `بدأ الآية ${x.a} بـ«${x.said}» حيث أولها «${x.due}»: إن سمعتَه قالها فهو خطأ، فقل «أعِد» وحدها؛ وإن لم تسمعه فاسكت.`;
// Words written while an answer plays are his interruption only if the mic held this many frames at a voice's level
// since the answer began: else they were said before it and written late (the held frames go out at the reopen)
const SPOKE_OVER_LEVEL = 0.012, SPOKE_OVER_FRAMES = 3;
// «وعليكم السلام…»: the answer to a greeting, and the greeting it answers as the transcript writes it
const GREETS_BACK = /^و?عليكم السلام/;
const GREETED = /سلام (و?رحمه الله )?علي/;
// the teacher's own small words (an invitation, a greeting) come back through the mic as his, up to this long after
// they were played (the held frames are sent at the next reopen, and their words come back at the cut after it)
const SMALL_ECHO_MS = 8000;
const VOICE_GAIN = 0.8;
const SOFT_GAIN = 0.45; // «أعِد»، «أحسنت»: a quiet word over the recitation
const WORD_GAIN = 0.6; // the recorded correction word (client/public/voice/)
const REPEAT_MS = 30000; // the same remark again within this, with nothing new heard: not played (user 2026-11-06)
// A «أعد» the guards took back (the stretch read right), said again a moment later on a word or two more: the same
// «أعد», not a new one. Only a played one counted for the repeat guard, so taking the first back let the second
// through (the 11-21 live run of his 11-19 21:47 audio: «أعد» at 61.1 s on «…فما آتاني» read right, again at 62.5,
// 66.4 and 67.6 s on «الله خير», «ما», «بلال»).
const VOUCHED_MS = 8000;
const VOUCHED = /^(breath|followed|short|corrected|same breath|repeat|second ear)/;
// A stretch's last word that is only the head of the mushaf's word («عليك» for «عليكم»: reference.ts headOf) is taken as
// read only when the cut that ended the stretch fell inside continuous speech: the whole quiet around it, from his last
// voiced frame to his next, lasted this long at most (a cut is made 200–300 ms into it, so 500 is his voice back within
// 400 ms of the cut). The app's own cut inside a word, at a stop's closure, is such a dip (2026-11-19 21:08, 183 s,
// «عليـ|ـكم»; 22:13, 14 s, «ويجعلـ|ـكم»); a wrong word he stops on is followed by a real pause, and is the teacher's to
// judge. The owner has not decided this trade: the stricter default (review R2 of 11-21, M3). `Infinity`: such a word is
// read at every cut, whatever follows it (F's rule of 11-21).
const HEAD_DIP_MS = 500;
// «افتح» with no place known yet (fathNowhere): the teacher says this, and only this. The ring's own words while no place
// is known («صوتك يصلني · لم أحدّد موضعك بعد», App.tsx): a fixed line of the app's, not a phrase of the model's.
export const NO_PLACE_LINE = 'لم أحدّد موضعك بعد';
// Said only for the bare request (FATH_ONLY) when no place is known at all (tracker.current() empty), and only once the
// stretch has brought all its words («افتح سورة الملك» is a request to open a surah: RV17 F1): at Google's ACTIVITY_END
// for its cut, or after this long at most.
const NOWHERE_SETTLE_MS = 600;
const AFTER_CLIP_MS = 4000; // after the recorded fath the model may still whisper it: not played
// (FATH_OVER.mute, RV17 F3) a reply's latency after his words: the stretch he read over a fath his voice stopped is
// muted this long after AFTER_CLIP_MS from the stop (live s3: the false «أعِد» on it came ~3.5–4 s after the stop), not
// for all of his continuation
const OVER_REPLY_MS = 2000;
// The fath played over him and his words were lost (12-15 21:25 s3, 13.9–17.6 s: his loud «أنزله بعلمه والملائكة
// يشهدون» under the clip, no line and no tracker step came of it, the clip ran on to his tap at 23 s; T1-sessions-1215
// FAULTS #3). While a fath clip plays, his voice clearly above the clip's echo stops it, and his last frames go to the
// teacher so that his continuation is followed. A frame is his when its level (RMS) is at least `min`, `his` × his own
// level, and `k` × the echo expected now: the clip's own level (FathPlayer.level, its loudest 100 ms of the last 300) ×
// the mic's coupling to it, the lowest mic/clip over the clip's frames where it stayed within `steady` of one level (the
// echo follows the clip; his voice does not, and only adds to it). `need`
// of the last `of` frames his, after the clip's first `warmMs`, stop it. Measured on s3: the clip's echo alone (17–23 s,
// with the phone's echo cancelling) 0.000–0.041; his voice under it 0.07–0.20, his recitation before it 0.1–0.4.
// on: false = as before (the mic goes nowhere while a fath plays; only a tap stops it).
// mute: no reply is played for the stretch he read over it (the first cut after the stop): his words are followed, but
// not judged, as none of them were before.
export const FATH_OVER = { on: true, warmMs: 300, min: 0.05, his: 0.5, k: 3, refMin: 0.01, steady: 0.5, need: 4, of: 5, keep: 15, mute: true };
// a play or screen switch refused as a command the transcription made up (madeUp, playMidRecitation)
const MADE_UP_ANSWER = 'لم يُنفَّذ: ما كُتب من طلبه كلمة أو كلمتان، والسمع الثاني لم يسمع طلباً بل تلاوةً أو كلاماً آخر، فالأرجح أن التفريغ أخطأ. لا تقل شيئاً وتابع الاستماع؛ وإن أعاد الطلب فنفّذه.';
const RECITING_MS = 3000; // his words followed this lately: a bare «اقرأ» then is no request on its own (playMidRecitation)
const PLAY_ASK_MS = 60000; // a request to hear, answered after the teacher asked back (which surah, which ayah)
const ASKED_MS = 12000; // a tool's answer or an app note may be answered a generation later: a remark this soon after one is not «on nothing»
// The correction word is a recording played by the client, not the model's voice: always the same calm word, and the
// model's addition after it (the reason, the right words) is never heard: «أعد» stays bare (user 2026-11-06).
const WORDS = { aad: { file: 'aad', text: 'أعِد' }, subhan: { file: 'subhan', text: 'سبحان الله' } } as const;
type Word = keyof typeof WORDS;
// The second ear (ear.ts; user 2026-11-10: a second opinion on the audio before «أعِد», with care for the speed of the
// correction). It hears every stretch as the teacher does and its words are back ~0.2 s after the cut, before the
// teacher's reply, so a «أعِد» is judged on them at once. Only when the last stretch's words are not in yet does the
// «أعِد» wait, this long at most, then it plays as the teacher said.
const EAR_WAIT_MS = 500;
// «أكمل» right after the reciter's recording (a fath or a playback) goes on with that recording (owner 12-07 21:12,
// 02:23-02:47: «عندما يشتغل القارئ، فقلت له بعد ذلك «أكمل»… ينبغي أن يتم تشغيل ما يلي ذلك من القراءة نفسها»; session
// 21-12-57: a fath clip at 120 s, his «أكمل.» at ~133 s, nothing). The whole stretch is the word, said this soon after
// the recording ended, he recited nothing since. Not «أُكمل» of his own after a «أعد» (TALK): no recording before it.
const CONTINUE_ME = /^(و|ف)?(اكمل|كمل|كملها|كملي|واصل|تابع|زيد|زد|زيدني|زدني|استمر)( (لي|ليا|القراءه|التلاوه|من فضلك|عافاك|لو سمحت|يا شيخ))*$/;
const CONTINUE_MS = 20_000;
const EAR_BEFORE_MS = 30_000; // how far before the stretches the second ear heard a word left out still counts against its reading
const EAR_YIELD_BYTES = 45_000; // ~1 s of audio waiting in the teacher's socket: the ear's copy is not sent
const REDO_REPLAY_MS = 120_000; // «شغّل ما قلت» after talk about a «أعد»: the recitation it was about, this long after
const ECHO_AFTER_S = 5; // his transcript comes when the stretch closes, so its reply can start this long after the audio ended
// ...and later still for a long answer: 11 s on 2026-11-07 15:52 (90 s: a 5 s answer; 107 s: its echo as his line,
// and the model answered it «نعم، تفضل أنا معك»). Past ECHO_AFTER_S only a long echo counts: 8 words or more, most
// of the answer's (his short courtesy in its words, «بارك الله فيك», is his).
const LATE_ECHO_S = 15, LATE_ECHO_WORDS = 8, LATE_ECHO_COVER = 0.7;
const ECHO_SHARE = 0.85; // of the words heard, so many are the teacher's own (not 4 of 5: «جزاك الله خيرا يا شيخ» was his)
// The teacher speaks or judges only with what it needs (N4, 2026-11-10; probes archive/campaign-2026-11-10/N4-skills-data.md):
// - A note that asks for no reply, sent as realtimeInput text while no activity is open, is a user turn of its own and
//   brought a generation 7 of 7 times on gemini-3.8-live («Understood.», «---»): it makes no reply «asked», so an answer to
//   it on nothing is muted. Not sent as clientContent (turnComplete=false): silent 9 of 9, but one sent while the reply to
//   the stretch was pending (where most notes go: the transcript comes at the cut) left the next spoken turn unheard,
//   «<no speech detected>» 2 of 2 (N4 probes 3 and 4). Inside an open activity a note is text of that turn.
const SILENT_NOTE = /لا تقل شيئاً/;
// - A resumed session keeps the prompt and the tools it was opened with: a new token's systemInstruction and tools are ignored
//   (probe: the resumed session answered by the first prompt and called a tool the new one did not declare). After a mode or a
//   riwaya switch the handover therefore starts a new context, and the context note carries the place and its text.
// - The mushaf text the model judges by is the riwaya's, sent in this context (REFERENCE TEXT…): without it a «أعد» is a guess.
// - A question the app has the data for («أين بقيت؟» → past_sessions, «راجع الجلسة» → session_review) is answered from the
//   tool or from the app's note, never from memory (11-06: «في أي آية بقيت» answered without past_sessions).
type DataTool = 'past_sessions' | 'session_review' | 'ayah_count' | 'play_recitation';
// «كم عدد آيات سورة الملك؟»: the count is the riwaya's mushaf's (31 in Warsh), and the model answers from memory with the
// Kufi count Hafs's mushaf has (30: agent T's probes of 11-21, 2 of 3). No tool holds it: the app's note does (sendAskData).
const AYAH_COUNT_ASK = /(^| )(كم|ما عدد|عدد) ((هي|هو|عدد|من|في) )*(ايه|ايات|اياتها|ايها)( |$)|(^| )كم (فيها|في (هذه )?السوره|في سوره \S+) (من )?(ايه|ايات)( |$)/;
// The number a short reply states, in figures or in words («إحدى وثلاثون», «مئتان وخمس وثمانون»): the sum of its number
// words. NaN when it states none.
const NUMBER_VALUE: Record<string, number> = {};
for (const [n, forms] of [
  [1, 'واحد واحده احد احدي'], [2, 'اثنان اثنين اثنتان اثنتين اثنا اثنتا اثني اثنتي'], [3, 'ثلاث ثلاثه'], [4, 'اربع اربعه'], [5, 'خمس خمسه'],
  [6, 'ست سته'], [7, 'سبع سبعه'], [8, 'ثمان ثماني ثمانيه'], [9, 'تسع تسعه'], [10, 'عشر عشره'], [20, 'عشرون عشرين'], [30, 'ثلاثون ثلاثين'],
  [40, 'اربعون اربعين'], [50, 'خمسون خمسين'], [60, 'ستون ستين'], [70, 'سبعون سبعين'], [80, 'ثمانون ثمانين'], [90, 'تسعون تسعين'],
  [100, 'مائه مئه ميه'], [200, 'مائتان مائتين مئتان مئتين ميتين'],
] as [number, string][]) for (const f of forms.split(' ')) NUMBER_VALUE[f] = n;
export function numberSaid(text: string): number {
  const digits = text.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).match(/\d+/g);
  if (digits) return digits.length === 1 ? Number(digits[0]) : NaN;
  let sum = 0, any = false;
  for (const w of normalizeTranscript(text).split(' ')) {
    const v = NUMBER_VALUE[w] ?? NUMBER_VALUE[w.replace(/^و/, '')];
    if (v) [sum, any] = [sum + v, true];
  }
  return any ? sum : NaN;
}
const DATA_ASKS: { rx: RegExp; tool: 'past_sessions' | 'session_review' }[] = [
  { rx: /(^| )(اين|فين|وين|في اي (ايه|سوره|موضع|صفحه)) ?(بقيت|وقفت|وصلت|توقفت|انتهيت|كنت)( |$).*(اخر مره|المره (الماضيه|السابقه|الفايته)|الجلسه (الماضيه|السابقه)|البارح|امس)|(^| )(فين|وين) (بقيت|وقفت|وصلت)( |$)|(^| )في اي ايه بقيت( |$)/, tool: 'past_sessions' },
  { rx: /(^| )(راجع الجلسه|ما (هي )?اخطائي|اين وصلنا|فين وصلنا)( |$)/, tool: 'session_review' },
  // «ماذا قرأتُ اليوم / في هذه الحصة؟», «شنو قريت اليوم؟» (V1 #12: 12-08 11:27). Not «ماذا قرأتُ؟» alone: after a «أعِد»
  // that asks what he said wrong (11-09 22:52, 284 s: answered «لقد قلتَ …، بينما المصحف هو …», replays FA-1215)
  { rx: /(^| )(ماذا|شنو|اش|ايش|شو|اشنو) (قرات|قرانا|قريت|قرينا|تلوت|راجعت)( |$).*(اليوم|الحصه|الجلسه|الليله|الصباح)( |$)/, tool: 'session_review' },
];
// «ما الآية التي قبلها؟», «الآية السابقة؟»: the ayah before his place, which only a recording gives (askedData)
const PREV_ASK = /(^| )(ال)?(تي|لي|اللي|الذي|الي) (من )?قبلها( |$)|(^| )الايه السابقه( |$)/;
const DATA_ASK_MS = 15000;
const NOTE_TURN_MS = 8000; // the mic's turn stays closed this long at most for the answer to a data note
// a reply that says a setting was changed, after the tool refused it (11-09 22:51: «تم الانتقال إلى شاشة الكلام», nothing changed)
const SAYS_DONE = /^(حسنا |طيب |تمام )?(تم|تمت|صار|صارت|عادت|عاد|انتقلت|انتقلنا|اخفيت|اظهرت|فتحت|غيرت|ضبطت|حولت)( |$)/;
const DUP_TOOL_MS = 30000; // the same call again with nothing said since: not run again
const OPEN_ASK_MS = 60_000; // on the page, another surah asked for in a word or two: asked again this soon, it is opened
// The words of a bare command as the first transcript writes them, and what marks a request in a second reading (madeUp)
const BARE_COMMAND = /^(اقرا|اقراها|اقرئي|شغل|شغلها|اسمعني|اسمعها|افتح|افتحها|هات|هاتها|التاليه|الايه|الان|لي)$/;
const ASKS_STEM = /اقرا|شغل|اسمع|افتح|تالي|هات/;
const MADE_UP_MS = 30_000; // a request taken as made up, asked again this soon: run
// words written in another language: an open_mushaf this soon after them answers them (the first transcript can be a
// stretch behind: 5.1 s in the live run where the second ear had «Tonight you open for me no?» and it nothing yet)
const FOREIGN_MS = 10_000;
// a place named in another language: a number, or the word for a surah, an ayah, a page, a juz, a hizb
const PLACE_NAMED = /[\d\u0660-\u0669]|\b(sura[ht]?|sourates?|aya[ht]?|ayet|verses?|versets?|pages?|juz|hizb|chapters?|chapitres?)\b/;
/** Latin letters as a plain keyboard has them: lower case, no marks, no ‘ ’ («Āl-‘Imrān» → «al-imran»). */
const latin = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f\u2018\u2019'`]/g, '');
const PRAISE_AFTER_REDO_MS = 30_000; // on the page: «أحسنت» this soon after a played «أعد» answers his correction

// The model sometimes "says" placeholders instead of staying silent: <no speech>, {pause}, *صمت تام*, <!-- … -->, ___, and
// an unclosed «<! السكوت» (requests test 11-09: written and spoken on the lesson's turns), and a stage direction in round
// or square brackets at the head of the reply, closed or not yet («(سكتُّ لإتمام قراءتك)» played before its «أعِد», L1
// 12-15 r49). (Brackets inside a reply stay: «في قوله تعالى (من الصادقين)…», 2 of 1359 teacher lines in his sessions.)
// The mushaf's words quoted with the first one's «و»/«ف» left out are a quote too (12-08 10:13:51 490 s: «كفى بالله وكيلا.»
// for 33:48's «وَكَف۪ىٰ بِاللَّهِ وَكِيلاٗۖ», played over him on the page as an unasked fath; FG/S2 9)
const CONJ = ['و', 'ف'];
const STAGE_HEAD = /^\s*(?:[(\[][^)\]]*(?:[)\]]|$)\s*)+/;
// Said over the teacher's answer without asking it to stop.
const BACKCHANNEL = new Set(['طيب', 'نعم', 'اي', 'ايوه', 'اه', 'ها', 'جميل', 'صحيح']);

export function cleanSpoken(text: string): string {
  const t = text
    .replace(/<!--[\s\S]*?-->|<[^>]*>|<![^>]*$|\{[^}]*\}|\*[^*]*\*/g, ' ')
    .replace(STAGE_HEAD, ' ')
    .replace(/[_\-—–​۔…]+/g, ' ') // (۔ the Urdu full stop: «۔۔۔ تَنظُرُونَ ۖ» hid a quote from the fath check, 11-09 campaign)
    // a letter of another script inside an Arabic word is noise from the model («അعِد.»: a Malayalam letter for the alif of
    // the correction word, shown and spoken so, 11-27 20:57): at the word's head it stands for its alif, elsewhere it is
    // dropped; a word all in another script (a translation's) is kept
    .replace(/\S+/g, (w) => (/\p{Script=Arabic}/u.test(w) ? w.replace(/^[^\P{L}\p{Script=Arabic}]+(?=\p{Script=Arabic})/u, 'ا').replace(/[^\P{L}\p{Script=Arabic}]/gu, '') : w))
    .replace(/\s+/g, ' ')
    .trim();
  // the model naming its silence instead of keeping it («السكوت هنا», «صمت تام»; in brackets too: «(صمت)» was played
  // three times in a live run of 11-21, his 11-08 23:02 audio)
  // (the Persian/Urdu letter forms folded first: «سکوت» with the Persian kaf U+06A9 was spoken twice, 12-07 16:55 at 44 s
  // and 49 s, S1 #15)
  if (/^(ال)?(سكوت|صمت)( التام| تام| هنا)?$/.test(t.replace(/[\u064B-\u0652]/g, '').replace(/\u06A9/g, 'ك').replace(/[\u06CC\u06D2]/g, 'ي').replace(/[\u06C1\u06BE\u06D5]/g, 'ه').replace(/^[(\[«"'\s]+|[)\]»"'\s.!،]+$/g, ''))) return '';
  // a reply of no word at all: one letter, a tatweel («ب», «ـ» played as blips on right recitation, 11-09 campaign)
  // (a translation he asked for is read in its own letters: translations/tool.ts; the T probe of 11-21 found every
  // French, English and Russian reading dropped here as «no word»)
  return /[ء-ي]{2}/.test(t.replace(/[\u0640\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/g, '')) || (readingTranslation() && /\p{L}{2}/u.test(t)) ? t : '';
}

const echoWords = (text: string) =>
  normalizeTranscript(cleanSpoken(text).replace(/["«»()﴿﴾]/g, ' ')).split(' ').filter((w) => w.length >= 2);

/** One to three words, each a nod («طيب», «نعم», «خلاص»…): nothing asked. */
const NODS = new Set([...BACKCHANNEL, 'تمام', 'خلاص', 'لا', 'شكرا', 'اوكي', 'واخا', 'مزيان', 'صافي']);
const onlyNod = (heard: string) => {
  const ws = normalizeTranscript(heard).split(' ').filter(Boolean);
  return ws.length > 0 && ws.length <= 3 && ws.every((w) => NODS.has(w));
};

/** Nothing but an invitation to start, so far («تفضل، أنا معك», «بسم الله، أسمعك»). */
const isInvite = (norm: string) => {
  const ws = norm.split(' ').filter(Boolean);
  return ws.length > 0 && ws.every((w) => INVITE_WORDS.has(w));
};

/** Nothing but praise, so far («أحسنت، بارك الله فيك», «ما شاء الله»). */
const PRAISE_WORDS = new Set('احسنت احسنتم وبارك بارك الله فيك فيكم ما شاء ماشاء تبارك جيد جيده ممتاز ممتازه رائع رائعه صحيح طيب تلاوه تلاوتك حسن علي'.split(' '));
const PRAISE_HEAD = /^(احسنت|احسنتم|و?بارك الله|ما ?شاء الله|تبارك الله|جيد|ممتاز|رائع)/;
const isPraise = (norm: string) => PRAISE_HEAD.test(norm) && norm.split(' ').filter(Boolean).every((w) => PRAISE_WORDS.has(w));

/** `heard` is `said` coming back: three words or more (fewer tell nothing), nearly all of them the teacher's. */
export function isOwnEcho(heard: string, said: string): boolean {
  const words = echoWords(heard);
  const own = new Set(echoWords(said));
  return words.length >= 3 && words.filter((w) => own.has(w)).length / words.length >= ECHO_SHARE;
}

const WORKLET = `
class Tap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(1600); this.n = 0; }
  process(inputs) {
    const ch = inputs[0][0];
    if (ch) for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ch[i];
      if (this.n === 1600) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
    }
    return true;
  }
}
registerProcessor('tap', Tap);`;

/** A socket the session no longer listens to (an abandoned attempt, a replaced connection). */
function detach(ws: WebSocket) {
  ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
  ws.close();
}

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** An ayah's last three words, as the mushaf's plain text has them. */
const ayahTail = (x: Ayah) => normalizeTranscript(x.c || x.t).split(' ').filter((w) => w && !/^[\d٠-٩]+$/.test(w)).slice(-3).join(' ');
const tails = new WeakMap<Ayah[], Map<string, number>>();
/** How many ayat of the mushaf end with each three words (endSlide). */
export function tailCounts(q: Ayah[]): Map<string, number> {
  let m = tails.get(q);
  if (!m) {
    m = new Map();
    for (const x of q) {
      const a = ayahTail(x);
      m.set(a, (m.get(a) ?? 0) + 1);
    }
    tails.set(q, m);
  }
  return m;
}

export class RecitationSession {
  private ws: WebSocket | null = null;
  private resumeHandle: string | null = null;
  private stopped = false;
  private ready = false;

  private micCtx: AudioContext | null = null;
  private outCtx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private stopRecording: (() => void) | null = null;
  private playing: AudioBufferSourceNode[] = [];
  private playEnd = 0;
  // The teacher's voice comes back through the phone's echo canceller (up to 0.07 RMS with nobody speaking, against
  // a 0.012 voice threshold): counted as the reciter, it stopped long answers and made the model answer its own echo.
  // So while a long answer plays only transcribed words of the reciter stop it (sessions 2026-10-28 11:19, 11:23). The
  // mic stays open for that, so the echo can still come back as his words (2026-10-30 06:38, 2026-11-01 08:36): the
  // reply to it is not played (ownEcho).
  private spoken: { text: string; t0: number } | null = null; // the last answer: how much of it was heard
  private noteOnReopen = '';
  private wakeLock: { release: () => Promise<void> } | null = null;

  private seg = new PauseSegmenter();
  private tracker = new PositionTracker();
  private lastRecitedAt = 0; // last time the live transcript matched the mushaf text
  private reciting = false; // the last stretch followed the mushaf (or a place was just opened)
  private lastActiveAt = 0; // recitation, his speech (3+ words) or a spoken reply; silence does not count
  private praying = false;
  private locator: MushafLocator | null = null;
  private unplaced: string[] = []; // the last recited words (in salat), to find the place in the whole mushaf
  // An exam question is open: the tracker follows its expected ayat; a recitation from elsewhere is located and told.
  private exam: { ayat: Ayah[]; near: Set<number>; told: Set<number>; asked?: string } | null = null;
  private reconnecting = false;
  private connectSeq = 0; // each connection attempt: one cancelled meanwhile must not touch the session
  private connEpoch = 0; // each lost connection: a tool still running then belongs to the old one
  private connectedAt = 0; // when the current connection's setup completed
  private lostAt = 0; // when a connection was last lost (reconnect)
  private everFollowed = false; // a word of his followed in the mushaf since the session started
  // where words of his were last followed (place() then), and whether any were since the last open_mushaf: the place a
  // session stopped at is the one he read, not a page opened on a misheard phrase or on a request (stopPlace; S3 point 4:
  // «أين وقفت آخر مرة؟» → 40:26, 40:16, «النساء، الآية الأولى» when he had stopped at 40:35)
  private readPlace: Place | null = null;
  private readSinceOpen = false;
  private switching = false; // a handover is under way
  private answered = false; // the model finished a generation since the last cut
  // Whose answer is ending. turnNo: the activityEnd sent so far (each closes a turn), endAt: when the last one went;
  // gen: the generation in progress, from its first message to its turnComplete: the turn it answers (the last one
  // closed when it began: genBegins) and whether its end has come (generationComplete). An end of a generation that
  // answers a turn before the last cut is not the answer to the stretch just cut: reopening on it sent the
  // activityStart before the model had answered, and Google then wrote nothing of what he read next (W6 12-05: 44 of
  // 44 such stretches in the 289 logged runs, against 10 % of the others; his 12-05 03:21 session, 20 s: «وكفى بالله
  // شهيدا» never written, a false «أعِد» at 30 s). endSeen: the generation the end message being handled belongs to.
  // startAt: the last activityStart not yet answered by an «interrupted»; linkMs: the last four such delays.
  private turnNo = 0;
  private endAt = 0;
  private startAt = 0;
  private linkMs: number[] = [];
  // quietCut: nothing but his voice went out since the last activityEnd (no note, no tool's answer) and no tool call came
  // in: no answer to that stretch can have been cut short, so an «interrupted» now is the reopen's before it (genBegins)
  private quietCut = false;
  private gen: GenOf | null = null;
  private endSeen: GenOf | null = null;
  private drops: number[] = []; // when the connection dropped lately
  private refath = false; // a fath was asked and not yet heard when the connection dropped
  private silentAtDrop = 0;
  private droppedAt = 0;
  private afterDrop: string[] = []; // notes for the next connection (a tool that answered while reconnecting)
  private lapseSent = false; // one nudge per stop
  // (salat lapse) murmurMs: ms of murmur (under the pause line, over the room's quiet) since the last cut; lapseHold: the
  // lapse waits for the words of the stretch it just cut (LAPSE_VERIFY_MS), words: some came back
  private murmurMs = 0;
  private lapseHold: { at: number; words: boolean } | null = null;
  private lapseTimer: ReturnType<typeof setTimeout> | undefined;
  // A fath was asked for: the generation that closes the empty activity comes first and says nothing; reopening
  // then (the reciter is often already repeating) cancels the fath itself, so the turn waits for it.
  private fathPending = false;
  private stretchMark: { reached: number; matched: number; seen: number; exact: number; trail?: number } | null = null; // the tracker when the stretch closed
  private lastCut: ReturnType<PositionTracker['mark']> | null = null; // the tracker at the last cut, and at the one before it,
  private hitsBefore: number | null = null; // the tracker's hits before the chunk now being placed (endSlide)
  private chunkNow = ''; // the chunk now being placed (freshMove)
  private stretchFrom: ReturnType<PositionTracker['mark']> | null = null; // where the stretch just closed began
  private judgedTo: ReturnType<PositionTracker['mark']> | null = null; // the tracker when the model's last «أعد» ended
  private expected: { k: number; of: Ayah[] } | null = null; // the word a played «أعد» sent him back to (onExpected), until read
  private noteTurnUntil = 0; // a data note was just sent: the mic's turn stays closed until its answer ends, or until then
  private noteTimer: ReturnType<typeof setTimeout> | undefined; // …and the reopen that waits for it
  // the last cuts: the tracker at each (the stretch's words come back after it), when it fell, when its stretch began
  // and what came back of it (for the why-answer); of: the range the mark was taken in
  // ear: what the second ear heard when the stretch ended (undefined: not in yet; null: it cannot tell)
  // quiet: the silence so far when it fell; then the whole quiet around it once his voice is back (HEAD_DIP_MS), voiced
  private cuts: { m: ReturnType<PositionTracker['mark']>; at: number; began: number; of: Ayah[]; said: string; wrote?: boolean; quiet?: number; voiced?: boolean; loud?: { ms: number; top: number }; ear?: { heard?: Heard | null } }[] = [];
  // a «أعِد» waiting for the second ear's words of the last stretch (EAR_WAIT_MS): the generation's end is kept until then
  private earWait: { timer: ReturnType<typeof setTimeout>; ended: unknown[]; at: number } | null = null;
  private stretchBegan = 0; // his first voiced frame since the last cut
  private redoPlayedAt = 0; // when the last «أعد» was played (not muted)
  private whyTold = false; // the facts of the last «أعد» were sent for the stretch being heard
  private whyAt = 0; // when the facts of the last «أعد» went to the model (explainRedo): its answer is not muted as «fath played»
  private dueWord = ''; // the mushaf's word due when his stretch began
  private repeatTold = false; // his «أعد» of the stretch being heard was answered (repeatHeard)
  private lastTeacherAt = 0;
  private lastSaid = { text: '', at: 0, word: '' as Word | '' }; // the last remark played (repeat guard)
  private noteAt = 0; // when an app note last went to the model: it may answer it with nothing heard
  private toolAt = 0; // when a tool's answer last went to the model (its spoken answer can come a generation later)
  private heardWords = 0; // the reciter's words since the last generation
  private voiceSinceGen = 0; // ms of his voice since the last generation (what Google wrote nothing of still counts)
  private cutsUnheard = 0; // stretches sent since a word last came back
  private lastServerAt = 0; // the last message of any kind from Gemini
  private lastAliveAt = 0; // the last transcript (any text), generation end or tool call: the connection hears and answers
  private cutsSinceAlive = 0; // stretches cut since then
  private deadDrops = 0; // reconnects for a deaf connection since it last answered
  // a connection resumed after the deaf check, on trial (PROBE_VOICE_MS): his voice in the stretches whose turn has
  // ended (due) or not yet (sent), and the words written on it
  private deafProbe: { due: number; sent: number; words: number } | null = null;
  // The reconnect (see HIDDEN_MAX_MS): its wait between two tries, ended early by the page being shown or by the mic's
  // frames (a hidden page's timers may run late); when the page was last shown again; the last mic frame; since when the
  // session has no connection with nothing trying; mic frames dropped from the held ones in an outage longer than
  // HELD_FRAMES (and the voiced ones among them), heldVoiced: which of the held frames are voice
  private napEnd: (() => void) | null = null;
  private napUntil = 0;
  private shownAt = 0;
  private hiddenAt = 0; // when the page was last hidden (0: shown); see idleLimit
  private lastHiddenAt = 0; // ...and that moment kept after it is shown again (endedAt)
  private hiddenMic = { frames: 0, zero: 0 }; // (HIDDEN_LOST_MS) mic frames while hidden, and those of pure zeros
  private awayEndAt = 0; // endedAt
  private voiceEver = false; // a voiced frame of his reached the session (heardVoice)
  private lastMicAt = 0;
  private orphanAt = 0;
  private heldLost = 0;
  private heldLostVoiced = 0;
  private heldVoiced: boolean[] = [];
  private outageVoice = 0; // ms of his voice since the connection was lost
  private salatGain = 1;
  private quiet = new QuietGain(); // outside salat: a quiet voice raised (quiet.ts)
  private lifted: Float32Array | null = null; // this frame raised for the segmenter only (QUIET.raise 'segmenter')
  private wordEnd = 0; // the recorded word («أعِد») plays until then (outCtx time): its echo is not his voice
  private salatRms = 0; // running RMS of his voiced frames in salat
  private youHits = 0; // tracker.hits.length when the stretch began: its own hits come after
  private youOnTrack = false; // the tracker followed him before this stretch
  private tape = new Int16Array(TAPE_S * 16000); // the last two minutes heard, a ring
  private tapePos = 0; // frames recorded in all; the ring's head is tapePos % length
  private voiceFrom: number | null = null; // where on the tape the first stretch since the last generation began
  private lastCutPos = 0; // the tape at the last cut sent
  private judgedAudio: { from: number; to: number; recited: boolean } | null = null; // the audio the last reply was about
  // the recitation the last «أعد» was about: after his «لماذا أعد؟» the last judged audio is that question, and the
  // replay played it instead of what was judged (2026-11-08 00:34: «لكن لم يكن ذلك من القراءة بل كلاماً عادياً»)
  private redoAudio: { from: number; to: number; at: number } | null = null;
  // the last judged window that was recitation: «شغّل صوتي» after talk (no «أعد» before it) played the talk, «كلاماً
  // عادياً» (user 11-09); the words followed in the window being judged, where the last followed chunk came, and the
  // words heard after it that nothing followed (talk at the window's end)
  private recitedAudio: { from: number; to: number; at: number } | null = null;
  private judgedFollowed = 0;
  private followedPos = 0;
  private talkAfter = 0;
  private myVoice: AudioBufferSourceNode | null = null; // his recording playing
  private voiceListener: StopListener | null = null; // «حسبك» / «اسكت» while it plays (the mic goes nowhere else then)
  private lastStretch: { heard: string; printed: string; where: string } | null = null; // the stretch last cut, as heard and as printed
  // what the last «أعد» fell on: the words heard, the mushaf's there, and the first of its words not followed (if any)
  private redoFacts: { heard: string; printed: string; where: string; missed?: string } | null = null;
  // The session so far, for a review on request (session_review): a handover or a reconnect gives the model a context
  // that no longer holds the earlier «أعد», so the app keeps them (user 2026-11-07).
  private redos: { at: number; where: string; heard: string; printed: string }[] = [];
  private runs: ReadRun[] = []; // the ayat read, in runs
  private startedAt = 0;
  private skipGapMs = 0; // time since the last matched chunk when the chunk that showed a skip arrived
  private skipUnmatched = 0; // heard words before that chunk (since the last generation) that matched nothing
  private skipWords = 0; // words of the chunk that showed the skip, matched where it landed
  // the stretches followed in the last 90 s (cut: which one), their words and their voice: his pace
  private paced: { at: number; cut: number; words: number; voiced: number }[] = [];
  private cutCount = 0;
  private stretchVoiced = 0; // ms of voice in the stretch being said, and in the one last cut
  private stretchLoud = 0; // …of it at DEAD_MIC or over (the deaf check counts a stretch that held his voice)
  private stretchHis = 0; // …of it at UNHEARD_HIS of his own level or over (the «unheard» count)
  private cutVoiced = 0;
  private chunkText = ''; // the chunk of his transcript being handled, as written
  // the stretch being said, from its first sound: each frame's level (Infinity while a long answer plays: his voice cannot
  // be told from its echo) and whether the segmenter took it for voice (loudSpan: the time his voice had, tooFast)
  private sound: number[] = [];
  private soundVoiced: boolean[] = [];
  private loudCarry = 0; // his voice's time in the stretches no word had come back for when the connection was renewed (their cuts are forgotten there)
  // (thinFath) the last sound of the stretch being said: its ms of voice, the sum of its frames' levels, the quiet before
  // its first frame (a pause inside a stretch starts it anew); and the last sound of the stretch last cut, its mean level
  private tail = { voiced: 0, level: 0, gap: 0 };
  private cutTail = { voiced: 0, level: 0, gap: 0 };
  private quietRun = 1e9; // ms since his last voiced frame
  private fathDoubted = -1; // the stretch (cutCount) whose «افتح» was asked of the second ear: once a stretch
  private cutMatched = false; // a chunk of the stretch last cut was followed
  private voiceUnmatched = 0; // ms of voice in stretches since the last followed chunk whose words matched nothing
  private openSlip: { said: string; due: string; a: number } | null = null; // his first words before the ayah opened, a slip (heardBeforeOpen)
  private youOpening = ''; // the isti'adha / basmala he opened this stretch with (not ayah words: shown as said)
  private cutWords = 0; // words followed of the stretch last cut
  private openedAt = 0; // when the last opening (isti'adha / basmala, or a part of it) was heard
  private lastInviteAt = 0; // when an invitation to start last played
  private welcomedAt = 0; // when a welcome («أهلاً بك…») played: once a session
  private mutedWhy = '';
  // the last «أعد» taken back by a guard that read the stretch right (VOUCHED): when, and the tracker then
  private vouched: { at: number; m: ReturnType<PositionTracker['mark']>; of: Ayah[] } | null = null;
  private recitedLast = false; // his last finished stretch read at the tracker's place (not talk)
  private talkedLast = false; // his last finished stretch had a word of talk and hardly read at his place
  private lastYouCount = { heard: 0, matched: 0 }; // his last finished stretch: its words, and those followed (askedInRecitation)
  private readLittleLast = false; // his last finished stretch hardly read at his place (under half its words followed)
  private wordPlayed: Word | '' = ''; // this turn's reply is the recorded word: the model's audio is dropped
  private words = new Map<Word, Promise<AudioBuffer | null>>();
  private wordBufs = new Map<Word, AudioBuffer>(); // the decoded ones, for a synchronous play
  private fath = new FathPlayer(() => this.outCtx, (w) => this.ev.onEvent(w));
  private fathClip = false; // the recorded fath is playing: the turn stays closed and the mic goes nowhere
  private fathClipEnd = 0;
  private nowhereOf = -1; // (fathNowhere) the stretch whose «افتح» with no place was answered
  private nowhereWait: { of: number; timer: ReturnType<typeof setTimeout> } | null = null; // (fathNowhere) the line waiting for the stretch to settle
  // (FATH_OVER) the frames of the clip playing now: ms since it began, mic/clip ratios, his frames, the last `keep` frames
  private over: { ms: number; ratios: number[]; his: boolean[]; frames: string[]; voiced: boolean[] } | null = null;
  private overCut = -2; // (FATH_OVER) cutCount when his voice stopped the last fath clip
  private overAt = 0; // (FATH_OVER) when his voice stopped it (RV17 F3: the mute of his stretch over it is bounded from here)
  private fathEnd: { s: number; a: number; w?: number } | null = null; // where the last fath clip ended (CONTINUE_ME)
  private mushafEndAt = 0; // when the last recording of the mushaf stopped (CONTINUE_ME)
  private continued = -1; // the stretch (cutCount) whose «أكمل» was looked at: once a stretch
  private continuing = false; // a «أكمل» is being checked: a play_recitation of the model's waits for it
  /** What he heard last, for his «أعد» (repeatHeard): the teacher's words as played, the recorded correction word, a fath,
   *  ayat of the recorded mushaf. genBufs: the teacher's audio of the generation being played. */
  private heardLast: ({ kind: 'teacher'; bufs: AudioBuffer[] } | { kind: 'word'; w: Word } | { kind: 'fath'; span: Span; words: string } | { kind: 'ayat'; s: number; from: number; to: number }) & { at: number } | null = null;
  private genBufs: AudioBuffer[] = [];
  private repeatAt = 0;
  private prefetched = ''; // the ayah whose recording is in memory for a fath
  private closing = false;
  private held: string[] = [];
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private hardTimer: ReturnType<typeof setTimeout> | undefined;
  private voicedRunMs = 0;
  private cutOwed = false; // a stretch ended while the turn was closed
  private link: VoiceLink = 'quiet';
  private voicedAt = 0;
  private queuedMs = 0; // how long the socket's queue has stayed over STALLED_BYTES
  private afterTool = false; // a tool call's answer («تفضّل») comes in a later generation
  // How long the recitation is held for that answer. Opening the mushaf is often silent (the reciter already
  // started), and holding the recitation makes every remark late; a lookup answer needs time to think.
  private toolWaitMs = 8000;
  private toolPending = false; // a tool is running: the turn must stay closed
  private genHadAudio = false;
  private turnGain: GainNode | null = null;
  private onVisible = () => this.visibilityChanged();
  // the browser has a network again: a reconnect waiting for its next try makes it now
  private onOnline = () => {
    if (this.stopped || !this.napEnd) return;
    this.ev.onEvent('online');
    this.napEnd();
  };

  private you = '';
  // his last finished stretch when no word of it was followed and it was no talk: its line takes its words if its place is opened next (firstWordsRead)
  private unread: { text: string; at: number } | null = null;
  private firstReadAt = 0; // when a place the teacher opened on hearing him was last found to hold the words he had just said (firstWordsRead)
  private micLoud = 0; // mic frames at a voice's level since the answer now playing began (spoke over it, or its words were said before)
  // what the teacher said lately and was heard (played, or cut by his voice): its echo is not his words (smallEcho, spokeOver)
  private saidLately: { text: string; at: number }[] = [];
  private teacher = '';
  private voiced = false; // this turn has real Arabic words (not a silent <no speech> clip)
  private pending: string[] = []; // audio held until we know the turn is voiced
  private micMax = 0; // loudest frame in the last 30 s, and frames counted (diagnostics: is the mic alive?)
  private micFrames = 0;
  private slowSteps = 0; // (SLOW_STEP_MS)
  private heard = 0; // transcript characters of the current stretch (diagnostics)
  private heardText = ''; // the transcript since the last generation, and the tracker when it began
  private heardFrom = 0;
  private muted = false; // in salat: this turn is not a fath (a stray remark), so it is not played
  private holding = false; // the riwaya sheet is open: the mic goes nowhere, the teacher is not played
  private current: { s: number; a: number } | null = null;
  // A quick restart goes on from the ayah the last session stopped in: until he moves on from it, opening a similar
  // ayah elsewhere that he did not announce is a slip into a mutashabih (session 12:55: Yunus 75 for al-Muʾminun 45).
  private anchor: Ayah | null = null;
  // His words were found elsewhere while he was followed at his place, where memory slides to in the passage that reads
  // like it (similar.ts twinSlip): a slip, not a move. His place stays (the «أعِد», the fath and the next session come
  // from it) and this keeps the other place: reading on there for another stretch makes it a move after all.
  // (2026-11-10 12:41: 26:69, then «إذ جاء ربه بقلب سليم», al-Ṣāffāt 84: placed there after 4 words followed, and for a
  // minute a false «أعِد» and two fath came from al-Ṣāffāt.) cut, seen, matched: the stretch and the tracker then.
  private twin: { to: Ayah; of: Ayah[]; cut: number; seen: number; matched: number } | null = null;
  /** His place is the app's guess (a resume, a page shown before he read anything) until his own first words decide
   *  it (guessPlace). `words`: his words since; `stretches`: his stretches followed since. */
  private guess: { at: Ayah; words: string[]; stretches: number } | null = null;
  /** Index in tracker.ayat of the last ayah whose text the teacher has (the reference sent with open_mushaf, a
   *  resume or a note): as he nears it, the next ayat are sent, or the teacher judges past the end of its text
   *  (2026-10-30 07:19: «أعد» on every stretch after 23:70, «ليس من الآيات», «أتممت السورة»). */
  private refUntil = -1;
  private youFrom = -1; // the tracker's place and matched count when the current stretch began
  private youMatched = 0;
  private lastRead: ReadRun | null = null; // the ayat he read last in one run
  private lastAsked = ''; // his last finished stretch: a request comes in it or in the one still open
  private seeSpent = { text: '', at: 0 }; // his words that let the last show_ayah through (no second one): at = their stretch's lastAskedAt, -1 while it is open
  private lastAskedAt = 0;
  private typedAt = 0; // a request typed or tapped on the screen (say): its words are his own, no transcript's
  private redoAt: { k: number; of: Ayah[]; at: number; hits: number; m: ReturnType<PositionTracker['mark']> } | null = null; // the word the last played «أعد» sent him back to (answersRedo)
  private leftOutSaid = ''; // the left-out phrase last written to the events (once per phrase)
  // the ayah he left unfinished (words of it behind him: `word`) when another surah was opened on his own
  // recitation of its ayah (`opened`, the range `of`): his return past its rest is a skip (backPastLeft, RETURN_MS)
  private leftFor: { ayah: Ayah; word: number; recited: boolean; at: number; opened: Ayah; of: Ayah[]; heard: string[] } | null = null;
  private slipRefused: { s: number; from: number; at: number } | null = null; // the surah an open_mushaf was last refused as his slip into, and the surah he was in
  private openAsked: { s: number; at: number } | null = null; // on the page: the surah the teacher was told to ask about before opening it
  private madeUpCall: { tool: string; at: number } | null = null; // on the page: the last tool call not run as a request nobody made
  private foreign: { text: string; at: number } | null = null; // the last words written with no Arabic letter in them
  private otherTongueAt = 0; // on the page: an open_mushaf not run as an answer to talk in another language
  private otherTongueCut: unknown = null; // …and the stretch it answered: the call again after a new one is «asked again»
  private nudged = ''; // the last unanswered request the model was reminded of (once)
  private nudgedAt = 0; // …and when (a play_recitation it brings answers his request)
  private playThin = false; // the last play_recitation refused was a request verb alone while he recited (playMidRecitation)
  private playAskAt = 0; // a finished stretch of his asked to hear a recitation, not yet answered by one (askedToPlay)
  private shownPage = 0; // the mushaf page he turned to last (mushaf mode): «من أول الصفحة»
  private lineS = 0; // the surah the place line names (onPosition); 0: no place of his on it (none yet, an exam)
  // …and when he turned to it with his place kept (openAt): reading on from that page is a move, not ayat left out
  // (hits: the tracker's words followed so far when he turned: what he reads at his own place after that undoes it)
  private turned: { page: number; at: number; hits: number } | null = null;
  // the passage he said he would recite (passage.ts), and the tracker then: its end is praised on the page too
  private passage: (Passage & { of: Ayah[]; hits: number }) | null = null;
  private lastPlayed: Played | null = null; // the last ayat of the recorded mushaf played for him («التالية» goes on from there)
  // A lesson under way («حفّظني ثلاث آيات ثلاث آيات»): the app holds it, not the model's memory. Each step plays, he repeats
  // it, and when he has read it to its end with no «أعد» the app plays the next step itself (campaign 2026-11-09: the
  // model played one ayah and never went on). waiting: the step has played and his repetition is awaited.
  // turn: the tracker's range and hits when his turn began; holds: his readings held for words not followed (user
  // 2026-11-09, «يوقف»), held: the hits then, and the words named to the teacher
  private lesson: { s: number; size: number; end: number; from: number; to: number; times: number; reciter?: string; waiting: boolean; hitsFrom: number; redoAt: number; redoPos: number; heard: string; timer?: ReturnType<typeof setTimeout>; turn?: { ayat: Ayah[]; hits: number }; holds?: number; held?: { hits: number; words: string } } | null = null;
  // mushaf mode: the tracker's hits already written, and those of the stretch not yet judged (a «أعد» takes them back)
  private hitsSeen = 0;
  private hitsOf: Ayah[] | null = null;
  private stretchHits: number[] = [];
  private lastJudged = -1; // the last word of the last stretch that passed
  private standing = ''; // what he asked for every time, this session
  // Rung 0 of the riwaya check (campaign 2026-11-09): the robust farsh words he read in Hafs's form, one per place, and
  // how many in this riwaya's own. Two in Hafs's and none in the own: the teacher asks once «أَتَقْرَأُ لِحَفْصٍ؟».
  private farshHafs = new Map<string, FarshHeard>();
  private farshOwn = 0;
  private riwayaAsked = false;
  private prefReciter = ''; // the default reciter for playback and the fath (set_option)
  private voiceScale = 1; // the teacher's volume (set_option voice)
  // What the model has in this context (N4, see SILENT_NOTE): the riwaya whose mushaf text it was given, whether the prompt
  // it was opened with is no longer the session's (a mode or riwaya switch: the next handover starts a new context), a
  // question waiting for its data, the last refused tool, the last call run (a repeat on nothing is not run again).
  private refMissing = false; // this context has no mushaf text of the session's riwaya (a new context after a drop, a switch)
  private promptStale = '';
  private freshWhy = ''; // a new context is wanted for this reason at the next handover (the mute teacher: MUTE_CUTS)
  // the mute teacher (MUTE_CUTS): stretches cut with his words written since a generation last ended, when the first of
  // them was cut, the words heard as counted at the last cut, and the new contexts made for it since an answer
  private muteCuts = 0;
  private muteSince = 0;
  private muteHeard = 0;
  private muteFresh = 0;
  // …the tracker where that run began and its trail at the cut before this one (the words whose answer was due by now),
  // and the connection's own time before muteCheck backdated it (given back if he is answered before the handover)
  private muteMark: { m: ReturnType<PositionTracker['mark']>; of: unknown } | null = null;
  private mutePrevTrail = 0;
  private muteAge: { was: number; set: number } | null = null;
  private everUp = false;
  private genAt = 0; // when the generation now streaming began
  private nowhereDue: { o: ReturnType<RecitationSession['earOpinion']>; waitEar: boolean; gen: number } | null = null; // (redoEar → voice: noteNowhere)
  private dataAsk: { tool: DataTool; at: number; called: boolean; s?: number; a?: number } | null = null;
  private toolFailed: { name: string; error: string; at: number } | null = null;
  private lastCall = { key: '', at: 0 };
  private dupToolAt = 0;

  constructor(private deps: SessionDeps, private ev: SessionEvents) {
    for (const [k, v] of Object.entries(deps.options ?? {})) if (v) this.applyOption(k as OptionName, v);
    if (deps.mushaf) mushafPairs(deps.mushaf.quran); // (now, not at the first «أعِد» that asks for them)
    // (…and the ayat endings endSlide counts: ~0.1 s of a VM core, once, spent at his first slide check, inside the
    // handling of his words; counted a moment after the start instead, not in the way of the connection; P4 2026-12-15)
    if (deps.mushaf) setTimeout(() => this.deps.mushaf && tailCounts(this.deps.mushaf.quran), 300);
  }

  /** The mushaf mode: the page is the screen (client/src/mushaf/); set at the start, or switched to and back (setMode). */
  private get onPage() {
    return this.deps.mode === 'mushaf';
  }

  /** No fath he did not ask for: on the page the salat's fath on a long stop or on going back is not given (user
   *  2026-11-03: the page can be shown at any time). His «افتح» is played there from the recording as on the
   *  conversation (owner 2026-12-07 00:40, 11:09: «لكن «افتح» ينبغي أن تشتغل أيضا، وأن يتم الفتح من خلال التشغيل»). */
  private get noOwnFath() {
    return this.onPage;
  }

  /** Call from a user gesture (tap): audio contexts must be created/resumed inside it. */
  async start() {
    this.stopped = false;
    this.lastActiveAt = Date.now();
    this.startedAt = Date.now();
    this.ev.onState('connecting');
    this.outCtx = new AudioContext({ sampleRate: 24000 });
    this.micCtx = new AudioContext({ sampleRate: 16000 });
    // Without a user gesture (auto-start) the browser may keep audio suspended: give up rather than hang.
    await Promise.race([Promise.all([this.outCtx.resume(), this.micCtx.resume()]), new Promise((r) => setTimeout(r, 1500))]);
    if (this.outCtx.state !== 'running') throw new Error('اضغط الدائرة للبدء');
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
    await this.micCtx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const tap = new AudioWorkletNode(this.micCtx, 'tap');
    tap.port.onmessage = (e: MessageEvent<Float32Array>) => {
      const t0 = Date.now();
      this.onMic(e.data);
      this.slowStep(t0);
    };
    this.micCtx.createMediaStreamSource(this.stream).connect(tap);
    this.stream.getAudioTracks()[0]?.addEventListener('ended', () => this.ev.onEvent('mic-ended'));
    this.stopRecording = this.deps.record?.(this.stream) ?? null;
    for (const w of Object.keys(WORDS) as Word[]) this.loadWord(w);
    document.addEventListener('visibilitychange', this.onVisible);
    this.hiddenAt = this.lastHiddenAt = pageHidden() ? Date.now() : 0; // (a page hidden before the listener was there)
    globalThis.addEventListener?.('online', this.onOnline);
    await this.keepScreenOn();
    this.resume();
    await this.connectFirst();
  }

  /** The first connection. A network that fails it before Google has answered (the token's request: «Failed to
   *  fetch», a page that is no JSON, no answer in time) is tried twice more, 1 s then 2 s later, and if it still fails
   *  the session says so in Arabic: on 2026-11-19 21:45 a session ended at 9 s with «Failed to fetch» on the screen, and
   *  the one he started by hand 25 s later connected. A refusal (the key, the quota, the setup) is what it was: said
   *  once, with the server's own words. */
  private async connectFirst() {
    for (let i = 1; ; i++) {
      try {
        await this.connect();
        return;
      } catch (err) {
        const e = err as Error & { refused?: boolean };
        const net = !e.refused && (e instanceof TypeError || e instanceof SyntaxError || /Failed to fetch|NetworkError|Load failed|لا جواب/.test(e.message));
        if (!net) throw e;
        this.ev.onEvent(`start try ${i} failed: ${e.message.slice(0, 80)}`);
        if (i >= START_TRIES) throw new Error(NO_NETWORK);
        await new Promise((r) => setTimeout(r, i * 1000));
        if (this.stopped) return;
      }
    }
  }

  /** Where the reciter is now (kept by the app, so that a quick restart goes on from there); none in an exam. */
  place(): Place | null {
    // after a «أعد» the place is the word he has to go back to (23:02 → 23:09: resumed at 26:51, past the mistake)
    const at = this.exam ? undefined : this.tracker.resumeAt();
    if (!at) return null;
    const run = this.lastRead?.s === at.ayah.s ? this.lastRead : null;
    return { riwaya: this.deps.mushaf.key, s: at.ayah.s, a: at.ayah.a, w: at.word, ...(run && { read: { from: run.from, to: run.to } }) };
  }

  /** Words of his were followed just now. */
  private noteRead() {
    this.everFollowed = true;
    this.readSinceOpen = true;
    if (this.deps.mushaf) this.readPlace = this.place() ?? this.readPlace; // (a test's session may have no mushaf)
  }

  /** The place to keep as where this session stopped (the next session's resume, «أين وقفتُ؟», last_read): where he
   *  is if he read since the last place was opened; else where he last read in this session; undefined when he read
   *  nothing (the place kept from before stays); null in an exam (nothing to go on from, as place()). */
  stopPlace(): Place | null | undefined {
    if (this.exam) return null;
    if (this.readSinceOpen) return this.place() ?? this.readPlace ?? undefined;
    return this.readPlace ?? undefined;
  }

  /** The last session stopped a few minutes ago: the tracker and the teacher start where it stopped. */
  private resume() {
    const r = this.deps.resume;
    const m = this.deps.mushaf;
    const i = r && r.riwaya === m.key ? m.quran.findIndex((x) => x.s === r.s && x.a === r.a) : -1;
    if (!r || i < 0) return;
    const at = m.quran[i];
    const prev = m.quran[i - 1]?.s === at.s ? m.quran[i - 1] : at;
    // he may start again a little before: the ayat just behind his place are in the range too (11-09 23:14: resumed
    // at 26:63, he went back to 26:60 after a «أعد», outside the range: nothing of it could be followed)
    const back = this.behind(at);
    this.tracker.setRange(rangeFrom(m.quran, m.quran[i - back].s, m.quran[i - back].a), false, m.diffs);
    // the tracker looks 8 words back: restarting the ayah from its beginning must still be followed
    this.tracker.startAt(at, r.w <= 8 ? r.w : r.w - 8);
    this.anchor = at;
    this.guess = { at, words: [], stretches: 0 };
    readsLike(m.quran, at, at); // counts the mushaf's words now (~0.1 s), not inside a later open_mushaf
    warmTwins(m.quran); // (…and those of the similar-passage check)
    this.locator ??= new MushafLocator(m.quran); // (…and the locator guessPlace reads his first words with: R1 F1)
    this.current = { s: at.s, a: at.a };
    // he goes on reciting: the first stretch is cut at his breath like the rest, not as talk (11-09 campaign: 20–27 s
    // first stretches after every resume, the first «أعد» or written word that late; 11-08 23:02 28 s)
    this.reciting = true;
    this.deps.ear?.warm?.();
    // w = 0: he stopped at the end of the ayah before
    this.lastRead = r.read ? { s: at.s, ...r.read } : { s: at.s, from: r.w ? at.a : prev.a, to: r.w ? at.a : prev.a };
    const name = m.surahs.find((x) => x.no === at.s)?.name_ar ?? '';
    const short = riwayaOf(m.key).short;
    this.ev.onPosition(`سورة ${name} · من الآية ${at.a}`);
    this.lineS = at.s;
    this.ev.onReciting(this.current);
    this.ev.onEvent(`resumed ${at.s}:${at.a} w${r.w} (${r.ago} min after)`);
    this.prefetchFath();
    const said = r.w > 0 ? `، في وسطها، والكلمات التالية: «${this.tracker.nextPhrase()}»` : '';
    const ago = r.ago < 1 ? 'بعد أقل من دقيقة' : r.ago === 1 ? 'بعد دقيقة' : r.ago === 2 ? 'بعد دقيقتين' : `بعد ${r.ago} دقائق`;
    const ref = formatReference(this.tracker.ayat.slice(0, back + 21), m.surahs, m.diffs, short);
    this.refUntil = Math.min(back + 20, this.tracker.ayat.length - 1);
    // sent in the first turn (reopen), like the note after a reconnect
    this.noteOnReopen =
      `(ملاحظة آلية من التطبيق: هذه جلسة جديدة ${ago} من السابقة، وقد وقف في السابقة في سورة ${name}، الآية ${at.a} بعدّ ${short}${said}. ` +
      `فهو يكمل من هناك: إن قرأ ما يشبه هذه الآية من موضع آخر (متشابه) فهي زلة، فقل «أعِد» ولا تنقله إلى ذلك الموضع. ` +
      `وإن بدأ بداية جديدة واضحة (أول سورة أخرى، أو قال «سأقرأ…») فاتبعه واستدعِ open_mushaf. لا تقل شيئاً بسبب هذه الملاحظة. هذا نصّه المرجعي فاحكم به:\n${ref})`;
  }

  /** How many ayat before `at` (same surah, BACK_AYAT at most) a range opened for a reciter going on from `at` holds. */
  private behind(at: Ayah): number {
    const q = this.deps.mushaf.quran;
    const i = q.indexOf(at);
    let n = 0;
    while (n < BACK_AYAT && i - n > 0 && q[i - n - 1].s === at.s) n++;
    return n;
  }

  /** open_mushaf with this riwaya's numbering for the ayah he is reciting: the model names it from memory, in the Kufi
   *  count (12-05 03:21: «لكن الله يشهد بما أنزل إليك» is Hafs 4:166 and Warsh 4:165; open_mushaf 4:166 numbering=riwaya
   *  opened Warsh 4:166 «إن الذين كفروا وصدوا…», the teacher judged his right «أنزله بعلمه والملائكة» against it and
   *  «أعِد» was played; then it opened Hafs 166). When his last words read in the ayah the same number has in Hafs's
   *  count, or in the one just before or after either, and hardly in the ayah asked for, that ayah is opened. A number
   *  he gave with nothing recited, or words that read in the ayah asked for, leave the call as it is. */
  private async heardNear(at: { s: number; a: number }): Promise<{ s: number; a: number }> {
    const q = this.deps.mushaf.quran;
    // (the words not placed anywhere, else the stretch's: not the words of his place, which would draw the open back to it)
    const heard = [...new Set((this.unplaced.length ? this.unplaced.join(' ') : normalizeTranscript(this.cuts.at(-1)?.said || this.you)).split(' ').filter((w) => w.length >= 2).slice(-10))];
    if (heard.length < 3) return at;
    const score = (x: Ayah) => {
      const own = normalizeTranscript(x.c || x.t).split(' ');
      return heard.filter((w) => own.some((o) => sim(o, w) >= 0.8)).length;
    };
    const asked = q.find((x) => x.s === at.s && x.a === at.a);
    if (!asked) return at;
    const hafs = this.deps.fromHafs ? await this.deps.fromHafs(at.s, at.a).catch(() => null) : null;
    const cands = new Set<Ayah>();
    for (const c of [at, ...(hafs && hafs.s === at.s ? [hafs] : [])])
      for (const d of [-1, 0, 1]) {
        const x = q.find((y) => y.s === c.s && y.a === c.a + d);
        if (x && x !== asked) cands.add(x);
      }
    const own = score(asked);
    let best: Ayah | null = null, bestScore = 0;
    for (const x of cands) {
      const n = score(x);
      if (n > bestScore || (n === bestScore && best && hafs && x.a === hafs.a)) [best, bestScore] = [x, n];
    }
    if (!best || bestScore < 3 || bestScore <= 2 * own) return at;
    // the ayah he is followed in, or has just finished: the teacher opens the next one as he goes on, not his own again
    const t = this.tracker;
    // ...unless the number asked is that ayah's own in Hafs's count and he is inside it: the teacher names the ayah he is
    // reciting, which the app placed him in from his first words (locateRead, W18 12-05): his place stays
    const same = !!hafs && hafs.s === best.s && hafs.a === best.a && t.current()?.id === best.id;
    if (!same && (t.current()?.id === best.id || t.lastDone()?.id === best.id)) return at;
    this.ev.onEvent(`open ${at.s}:${at.a} asked, his words read in ${best.s}:${best.a} (${bestScore} of ${heard.length} words, ${own} there): opened there`);
    return { s: best.s, a: best.a };
  }

  /** His first phrase began inside its ayah, after a word that is none of the ayah's, said where the ayah's own first
   *  words were due: a slip, held against him like any other. 12-05 23:36, 22 s, right after the isti'adha: «فلما استيأس
   *  الرسل وظنوا…» for 12:110 «حتى إذا استيأس الرسل…» (12:80's «فلما استيأسوا»; both Whisper models «فلما», X1 §1). The
   *  app placed him from «الرسل» (the locator's first word) and told the teacher, which had no text when he said it, «say
   *  nothing now» with the text: no «أعِد» came (the guards would have let it play: the ayah's head is not read). Now the
   *  note names the word he said and the words due, and asks for the «أعِد» if it heard him say it (X18).
   *  `before`: the words he said before the first word followed (formulas already out); `h0`: the tracker's hits before
   *  them. Only a word clearly heard: three letters or more, a word of the mushaf, not a formula's, the basmala's or
   *  «قال تعالى»'s, no talk, and reading like none of the words due (a word that reads like one of them, «استيئس» for
   *  «استيأس», is that word as the transcript wrote it, and half-alike is no clear word); at most three words before, the
   *  first one followed at most the ayah's fourth. Not in salat or an exam. Null when nothing is held. */
  private wrongHead(before: string[], h0: number): { said: string; due: string; a: number } | null {
    const t = this.tracker, h = t.hits[h0];
    if (h === undefined || !before.length || before.length > 3 || this.praying || this.exam) return null;
    const ayah = t.ayahAt(h);
    let a0 = h;
    while (a0 > 0 && t.ayahAt(a0 - 1) === ayah) a0--;
    if (h - a0 < 1 || h - a0 > 3 || isTalk(plain(before.join(' ')))) return null;
    const due: string[] = [];
    for (let k = a0; k < h; k++) due.push(t.plainAt(k));
    const like = (w: string) => Math.max(...due.map((d) => sim(seatFold(w), seatFold(d))));
    const wrong = before.filter((w) => like(w) < 0.6);
    // (X28: more words of his than words due is something said before the ayah, a greeting or a name, with its first
    // word cut off, not a slip in its place; and none of them a surah's name or a closing word of the ayah before)
    const m = this.deps.mushaf, q = m.quran, qi = q.indexOf(ayah!);
    const prevEnd = q[qi - 1]?.s === ayah!.s ? normalizeTranscript(q[qi - 1].c || q[qi - 1].t).split(' ').filter(Boolean).slice(-3) : [];
    let names = surahNameWords.get(m.surahs);
    if (!names) surahNameWords.set(m.surahs, (names = new Set(m.surahs.flatMap((x) => normalizeTranscript(x.name_ar).split(' ').filter(Boolean)))));
    if (!wrong.length || wrong.length > h - a0 || wrong.some((w) => w.length < 3 || NOT_SLIP.has(w) || names!.has(w) || prevEnd.some((p) => sim(w, p) >= 0.8) || !this.locator?.has(w) || like(w) >= 0.5)) return null;
    // (the words due from the first one he did not say up to the next one a word of his reads like: «حتى إذا», not «حتى
    // إذا استيأس»; «إذا» after his «حتى فلما», not «حتى»: Codex #4 on X28)
    const said = (k: number) => before.some((w) => sim(seatFold(w), seatFold(due[k - a0])) >= 0.6);
    let from = a0;
    while (from < h && said(from)) from++;
    if (from >= h) return null;
    let to = from + 1;
    while (to < h && !said(to)) to++;
    return { said: wrong.join(' '), due: t.printed(from, to), a: ayah!.a };
  }

  /** The words he said before the first one followed since the mark (left off the tracker: `dropped`; or on it, followed
   *  nowhere), with their verdict (wrongHead), the event written. */
  private headSlip(dropped: string[], m: ReturnType<PositionTracker['mark']>, h0: number): { said: string; due: string; a: number } | null {
    const stray = this.tracker.strayedSince(m).filter((x) => x.due === m.at).map((x) => x.said);
    const slip = this.wrongHead([...dropped, ...stray], h0);
    if (slip) this.ev.onEvent(`his first words «${slip.said}» where «${slip.due}» is due: held as a slip`);
    return slip;
  }

  /** The teacher opens the ayah he has begun reciting, on hearing its first words (12-05 03:21: «لكن الله يشهد بما أنزل
   *  إليك», a breath, open_mushaf at 4:165): those words are read there. Left off the tracker, his next words leapt over
   *  them, and the «أعِد» on his right «أنزله بعلمه والملائكة» found «لكن الله يشهد بما» never read. Taken only when three
   *  of them or more are followed from the ayah's first words on, all inside it, with nothing passed over. */
  private heardBeforeOpen(at: Ayah, noSlip = false) {
    const t = this.tracker;
    const recent = this.unplaced.length ? this.unplaced.join(' ') : normalizeTranscript(this.cuts.at(-1)?.said || this.you);
    if (recent.trim().split(' ').length < 3) return;
    const before = t.save();
    let start = -1;
    for (let k = 0; t.ayahAt(k); k++) if (t.ayahAt(k)!.id === at.id) { start = k; break; }
    if (start < 0) return;
    const m0 = t.mark(), reached = t.reached;
    // (read from their first word, else from each later one: words said before the ayah's, talk or the end of another
    // ayah, are not this ayah's and are left out; the words taken are held to the same test either way)
    const ws = recent.trim().split(' ');
    // (not the words that come after a request in his line: «سأقرأ من قوله تعالى وإنك لتدعوهم إلى صراط مستقيم» names
    // the place by its words, he recites them after the teacher's answer, from the first: 10-30 07:27, 10-31 13:30)
    const line = plain(this.you.trim() || this.lastAsked).trim().split(' ');
    // (...unless the words from the request word on are the closing words of the ayat just before, read word for word up
    // to the ayah opened: recitation, not a request. «اقرأ باسم ربك الذي خلق خلق الإنسان من علق», 96:2 opened, counted
    // nothing (X12 on X9); his 11-26 23:55 line «إن في ذلك لآية للمؤمنين اتل ما أوحي إليك…» runs 29:45 into 29:46)
    const q = this.deps.mushaf.quran, ai = q.indexOf(at), prev: string[] = [];
    for (let k = ai - 1; k >= 0 && k >= ai - BACK_AYAT && q[k].s === at.s; k--) prev.unshift(...normalizeTranscript(q[k].c || q[k].t).split(' ').filter(Boolean));
    const talk = (head: string[]) => {
      let n = 0;
      while (n < head.length && n < prev.length && sim(head[head.length - 1 - n], prev[prev.length - 1 - n]) >= 0.8) n++;
      return head.slice(0, head.length - n).join(' ');
    };
    for (let i = 0; i + 3 <= ws.length; i++) {
      const head = talk(line.slice(0, Math.max(0, line.length - (ws.length - i))));
      if (REQUEST.test(head) || ASKING.test(head)) continue;
      t.feed(ws.slice(i).join(' ') + ' ');
      const got = t.hits.length - before.hits;
      const first = t.hits[before.hits] ?? -1;
      if (!(got >= 3 && !t.skipped && first >= start && first - start <= 2 && t.ayahAt(t.at() - 1)?.id === at.id && t.unfollowedSince(before) <= 1)) {
        t.restore(before);
        continue;
      }
      this.ev.onEvent(`open ${at.s}:${at.a}: ${got} of his words before it read there${i ? ` (after ${i} that are not its words)` : ''}`);
      this.openSlip = noSlip ? null : this.headSlip(ws.slice(0, i), m0, before.hits);
      // the stretches that held them begin at the place opened: the marks taken before it are of no range, or of
      // another (a guard reading from them found the ayah's first words passed over, from the range's head)
      this.stretchFrom = this.lastCut = m0;
      this.stretchMark = { ...m0, reached };
      this.judgedTo = null;
      const c = this.cuts.at(-1);
      if (c && c.of !== t.ayat) [c.m, c.of] = [m0, t.ayat];
      this.unplaced = [];
      this.reveal(true);
      return;
    }
  }

  /** open_mushaf to a place that reads like the ayah he stopped in, before he moved on from it, neither announced
   *  nor the opening of a surah: a slip into a mutashabih, not a new place. */
  private slipFromAnchor(target: Ayah, announced: boolean): boolean {
    const anchor = this.anchor;
    if (!anchor) return false;
    const cur = this.tracker.current();
    if (!cur || Math.abs(cur.id - anchor.id) > 3) {
      this.anchor = null; // he went on: the usual rules again
      return false;
    }
    if (announced || target.a === 1 || Math.abs(target.id - anchor.id) <= 3) return false;
    return readsLike(this.deps.mushaf.quran, anchor, target);
  }

  /** His words are found at `target` (the locator), or the model opens it unannounced (`named`: it may name the ayah
   *  before the one he read), while he is followed at a place: a slip into the passage that reads like his place
   *  (twinSlip), not a move? Returns how it stands there, or '' for a move. Not a slip: nothing of his followed here yet
   *  (the place was a guess: a resume, a remembered page, the model's first hearing), a surah's opening, a place in
   *  the open range (the tracker itself tells a skip from a move there), an exam; nor once he has read on there for
   *  another stretch with nothing followed here. */
  private twinOf(target: Ayah, named = false, followed = this.tracker.matched): string {
    const t = this.tracker;
    const q = this.deps.mushaf.quran;
    const due = t.current();
    if (!due || this.exam || followed < HELD_WORDS || target.a === 1 || t.ayat.includes(target)) return '';
    if (this.twin && this.twin.of !== t.ayat) this.twin = null; // another range was opened since
    const c = this.twin;
    if (c && c.to.s === target.s && target.id >= c.to.id - 1 && target.id <= c.to.id + 4) {
      const unfollowed = t.seen - c.seen - (t.matched - c.matched);
      if (this.cutCount > c.cut && unfollowed >= READ_ON_WORDS && t.matched - c.matched <= 1) {
        this.ev.onEvent(`read on at ${target.s}:${target.a} after the slip there (${unfollowed} words, none followed at ${due.s}:${due.a}): a move`);
        this.twin = null;
        return '';
      }
      return `more of the slip at ${c.to.s}:${c.to.a}`;
    }
    const done = t.lastDone();
    let how = twinSlip(q, due, done, target);
    const next = q[q.indexOf(target) + 1];
    if (!how && named && next?.s === target.s) how = twinSlip(q, due, done, next);
    const end = how ? null : this.endSlide(target);
    if (!how && !end) return '';
    this.twin = { to: target, of: t.ayat, cut: this.cutCount, seen: t.seen, matched: t.matched };
    if (end) return `what follows ${end.prev.s}:${end.prev.a}, which ends as ${end.from.s}:${end.from.a} does`;
    return how === 'instead' ? `the twin of ${due.s}:${due.a}, his place` : how === 'before' ? `the ayah before the twin of ${due.s}:${due.a}, his place`
      : `what follows the twin of ${done?.s}:${done?.a}, which he finished`;
  }

  /** He is at the end of an ayah (finished, or four words or fewer short of it: the transcript loses an ayah's last
   *  words, and those said over a played «أعِد») and `target` follows an ayah that ends with its last three words: his
   *  memory slid from one ending to what follows the other. 12-05 03:21: 4:165 read to «…وكفى بالله شهيدا» (the live
   *  transcript lost «يشهدون وكفى بالله شهيدا»), then «من يطع الرسول فقد أطاع الله…», 4:79, which follows 4:78 «…وكفى
   *  بالله شهيدا». The tracker's twinEnd does the same inside the range (11-09 22:52: 26:35 «…في المدائن حاشرين», then
   *  26:54). */
  private endSlide(target: Ayah): { from: Ayah; prev: Ayah } | null {
    const t = this.tracker, q = this.deps.mushaf.quran;
    // (the last word followed before the stretch being placed: the chunk itself may have moved the tracker on a word)
    const k = t.hits[(this.hitsBefore ?? t.hits.length) - 1] ?? -1;
    const from = t.ayahAt(k);
    if (!from) return null;
    let left = 0;
    while (left <= 4 && t.ayahAt(k + 1 + left)?.id === from.id) left++;
    if (left > 4) return null;
    const prev = q[q.indexOf(target) - 1];
    if (!from || !prev || prev.s !== target.s || prev === from || target === from) return null;
    const a = ayahTail(from);
    if (a.split(' ').length !== 3 || a !== ayahTail(prev)) return null;
    // ...an ending of two or three ayat only («وكفى بالله شهيدا», «في المدائن حاشرين»; «على كل شيء قدير» ends dozens:
    // nothing slides there that a move could not equally be). A pause does not make it a move: memory slides after a
    // breath too; reading on there is followed (twinOf's READ_ON_WORDS), and a place he names is opened
    if ((tailCounts(q).get(a) ?? 0) > 3) return null;
    return { from, prev };
  }

  /** A stretch that follows nothing at his place, found by the locator outside the range, while his place is confirmed:
   *  a new place he went to (finished where he was or not), not a skip inside his passage (the range: the tracker
   *  follows those and the teacher judges them) nor a slip (twinOf, before this). A move begins at the ayah's first
   *  word: the first word found is its first or second (the first may be one the locator does not count, «من»), and
   *  four words at least of his were found from there. The owner (12-05): a move to another place recited right is
   *  followed, not met with «أعِد». */
  private freshMove(found: { ayah: Ayah; from: number }): number {
    if (this.praying || this.exam) return -1;
    // ...and a fresh start: a pause of MOVE_PAUSE_MS before it, or the isti'adha or the basmala at its head. Run on from
    // where he was, a new place is where his memory went (11-23 07:47, J5 M1: 26:214 read right, then al-Hijr's «وقل إني
    // أنا النذير المبين» for 26:215; 12-05 03:21: 1.1 s after 4:165's end, 4:79, a slide over the shared ending)
    if (!this.youOpening && this.pauseBefore() < MOVE_PAUSE_MS) return -1;
    const ws = this.unplaced.slice(found.from);
    if (ws.length < 4) return -1;
    const own = normalizeTranscript(found.ayah.c || found.ayah.t).split(' ').filter(Boolean);
    let start = -1;
    if (sim(own[0] ?? '', ws[0]) >= 0.8) start = found.from;
    // (the ayah's first word, one the locator does not count, said just before: the move begins with it)
    else if (sim(own[1] ?? '', ws[0]) >= 0.8) start = found.from > 0 && sim(own[0], this.unplaced[found.from - 1]) >= 0.8 ? found.from - 1 : found.from;
    if (start < 0) return -1;
    // ...nor words that read at his place as well: the locator looks outside the range only, so a passage that reads
    // like his finds its twin (n1's replays of 11-09 23:02, 196 s: 26:45 «فألقى موسى عصاه فإذا هي تلقف ما», half
    // lost by the transcript, placed at al-Aʿraf 7:117, and two «أعِد» against al-Aʿraf). The whole mushaf must find
    // the same place, and it must not read like the ayat around his
    const cur = this.tracker.current(), q = this.deps.mushaf.quran;
    if (cur && readsLike(q, cur, found.ayah)) return -1;
    // ...nor the ayah after one that ends, or reads, like an ayah around his: he went on past a shared ending the
    // transcript did not follow (the same run, 196 s: 26:45 «…تلقف ما يأفكون» lost, then «فوقع الحق وبطل ما كانوا يعملون»,
    // al-Aʿraf's next ayah after its own «…تلقف ما يأفكون»: a slip into al-Aʿraf, followed there as a move)
    const before = q[q.indexOf(found.ayah) - 1];
    if (cur && before && before.s === found.ayah.s) {
      const i = q.indexOf(cur);
      const around = [q[i - 1], cur, q[i + 1], q[i + 2]].filter((x): x is Ayah => !!x && x.s === cur.s);
      if (readsLike(q, cur, before) || around.some((x) => ayahTail(x).split(' ').length === 3 && ayahTail(x) === ayahTail(before))) return -1;
    }
    const all = this.locator?.locate(this.unplaced.slice(start));
    if (!all || Math.abs(all.ayah.id - found.ayah.id) > 1) return -1;
    // ...and the stretch after that pause begins with it: not a jump inside a stretch, nor an ayah quoted inside talk
    // («ما معنى قوله تعالى …»). The stretch's words: those written since the last cut (this chunk is in `unplaced`
    // already, not yet in the cut's text)
    const n = normalizeTranscript(`${this.cuts.at(-1)?.said ?? ''} ${this.chunkNow}`).split(' ').filter((w) => w.length >= 2).length;
    return start <= Math.max(0, this.unplaced.length - n) + 1 ? start : -1;
  }

  /** The silence before the stretch now coming back as words (the cut before it, when his voice came back after it:
   *  voiceBack); 0 when not known. */
  private pauseBefore(): number {
    const c = this.cuts.at(-1), b = this.cuts.at(-2);
    const x = c?.voiced ? c : b?.voiced ? b : null;
    return x?.quiet ?? 0;
  }

  /** open_mushaf with announced=true: is the announcement his? `announced` is the model's own word for «he asked for
   *  this place», and each refusal of a slip tells it to «call again with announced=true if he says so»: on 11-26 23:30
   *  it did so 8 s after the refusal, on more of the same slip («بقية الله خير لكم إن كنتم مؤمنين وما أنا عليكم بحفيظ»,
   *  Hud's words read in al-ʿAnkabut 36), and the flag alone passed every slip guard. Backed: a request typed or tapped,
   *  his answer to «أتريد الانتقال إلى سورة …؟», or words of his last stretches that name the surah opened, or (no
   *  other surah named) an ayah, a page, a number, a request. Not backed, the call is treated as unannounced. */
  private announceBacked(target: Ayah): boolean {
    if (Date.now() - this.typedAt < ASKED_MS) return true;
    if (this.openAsked?.s === target.s && Date.now() - this.openAsked.at < OPEN_ASK_MS) return true;
    const said = plain(`${Date.now() - this.lastAskedAt < ASKED_MS ? this.lastAsked : ''} ${this.you}`).trim();
    if (!said) return true; // (nothing of his written lately: the model heard what the transcript did not, its word stands)
    const named = this.surahNamed(normalizeTranscript(said));
    if (named !== undefined) return named === target.s;
    return PLACE_ASKED.test(said) || REQUEST.test(said) || /\d/.test(said) || said.split(' ').some((w) => isNumberWord(normalizeTranscript(w)));
  }

  /** His words hold a word of talk (isTalk). Not when the only such words are ones the Quran has too («أنا», «قلت»,
   *  «هل», «ماذا», «كيف», «نعم»: TALK, no request among them) and the stretch reads as the mushaf's own wording somewhere:
   *  three words or more, every pair of neighbours but one at most standing side by side in the mushaf. 11-23 07:47,
   *  259-267 s: «وقل إني أنا النذير المبين» (al-Hijr 89) said for 26:215; its «أنا» made the stretch talk, it was taken
   *  off the tracker, «followed» then vouched for the stretch before it and «talk» muted the next «أعِد»: he stood 24 s
   *  with no correction (J5, causes 1 and 4). */
  private talkIn(text: string): boolean {
    const said = plain(text);
    if (!isTalk(said)) return false;
    if (REQUEST.test(said) || ASKING.test(said)) return true;
    const ws = normalizeTranscript(text).split(' ').filter(Boolean);
    if (ws.length < 3) return true;
    if (!this.deps.mushaf) return true;
    const pairs = mushafPairs(this.deps.mushaf.quran), ends = endPairsOf.get(this.deps.mushaf.quran)!;
    // (a hamza seat as its letter, as the tracker reads it: «مؤمنين» said, «مومنين» in Warsh)
    const near = (a: string, b: string) => [a, seatFold(a)].some((x) => [b, seatFold(b)].some((y) => pairs.has(`${x} ${y}`) || ends.has(`${x} ${y}`)));
    let off = 0;
    for (let i = 1; i < ws.length; i++) if (!near(ws[i - 1], ws[i])) off++;
    return off > 1;
  }

  /** Since the mark, a word followed at his place in a near form is another place's own wording: the pair it makes
   *  with the word he said after it (or before it) stands in the mushaf, and the mushaf's word here does not make that
   *  word. The transcript wrote what a mutashabih has, so «followed» does not vouch for it (the second ear may):
   *  11-22 23:35, 65 s, «فأنجيناه وأهله أجمعين» (7:83, 27:57) for 26:170 «فَنَجَّيْنَٰهُ», muted as followed (J5 M4). */
  private twinWording(from: { trail?: number }): string {
    if (!this.deps.mushaf) return '';
    const pairs = mushafPairs(this.deps.mushaf.quran);
    for (const n of this.tracker.nearSince(from)) {
      // (the first letter alone changed: the transcription's own «ينزل» for «ننزل», followed_guard)
      if (n.said.length === n.own.length && n.said.slice(1) === n.own.slice(1)) continue;
      // (a hamza the transcription drops: «إنكم» for «أَئِنَّكُمْ», 29:28 read right after 29:27's «إنكم لتأتون», J3-10)
      if (n.said.replace(/[ءئؤ]/g, '') === n.own.replace(/[ءئؤ]/g, '')) continue;
      if ((n.after && pairs.has(`${n.said} ${n.after}`)) || (n.before && pairs.has(`${n.before} ${n.said}`))) return n.said;
    }
    return '';
  }

  /** What the model's tool call answers was said, not recited: a word of talk in it and hardly a word read at his place
   *  («عد إلى الموضع من سورة الشعراء»: the model opens the place with no `announced`, 12:41 at 136 s). His words may still
   *  be on their way when the call comes (as for play_recitation): waited for a moment. */
  private async askedInTalk(): Promise<boolean> {
    await this.wordsSoon();
    if (!this.you.trim()) return this.talkedLast && Date.now() - this.lastAskedAt < ASKED_MS;
    return isTalk(plain(this.you)) && this.tracker.matched - this.youMatched < this.heardOf(this.you) * 0.5;
  }

  /** A page setting by voice (PAGE_OPTIONS) runs only on his clear request: the words the call answers (the stretch still
   *  open, else the last one) name that setting (OPTION_SAID) and are talk, under half of them followed in the mushaf;
   *  or he typed it. (Owner 12-07 00:40: «لمن كان يقينا يطلبها… لا اشتباها مع التلاوة».) */
  private async optionAsked(name: PageOption): Promise<boolean> {
    if (Date.now() - this.typedAt < ASKED_MS) return true;
    await this.wordsSoon();
    const open = !!this.you.trim();
    const said = open ? this.you : Date.now() - this.lastAskedAt < ASKED_MS ? this.lastAsked : '';
    if (!OPTION_SAID[name].test(plain(said).trim())) return false;
    // (the last stretch, closed: as it was judged when it closed)
    return open ? this.tracker.matched - this.youMatched < this.heardOf(this.you) * 0.5 : this.readLittleLast;
  }

  /** His words of the stretch a tool call answers may still be on their way when the call comes: waited for a moment. */
  private async wordsSoon() {
    for (let i = 0; i < 24 && !this.you.trim() && this.voiceSinceGen > 0 && this.heardWords === 0; i++) await new Promise((r) => setTimeout(r, 50));
  }

  /** On the mushaf page: the request a tool call answers, as the first transcript has it, is a bare command of a word or
   *  two at the end of his words («اقرأ», «شغّل», «اقرأها لي», «افتح الآن», «الآية التالية»), and the second ear, which
   *  heard the same stretch, wrote two words or more with no request among them: the transcription made the command up.
   *  Its vocabulary hint (prompt.ts) names the app's command words so that he is understood, and it then writes them
   *  for the end of an ayah, for a guest's English or French, for noise: in the 56 live runs of 11-21 on his 11-19
   *  audio, twelve such commands (a recording started over his recitation eight times, the screen switched once), each
   *  time with the second ear reading recitation or the other language («…لتكونن من | اقرأها لي» / «قالوا لئن لم تنته يا
   *  لوط لتكونن من المخرجين»). Returns what the ear heard when the call is not to be run, '' to run it: no second ear, no
   *  reading of that stretch, a request of three words or more, one typed or tapped, or the same tool asked for again
   *  within half a minute. */
  private async madeUp(tool: string): Promise<string> {
    const again = this.madeUpCall?.tool === tool && Date.now() - this.madeUpCall.at < MADE_UP_MS;
    this.madeUpCall = null;
    if (!this.onPage || !this.deps.ear || this.praying || again || Date.now() - this.typedAt < ASKED_MS) return '';
    await this.wordsSoon();
    const ws = plain(this.you || (Date.now() - this.lastAskedAt < ASKED_MS ? this.lastAsked : '')).trim().split(/\s+/).filter(Boolean);
    let n = 0;
    while (n < 2 && n < ws.length && BARE_COMMAND.test(ws[ws.length - 1 - n])) n++;
    if (!n || !ws.slice(-n).some((w) => ASKS_STEM.test(w))) return '';
    // (words of a request before it: «ثلاث آيات من سورة الملك، اقرأها» is no bare command)
    if (REQUEST.test(ws.slice(0, -n).join(' ')) || ASKING.test(ws.slice(0, -n).join(' '))) return '';
    const c = this.cuts.at(-1);
    for (let i = 0; i < 16 && c?.ear && c.ear.heard === undefined; i++) await new Promise((r) => setTimeout(r, 50));
    const heard = plain(c?.ear?.heard?.text ?? '').trim();
    if (heard.split(/\s+/).filter((w) => w.length >= 2).length < 2 || ASKS_STEM.test(heard)) return '';
    this.madeUpCall = { tool, at: Date.now() };
    this.ev.onEvent(`tool ${tool} on «${ws.slice(-n).join(' ')}»: the second ear heard «${heard.slice(-60)}», no request: not run`);
    return heard;
  }

  /** On the mushaf page: what an open_mushaf answers was written in another language by both transcriptions, not an
   *  Arabic letter in it and none of it read as the mushaf's words, and it names no place: no number, no word for a
   *  surah, an ayah or a page, not the surah's own name. That is talk with someone in the room, not a request. In the
   *  11-21 live runs of his 11-19 audio the teacher opened 27:1 on «So I will go with Prophet Solomon for a while.» (he
   *  then read on from 27:27: the page two leaves back, the run saved as «27:1–28») and 27:22, announced=true, on «…and
   *  they are address to» (the session ended there: the next one would resume at 27:22, not 27:27). Returns what was
   *  written when the place is not to be opened, '' to open it: no second ear or no reading of that stretch by it,
   *  Arabic in either writing or in a stretch of the last seconds, a place named, a request typed or tapped, or
   *  open_mushaf called again within half a minute after another stretch was heard (not at once: in the live run where
   *  this first held, 27:27 on «…And they are addressed with the Islam like», the model made the same call 0.8 s later). */
  private async otherTongue(target: Ayah): Promise<string> {
    const again = Date.now() - this.otherTongueAt < MADE_UP_MS && this.cuts.at(-1) !== this.otherTongueCut;
    if (again) this.otherTongueAt = 0;
    const f = this.foreign;
    if (!this.onPage || !this.deps.ear || this.praying || this.exam || again || !f || Date.now() - f.at > FOREIGN_MS || Date.now() - this.typedAt < ASKED_MS) return '';
    if (this.openAsked?.s === target.s && Date.now() - this.openAsked.at < OPEN_ASK_MS) return ''; // (his answer to «أتريد الانتقال إلى سورة …؟», in any language)
    const arabic = () => (this.you || (Date.now() - this.lastAskedAt < ASKED_MS ? this.lastAsked : '')).trim();
    if (arabic()) return '';
    const c = this.cuts.at(-1);
    for (let i = 0; i < 16 && c?.ear && c.ear.heard === undefined; i++) await new Promise((r) => setTimeout(r, 50));
    const heard = c?.ear?.heard?.text ?? '';
    if (arabic() || !/\p{L}{2,}/u.test(heard) || ARABIC.test(heard)) return '';
    const both = latin(`${f.text} ${heard}`);
    const name = latin(this.deps.mushaf.surahs.find((x) => x.no === target.s)?.name_en ?? '').split(/[^a-z]+/).filter(Boolean).at(-1)?.replace(/h$/, '') ?? '';
    if (PLACE_NAMED.test(both) || (name.length >= 4 && both.replace(/[^a-z]/g, '').includes(name))) return '';
    this.otherTongueAt = Date.now();
    this.otherTongueCut = c;
    this.ev.onEvent(`open ${target.s}:${target.a} on «${f.text.slice(-50)}» (another language, no place named; the second ear: «${heard.slice(-50)}»): not opened`);
    return f.text;
  }

  /** On the mushaf page the teacher opens another surah because he asked for it (`announced`), and what he asked in
   *  was a word or two as the transcript has them: asked first. The transcription writes the app's own words for
   *  unclear sound, a friend's English among them (2026-11-19 21:37: «So you want a book now?» came as «سورة يونس», the
   *  teacher opened Yunus with announced=true, and his place in al-Naml was gone; other sessions of that evening have
   *  «افتح», «شغّل», «اقرأها» written the same way). A request of three words or more, one typed or tapped, and the same
   *  surah asked for again within a minute (his «نعم», or the request said again) open at once. Returns the tool's
   *  answer when the teacher is to ask, '' to open. */
  private async askBeforeOpening(target: Ayah): Promise<string> {
    const cur = this.tracker.current();
    const again = this.openAsked?.s === target.s && Date.now() - this.openAsked.at < OPEN_ASK_MS;
    this.openAsked = null;
    if (!this.onPage || this.praying || this.exam || !cur || cur.s === target.s || again || Date.now() - this.typedAt < ASKED_MS) return '';
    await this.wordsSoon();
    const said = this.you || (Date.now() - this.lastAskedAt < ASKED_MS ? this.lastAsked : '');
    const words = plain(said).split(/\s+/).filter((w) => w.length >= 2);
    if (words.length > 2) return '';
    this.openAsked = { s: target.s, at: Date.now() };
    const name = (n: number) => this.deps.mushaf.surahs.find((x) => x.no === n)?.name_ar ?? String(n);
    this.ev.onEvent(`open ${target.s}:${target.a} asked in ${words.length} word${words.length === 1 ? '' : 's'} («${words.join(' ')}») from ${cur.s}:${cur.a}: the teacher asks first`);
    return `لم يُفتح بعد: الصفحة على سورة ${name(cur.s)}، وما سُمع من طلبه كلمة أو كلمتان قد يكون التفريغ أخطأ فيهما. اسأله في جملة واحدة قصيرة: «أتريد الانتقال إلى سورة ${name(target.s)}؟» ولا تزد. فإن قال نعم فاستدعِ open_mushaf مرة أخرى بالمعطيات نفسها.`;
  }

  stop() {
    this.stopped = true;
    this.ready = false;
    clearTimeout(this.lapseTimer); // (RV16b F3)
    this.lapseHold = null;
    clearTimeout(this.idleTimer);
    clearTimeout(this.hardTimer);
    clearTimeout(this.noteTimer);
    this.napEnd?.(); // a reconnect waiting for its next try: it sees `stopped` and leaves
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close(1000);
    }
    this.ws = null;
    this.stopPlayback();
    this.fath.stop();
    this.earDrop();
    this.deps.ear?.close();
    this.stopRecording?.();
    this.stopRecording = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.micCtx?.close();
    this.outCtx?.close();
    this.micCtx = this.outCtx = null;
    document.removeEventListener('visibilitychange', this.onVisible);
    globalThis.removeEventListener?.('online', this.onOnline);
    this.stopMushaf(false, 'the session ended');
    this.wakeLock?.release().catch(() => {});
    this.wakeLock = null;
    this.ev.onState('closed');
  }

  // The screen must stay on: with it off, Android stops the mic and the socket. The browser drops the
  // lock whenever the page is hidden, so it is taken again when the page comes back.
  private async keepScreenOn() {
    try {
      this.wakeLock = await (navigator as any).wakeLock?.request('screen');
      if (!this.wakeLock) this.ev.onEvent('no-wakelock');
    } catch (e) {
      this.ev.onEvent('wakelock-refused: ' + String(e));
    }
  }

  private visibilityChanged() {
    if (this.stopped) return;
    this.ev.onEvent(document.visibilityState);
    if (document.visibilityState !== 'visible') {
      if (!this.hiddenAt) this.hiddenMic = { frames: 0, zero: 0 };
      this.hiddenAt ||= Date.now();
      this.lastHiddenAt = this.hiddenAt;
      return;
    }
    // He is back: the idle clock starts again from now. The time the page was away is not «three minutes without a
    // word» (2026-12-05 03:21: hidden at 39 s, frozen, shown again at 314 s, reconnected with its handle, and ended as
    // idle on the very first frame, as he came back to recite). A page away longer than a hidden page is given at all
    // (HIDDEN_MAX_MS) is not picked up again: the idle rule ends it, as before (11-20 21:33, a phone back after hours).
    const away = this.hiddenAt ? Date.now() - this.hiddenAt : 0;
    this.hiddenAt = 0;
    // his voice could not reach the app while it was hidden: said once he is back (HIDDEN_LOST_MS)
    const m = this.hiddenMic;
    // (RV17 F4) zeros count only with his voice lately (HIDDEN_VOICE_MS before he left, or while away): a phone whose
    // noise suppression writes pure zeros in a silent room is no muted mic when he said nothing
    const spoke = this.voicedAt > 0 && this.voicedAt >= Date.now() - away - HIDDEN_VOICE_MS;
    if (away && away < HIDDEN_MAX_MS && ((spoke && m.zero * 100 >= HIDDEN_LOST_MS) || m.frames * 100 < away - HIDDEN_GAP_MS)) {
      this.ev.onEvent(`away ${(away / 1000).toFixed(1)} s: mic muted ${(m.zero / 10).toFixed(1)} s, ${(m.frames / 10).toFixed(1)} s of frames: told «${HIDDEN_LOST_LINE}»`);
      this.ev.onNotice?.(HIDDEN_LOST_LINE);
    }
    if (away && away < HIDDEN_MAX_MS) this.lastActiveAt = Math.max(this.lastActiveAt, Date.now());
    this.keepScreenOn();
    this.outCtx?.resume().catch(() => {});
    this.micCtx?.resume().catch(() => {});
    this.shownAt = Date.now();
    this.recheck('page shown again');
  }

  /** The page is shown again: is anything still carrying the session? A reconnect waiting for its next try makes it
   *  now. With no reconnect and no handover under way, a session that is not connected, or whose socket is no longer
   *  open (closed while the page was away, the close event not delivered or not yet), is reconnected. */
  private recheck(why: string) {
    if (this.stopped || !this.everUp) return; // (the first connection is start()'s own, with its own failure)
    if (this.reconnecting) return void this.napEnd?.(); // the loop sees `shownAt` and starts its budget again
    if (this.switching) return; // a handover has its own budget and falls into the reconnect
    if (this.ready && this.ws?.readyState === WebSocket.OPEN) return;
    this.dropSocket();
    void this.reconnect(why);
  }

  /** The session ends itself (idle, or the connection given up) while the page is hidden, or as it is shown again
   *  (AWAY_END_MS), and nothing happened since it was put away: its end is the moment it was put away (endedAt). */
  private endedAway() {
    const now = Date.now();
    const away = this.hiddenAt > 0 || pageHidden() || (this.shownAt > 0 && now - this.shownAt < AWAY_END_MS);
    if (away && this.lastHiddenAt > 0 && this.lastHiddenAt >= Math.max(this.lastActiveAt, this.lastRecitedAt)) this.awayEndAt = this.lastHiddenAt;
  }

  /** When the session really ended, if not now: a session that ended itself on a page put away. The saved `end` was
   *  the moment he came back to the phone, which may be hours later (S3 point 13: 12-09 19:23, used 46 s then put away,
   *  ended on his return 5 h 23 min later: saved as a session of 20074 s; 12-13 10:42 of 11221 s for 16 s of use). */
  endedAt(): number | undefined {
    return this.awayEndAt || undefined;
  }

  /** How long without recitation or talk ends the session. A hidden page (hiddenAt also covers the frames a page thawed
   *  from a freeze delivers before its «visible» event) is given what a hidden reconnect is given: nobody is looking,
   *  a phone's page is frozen within a minute anyway, and when he comes back the clock starts again (visibilityChanged). */
  private idleLimit(): number {
    if (this.praying) return PRAYER_IDLE_MS;
    return this.hiddenAt || pageHidden() ? Math.max(IDLE_MS, HIDDEN_MAX_MS) : IDLE_MS;
  }

  /** Hidden, the clock counts from the moment it was hidden at the latest: «away less than 10 min» then means the same
   *  whether the thawed page's first frame or its «visible» event comes first (Opus review of W11). */
  private idleOver(now = Date.now()): boolean {
    const from = Math.max(this.lastActiveAt, this.lastRecitedAt, this.praying ? 0 : this.hiddenAt);
    return now - from > this.idleLimit();
  }

  /** He used the session since it started: a voiced frame of his reached it, or he typed or tapped a request (an
   *  auto-started session on a page put away at once has neither: App ends it). */
  heardVoice(): boolean {
    return this.voiceEver || this.typedAt > 0 || this.lastAskedAt > 0;
  }

  /** The mic's frames stopped for `gap` ms and are back: the page slept (SLEPT_MS). */
  private woke(gap: number) {
    const s = Math.round(gap / 1000);
    this.ev.onEvent(`woke after ${s}s`);
    if (this.stopped || !this.everUp || this.switching) return;
    if (this.reconnecting) return void this.napEnd?.();
    this.dropSocket();
    void this.reconnect(`the page slept ${s}s`);
  }

  /** The connection is given up from this side (taken as dead): its socket is closed and no longer listened to. */
  private dropSocket() {
    const old = this.ws;
    this.ws = null;
    this.ready = false;
    if (old) detach(old);
  }

  /** Every mic frame, 100 ms apart while the page runs: the one clock a hidden page does not slow down. It ends the
   *  reconnect's wait on time, and restarts a reconnect when the session is left with no connection and nothing trying
   *  (no path is known to leave it so: this is the net under them, a silent hold of the mic being the worst failure).
   *  Returns the time since the frame before. */
  private pulse(now: number): number {
    const gap = this.lastMicAt ? now - this.lastMicAt : 0;
    this.lastMicAt = now;
    if (this.stopped) return gap;
    if (this.napEnd && now >= this.napUntil) this.napEnd();
    const orphan = this.everUp && !this.ready && !this.reconnecting && !this.switching;
    if (!orphan) this.orphanAt = 0;
    else if (!this.orphanAt) this.orphanAt = now;
    else if (now - this.orphanAt >= ORPHAN_MS) {
      this.orphanAt = 0;
      this.dropSocket();
      void this.reconnect('not connected and nothing trying');
    }
    return gap;
  }

  private setPraying(on: boolean, note?: string) {
    if (this.praying === on) return;
    this.praying = on;
    if (on) endReading();
    this.ev.onPrayer(on);
    this.ev.onEvent(on ? 'prayer-on' : 'prayer-off');
    // leaving salat starts the 3 min idle clock afresh: the quiet recitation of a prayer often brings no transcript, so
    // the last recitation may be far behind, and the session ended the moment the model called prayer_mode off
    // (2026-11-04 06:08, 419 s, while he prayed 13 more minutes)
    this.lastActiveAt = Date.now();
    if (note) this.send({ realtimeInput: { text: note } });
  }

  // ── connection ─────────────────────────────────────────────────────────
  /** One connection attempt: true once the setup is complete; false when the session was stopped meanwhile or a newer
   *  attempt took over (this one then changed nothing: its caller must not take the session as connected). A failure
   *  has `refused` set when the token came (so the network works) but the Live service gave no setup — e.g. it
   *  no longer knows the resumption handle baked into the token. */
  private async connect(handover = false): Promise<boolean> {
    const seq = ++this.connectSeq;
    endReading(); // a reconnect or a handover: a reading under way is cut
    let ws: WebSocket | null = null;
    let up = false;
    let gotToken = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A half-dead network must not hang the session: no setup within CONNECT_MS (token, socket or setup) → failed.
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('تعذّر الاتصال بخدمة Gemini Live (لا جواب)')), handover ? HANDOVER_TRY_MS : CONNECT_MS);
    });
    // the prompt and tools of the session changed (mode, riwaya): a resumed context would keep the old ones (see SILENT_NOTE)
    if (this.promptStale && this.resumeHandle) {
      this.ev.onEvent(`new context: ${this.promptStale} (a resumed session keeps its first prompt and tools)`);
      this.resumeHandle = null;
    } else if (this.freshWhy && this.resumeHandle) {
      this.ev.onEvent(`new context: ${this.freshWhy}`);
      this.resumeHandle = null;
    }
    const fresh = !this.resumeHandle;
    try {
      const { token, model } = await Promise.race([this.deps.getToken(this.resumeHandle, this.deps.mushaf.key), timeout]);
      if (this.stopped || seq !== this.connectSeq) return false; // ended meanwhile: no new socket
      gotToken = true;
      await Promise.race([
        new Promise<void>((resolve, reject) => {
          const sock = new WebSocket(WS_BASE + 'BidiGenerateContentConstrained?access_token=' + encodeURIComponent(token));
          ws = sock;
          if (this.ws && this.ws !== sock) detach(this.ws); // an older attempt's socket
          sock.binaryType = 'arraybuffer';
          this.ws = sock;
          let opened = false;
          let errored = false;
          // The whole setup (prompt, tools, manual turns, transcription, resumption) is locked into the token.
          sock.onopen = () => {
            opened = true;
            this.send({ setup: { model } });
          };
          sock.onmessage = (e) => {
            if (this.ws !== sock) return;
            const msg = JSON.parse(typeof e.data === 'string' ? e.data : new TextDecoder().decode(e.data));
            if (msg.setupComplete !== undefined && !up) {
              up = true;
              this.ready = true;
              this.connectedAt = Date.now();
              this.cutsSinceAlive = 0; // (the deaf check's count is this connection's own, as its clock: see DEAD_CUTS)
              this.switching = false; // so that reopen() below opens the new connection's turn
              const first = !this.everUp;
              this.everUp = true;
              // the second ear listens from the session's first second: warmed only once a place was open, it had no whole
              // reading of the stretches he began with, and a «أعِد» on them could not be checked (12-05 03:21, 20 s: the
              // false «أعِد» on «أنزله بعلمه والملائكة», the ear connected at the open_mushaf of 11 s, W6)
              if (first) this.deps.ear?.warm?.();
              if (!first) this.deps.ear?.revive?.(); // (the second ear gave up in the same outage: it tries again now)
              if (fresh) {
                this.deafProbe = null; // (a new context is no resumed one on trial)
                if (!first) this.refMissing = true; // a new context has no mushaf text until a note or open_mushaf gives it
                this.promptStale = '';
                this.freshWhy = '';
                this.muteAge = null;
                this.muteCuts = 0; // (the mute teacher's count starts again with the new context)
                this.muteSince = 0;
                this.muteMark = null;
                this.lastCall = { key: '', at: 0 };
              }
              this.ev.onState('listening');
              // Open the first stretch (or resume after a reconnect, flushing what was held).
              this.closing = true;
              this.noteTurnUntil = 0; // (a note's turn, if one was waiting, went with the old connection)
              this.gen = null; // (…and so did the generation in progress, its turnComplete never to come)
              this.quietCut = false; // (and the last cut: nothing on this connection answers it)
              this.reopen();
              // after a drop (the context may lack the last moments), or a handover into a new context: where we are
              if (!first && (!handover || fresh)) this.afterReconnect(handover && fresh);
              resolve();
              return;
            }
            const t0 = Date.now();
            this.handle(msg);
            this.slowStep(t0, msg);
          };
          sock.onerror = () => {
            errored = true; // the close that follows says why
          };
          sock.onclose = (e) => {
            if (this.ws !== sock) return;
            this.ready = false;
            if (!up) {
              const why = e.reason || (errored && !opened ? 'تعذّر الاتصال بخدمة Gemini Live' : `انقطع الاتصال (${e.code})`);
              reject(new Error(why));
              return;
            }
            if (!this.stopped) this.reconnect(e.reason || `code ${e.code}`);
          };
        }),
        timeout,
      ]);
      return !this.stopped;
    } catch (err) {
      if (ws && !up) detach(ws);
      if (this.stopped || seq !== this.connectSeq) return false; // «إنهاء» meanwhile, or a newer attempt took over
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), { refused: gotToken });
    } finally {
      clearTimeout(timer);
    }
  }

  private async reconnect(why: string) {
    if (this.stopped || this.reconnecting) return;
    this.reconnecting = true;
    try {
      await this.reconnectLoop(why);
    } finally {
      this.reconnecting = false;
    }
  }

  /** At a cut: the teacher that hears him and never answers (MUTE_CUTS). A stretch counts when words came back since the
   *  cut before (the words of a stretch come just after its cut: one stretch late, which changes nothing to a count of
   *  twenty). Not in salat (the prayer's own rules for silence). And only once a stretch the tracker took for a likely
   *  slip (muteSlip) went without an answer: on right recitation the model often answers nothing for minutes, rightly
   *  (RV 12-15 #1). When it is due, the next reopen hands over (handoverDue at once) into a new context: the place and
   *  its text go with it, as after a mode switch. */
  private muteCheck(now: number) {
    const words = this.heard > this.muteHeard;
    this.muteHeard = this.heard;
    if (!words || this.praying) return;
    const t = this.tracker;
    if (!this.muteSince || !this.muteMark || this.muteMark.of !== t.ayat) {
      if (!this.muteSince) this.muteSince = now;
      this.muteMark = { m: t.mark(), of: t.ayat };
      this.mutePrevTrail = this.muteMark.m.trail;
    }
    const prev = this.mutePrevTrail;
    this.mutePrevTrail = t.mark().trail;
    if (++this.muteCuts < MUTE_CUTS || now - this.muteSince < MUTE_MS || this.freshWhy || this.promptStale) return;
    // (computed only past the count and the time: nothing on an ordinary cut)
    if (this.gen || !this.muteSlip(prev)) return;
    if (this.muteFresh >= MUTE_TRIES) {
      if (this.muteFresh++ === MUTE_TRIES) this.ev.onEvent(`no generation in ${MUTE_TRIES} new contexts: not the context, no more of them`);
      return;
    }
    this.muteFresh++;
    this.freshWhy = `no generation for ${this.muteCuts} stretches of his words in ${Math.round((now - this.muteSince) / 1000)}s, a likely slip unanswered`;
    this.ev.onEvent(this.freshWhy + ': a new context at the next quiet moment');
    this.muteCuts = 0;
    this.muteSince = now;
    this.muteMark = { m: t.mark(), of: t.ayat };
    this.mutePrevTrail = this.muteMark.m.trail;
    if (this.connectedAt) {
      const set = Math.min(this.connectedAt, now - HANDOVER_ANY_MS); // handoverDue at the next reopen
      this.muteAge = { was: this.connectedAt, set };
      this.connectedAt = set;
    }
  }

  /** Since the mute run began, up to the words of the stretch cut before this one (its answer was due by now and none
   *  came): a likely slip the tracker saw and he did not put right himself: two or more words of the mushaf side by side
   *  passed over or said wrong, or two words each said in place of the mushaf's, not read again since; or a farsh word
   *  in its Hafs form. A word passed over now and then is the transcription's usual kind (a word dropped at a cut) and
   *  is not enough. On his saved sessions (FK 12-15, a line-level replay) this arms 12-08 10:23 ~3 min into its silence
   *  (1870 s), and no longer arms 12-12 13:44 (4 min of Ghafir read right). */
  private muteSlip(upTo: number): boolean {
    const mk = this.muteMark;
    if (!mk || mk.of !== this.tracker.ayat) return false;
    const r = this.tracker.since(mk.m, upTo);
    return r.run >= 2 || r.wrong >= 2 || this.tracker.hafs > (mk.m.hafs ?? 0);
  }

  /** A resumed connection on trial (PROBE_VOICE_MS): the words it writes, and his voice whose turn has ended. */
  private probe(sc: any) {
    const p = this.deafProbe!;
    const t: string = sc?.inputTranscription?.text ?? '';
    p.words += t.split(/\s+/).filter((w) => /\p{L}/u.test(w)).length;
    if (sc?.generationComplete || sc?.turnComplete) {
      p.due += p.sent;
      p.sent = 0;
    }
    if (p.words < PROBE_WORDS) return;
    this.deafProbe = null;
    this.deadDrops = 0;
    this.ev.onEvent(`resumed connection hears: ${p.words} words`);
  }

  /** The handover muteCheck asked for is not wanted after all: he was answered before it came (RV 12-15 #1a). */
  private muteAnswered() {
    if (!this.freshWhy || !this.muteAge) return;
    this.freshWhy = '';
    if (this.connectedAt === this.muteAge.set) this.connectedAt = this.muteAge.was; // (a reconnect meanwhile set its own)
    this.muteAge = null;
    this.ev.onEvent('answered: no new context after all');
  }

  /** Time to hand over (see the header): the connection is old enough, the model has answered (or it is late
   *  enough not to wait for that), and no tool is running. */
  private handoverDue(): boolean {
    const age = Date.now() - this.connectedAt;
    return this.ready && !this.switching && !this.reconnecting && !this.stopped && this.connectedAt > 0 &&
      age >= HANDOVER_MS && (this.answered || age >= HANDOVER_ANY_MS) && !this.toolPending;
  }

  /** Close the connection before Google cuts it and resume the session on a new one (the mic is held meanwhile). */
  private async handOver(forced: boolean) {
    this.switching = true;
    const t0 = Date.now();
    this.ev.onEvent(`handover after ${Math.round((t0 - this.connectedAt) / 1000)}s${forced ? ' (forced)' : ''}${this.resumeHandle ? '' : ', no handle'}`);
    const old = this.ws;
    this.ws = null;
    this.ready = false;
    if (old) detach(old);
    let why = '';
    for (let i = 1; !this.stopped && Date.now() - t0 < HANDOVER_BUDGET_MS; i++) {
      try {
        if (await this.connect(true)) this.ev.onEvent(`handover done in ${((Date.now() - t0) / 1000).toFixed(1)}s${i > 1 ? ` (try ${i})` : ''}`);
        else this.switching = false; // stopped, or a reconnect's attempt took over (it owns the session now): no handover left
        return;
      } catch (err) {
        why = err instanceof Error ? err.message : String(err);
        this.ev.onEvent(`handover try ${i} failed: ${why}`);
        if (!STILL_CONNECTED.test(why)) break;
        await new Promise((r) => setTimeout(r, 400));
      }
    }
    this.switching = false;
    if (!this.stopped) this.reconnect('handover failed: ' + why);
  }

  /** The connection is gone: tries until one is up, or the session is ended and says so. It leaves in no other way
   *  (on 11-10 12:41 it waited ten minutes for a hidden page to be shown, without a try, a word on the screen or an
   *  event; he recited on, held). Shown: the tries of one minute (1, 2, 4, 8, 8… s apart, 15 s each). Hidden: the same,
   *  then one every HIDDEN_RETRY_MS up to HIDDEN_MAX_MS; shown again: at once, with the minute anew. */
  private async reconnectLoop(why: string) {
    const began = Date.now();
    let t0 = began; // this round's budget; it starts again when the page is shown
    let tries = 0;
    let told = false;
    const lost = () => {
      if (told || this.stopped || this.ready || Date.now() - began < LOST_MS) return;
      told = true;
      this.ev.onState('lost', why);
    };
    const lostTimer = setTimeout(lost, LOST_MS);
    const end = (detail: string, how: string) => {
      clearTimeout(lostTimer);
      this.ev.onEvent(`reconnect: gave up ${how}`);
      this.endedAway();
      this.stop();
      this.ev.onState('closed', detail);
    };
    try {
      this.ev.onEvent('reconnect: ' + why);
      if (QUOTA.test(why)) return end(QUOTA_MSG, '(quota)');
      // A service that accepts the connection and drops it again at once must not be retried for ever.
      this.drops = [...this.drops.filter((t) => t0 - t < DROPS_WINDOW_MS), t0];
      if (this.drops.length > MAX_DROPS) {
        this.ev.onEvent(`reconnect: ${this.drops.length} drops in ${DROPS_WINDOW_MS / 60000} min, giving up`);
        return end(DROPS_MSG, '(too many drops)');
      }
      this.ev.onState('reconnecting', why);
      this.connectionLost();
      let wait = this.drops.length > 1 ? 1000 * 2 ** (this.drops.length - 2) : 0; // dropped again soon: wait first
      let refused = 0;
      let stillRefused = 0; // tries refused as «already connected» (STILL_TRIES_CLEAN)
      let soon = false; // the handle was just dropped for «already connected»: the new context needs no wait
      let quota = false; // the last try was refused for the quota (a limit on tries in a short time, or the day's)
      let slow = false; // hidden and the quick tries spent
      let i = 0;
      // the page came back: what failed while it was hidden (a phone's hidden page has no network) says nothing of now
      const anew = () => {
        if (this.shownAt <= t0) return false;
        this.ev.onEvent('reconnect: page shown again, trying anew');
        t0 = Date.now();
        i = 0;
        slow = false;
        return true;
      };
      let slept = false; // the try before ran past its own limit (CONNECT_MS): the page slept inside it
      for (;;) {
        const napAt = Date.now();
        if (wait) await this.nap(wait);
        if (this.stopped || this.ready) return; // (ready: another attempt brought it up; none is known to)
        // The page slept through its tries (a phone's frozen page: no timer runs) for longer than a hidden page is given
        // at all: the session is over, as it would have been had the timers run. It is not picked up hours later with
        // the mic open again unasked (2026-11-20 21:33: lost at 52 s on 3G, hidden at 82 s, frozen at 122 s; shown again
        // 3 h 6 min later, it reconnected into a new context and listened, his voice of the outage's first seconds
        // counting as recitation for the idle rule).
        // Measured on the nap and on the try, each against its own length. Measured from before the try to after the
        // nap, a try that ran to its own timeout on a bad network was a «sleep» by itself (15 s and the timers' few
        // milliseconds), and a session awake past the ten minutes ended on it: hidden 9.5 min in a pocket, taken out,
        // and the first slow try on 3G was the last (the second review of 11-21, S5).
        const since = Date.now() - began;
        if ((slept || Date.now() - napAt > wait + SLEPT_MS) && since >= HIDDEN_MAX_MS) return end(LOST_MSG(since, this.outageVoice >= UNHEARD_VOICE_MS), `after ${Math.round(since / 1000)}s, ${tries} tries, the page asleep past the limit`);
        // A session the idle rule would end on the new connection's first frame (nothing said or recited for longer than
        // it allows, the outage silent: see the reconnected branch) is ended now, without a connection opened for it:
        // a phone back after 14 min to 3.6 h reconnected, three times into a new context, only to end (11-19 21:53,
        // 11-24 20:00, 11-25 22:40, 11-27 15:50). A page just shown again has its clock started anew (visibilityChanged).
        if (this.idleOver() && this.outageVoice < UNHEARD_VOICE_MS) {
          clearTimeout(lostTimer);
          this.ev.onEvent(`reconnect: not tried, nothing said for ${Math.round((Date.now() - Math.max(this.lastActiveAt, this.lastRecitedAt)) / 1000)}s`);
          this.endedAway();
          this.stop();
          this.ev.onState('closed', IDLE_MSG);
          return;
        }
        anew();
        i++;
        tries++;
        const triedAt = Date.now();
        const handle = this.resumeHandle;
        const hid = pageHidden();
        try {
          if (await this.connect()) {
            // what he recited meanwhile: the last HELD_FRAMES are sent now; the frames before them were dropped
            const lostS = this.heldLost / 10;
            const unsent = lostS ? `; ${lostS.toFixed(1)}s of the mic before the last ${HELD_FRAMES / 10}s not sent (${(this.heldLostVoiced / 10).toFixed(1)}s of voice)` : '';
            this.ev.onEvent(`reconnected (${handle ? 'with resume handle' : 'new context'}) in ${((Date.now() - began) / 1000).toFixed(1)}s${unsent}`);
            this.lostAt = Date.now(); // a jump over what was lost is doubted from now (LOSS_DOUBT_MS), not from the drop
            // He recited while it was down: none of it has come back as words yet, so the idle rule (no recitation for
            // 3 min) would end the session on the first frame after an outage that long. Its clock starts again; an
            // outage he was silent in is left to it (a phone back after an hour ends as idle, as before).
            if (this.outageVoice >= UNHEARD_VOICE_MS) this.lastActiveAt = Date.now();
            this.heldLost = this.heldLostVoiced = 0;
            return;
          }
          if (this.stopped) return;
          this.ev.onEvent(`reconnect try ${i}: overtaken by another attempt`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.ev.onEvent(`reconnect try ${i} failed${hid ? ' (page hidden)' : ''}: ${msg}`);
          // «You exceeded your current quota» on a try is also Google's limit on connections opened in a short time,
          // gone ~20 s later: the one quota end in the saved sessions (12-12 13:43, after four tries in 34 s) told him the
          // day's quota was spent, and his next session 32 s later ran 15 min; the R7 probe got it on the 6th setup in
          // 16 s, and a setup went through again 20 s later. So it is tried again, after a longer wait, and said only
          // if the tries run out on it.
          quota = QUOTA.test(msg) || msg === QUOTA_MSG;
          // The token came but the resumed setup did not: the handle may be gone (expired, or lost with the server's
          // session). Twice (or said so): go on in a new context; afterReconnect() tells the model where we are.
          // «already connected»: the old connection is not yet released on Google's side, and may not be for a minute or
          // more: the handle is dropped soon (STILL_TRIES_CLEAN), and the new context tried at once
          const still = STILL_CONNECTED.test(msg) && ++stillRefused < (CLOSED_HERE.test(why) ? STILL_TRIES_CLEAN : 1);
          if (handle && (err as { refused?: boolean }).refused && !still && !quota && (STILL_CONNECTED.test(msg) || ++refused >= 2 || RESUME_GONE.test(msg))) {
            this.resumeHandle = null;
            this.ev.onEvent(`resumption refused: new context${STILL_CONNECTED.test(msg) ? ' (the old connection still held)' : ''}`);
            if (STILL_CONNECTED.test(msg)) soon = true;
          }
        }
        slept = Date.now() - triedAt > CONNECT_MS + SLEPT_MS;
        if (this.stopped) return;
        lost(); // (its timer may be late on a hidden page)
        if (anew()) {
          wait = 0;
          continue;
        }
        const now = Date.now();
        const hidden = pageHidden();
        const how = `after ${Math.round((now - began) / 1000)}s, ${tries} tries${hidden ? ', the page hidden' : ''}`;
        if (now - t0 >= (hidden ? HIDDEN_MAX_MS : RECONNECT_MS)) return quota ? end(QUOTA_MSG, `(quota) ${how}`) : end(LOST_MSG(now - began, this.outageVoice >= UNHEARD_VOICE_MS), how);
        if (hidden && !slow && now - t0 >= RECONNECT_MS) {
          slow = true;
          this.ev.onEvent(`reconnect: the page is hidden, one try every ${HIDDEN_RETRY_MS / 1000}s until it is shown`);
        }
        wait = soon ? 250 : slow && hidden ? HIDDEN_RETRY_MS : Math.min(8000, 1000 * 2 ** (i - 1));
        if (quota) wait = Math.max(wait, QUOTA_RETRY_MS);
        soon = quota = false;
        if (hidden) wait = Math.max(500, Math.min(wait, t0 + HIDDEN_MAX_MS - now)); // the last one falls on the limit
      }
    } finally {
      clearTimeout(lostTimer);
    }
  }

  /** The reconnect's wait between two tries: over when its time is up, when the page is shown again (recheck: try now)
   *  and when the session stops. The mic's frames end it too (pulse): a hidden page's timers may run late. */
  private nap(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this.napEnd === done) this.napEnd = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.napUntil = Date.now() + ms;
      this.napEnd = done;
    });
  }

  /** The connection is gone, and with it whatever the model was in the middle of: nothing of that turn may leak
   *  into the next connection (a muted remark would mute its first answer, a tool's wait would keep it closed). */
  private connectionLost() {
    this.lostAt = Date.now();
    if (this.lapseHold) { // (RV16b F3; armed again: the stop gets its fath on the new connection, F1)
      clearTimeout(this.lapseTimer);
      this.lapseHold = null;
      this.lapseSent = false;
    }
    this.connEpoch++; // a tool still running answers the old connection (see onTools)
    clearTimeout(this.idleTimer);
    clearTimeout(this.hardTimer);
    const said = cleanSpoken(this.teacher);
    if (said && this.voiced) this.teacherSaid(said); // what was heard of the cut answer
    this.refath = this.fathPending && !this.voiced; // asked, not heard: asked again if the reciter still waits
    this.silentAtDrop = this.seg.silentMs;
    this.droppedAt = Date.now();
    this.teacher = '';
    this.voiced = this.muted = this.genHadAudio = false;
    this.pending = [];
    this.fathPending = this.afterTool = this.toolPending = false;
    this.earDrop();
    this.lastCall = { key: '', at: 0 }; // a call on the next connection is never a repeat of one made on this
    this.stretchMark = this.lastCut = this.stretchFrom = this.judgedTo = null;
    // (the new connection's first stretch begins at his place as it is now: with no mark at all, no guard that reads
    // the trail had anything to say at its first cut, nor the second ear: 11-27 20:57, 44 s, «أعِد» on «» played 2 s
    // after the reconnect while he began 31:27 again, right; J4 A)
    if (this.tracker.ayat.length) this.lastCut = this.tracker.mark();
    this.loudCarry = this.unwritten() ?? 0;
    this.cuts = [];
    this.finishYou();
    this.closing = true; // hold the mic audio until the new connection is up
    this.heldLost = this.heldLostVoiced = this.outageVoice = 0; // what is dropped from here on is this outage's
  }

  /** The new connection's turn is open (activityStart, then the held audio). Its context may be new (no handle,
   *  or one refused) or may lack the last moments, and nothing says which: tell the model where we are. */
  private afterReconnect(handedOver = false) {
    const note = this.contextNote(handedOver);
    if (this.closing) {
      // a text outside a turn would be answered: the note waits for the next turn (it was dropped, and a new context then
      // judged with no place and no mushaf text; N4 2026-11-10)
      this.noteOnReopen = [this.noteOnReopen, note, ...this.afterDrop].filter(Boolean).join('\n');
      this.afterDrop = [];
      this.ev.onEvent('reconnect: turn not open, context note at the next turn');
      return;
    }
    if (note) this.send({ realtimeInput: { text: note } });
    for (const n of this.afterDrop) this.send({ realtimeInput: { text: n } });
    this.afterDrop = [];
    // the fath asked for before the drop was never heard, and the reciter has been silent since: ask again
    const stillWaiting = this.seg.silentMs >= this.silentAtDrop + (Date.now() - this.droppedAt) - 500;
    if (this.refath && stillWaiting && this.tracker.nextPhrase()) this.askFath('انقطع الاتصال قبل أن تفتح عليه');
    this.refath = false;
  }

  /** What a new context needs to go on from here: salat, the open exam question, or the place and its text. */
  private contextNote(handedOver = false): string {
    const m = this.deps.mushaf;
    const short = riwayaOf(m.key).short;
    const parts: string[] = [];
    if (this.praying) parts.push('هو في الصلاة الآن: طبّق قواعد الصلاة.');
    // (after a «أعد»: the ayah he has to go back to, the one the next words are from)
    const at = this.tracker.resumeAt()?.ayah ?? this.tracker.current();
    if (this.exam?.asked) parts.push(`سؤال الاختبار المفتوح، ينتظر جوابه: ${this.exam.asked}`);
    else if (at) {
      const name = m.surahs.find((x) => x.no === at.s)?.name_ar ?? '';
      const i = this.tracker.ayat.indexOf(at);
      const ref = formatReference(this.tracker.ayat.slice(Math.max(0, i - 1), i + 20), m.surahs, m.diffs, short);
      this.refUntil = Math.min(i + 19, this.tracker.ayat.length - 1);
      const next = this.tracker.at() > 0 ? `، والكلمات التالية: «${this.tracker.nextPhrase()}»` : '';
      parts.push(`${this.reciting ? 'يقرأ الآن في' : 'آخر موضع فُتح'}: سورة ${name}، الآية ${at.a} بعدّ ${short}${next}. هذا نصّه المرجعي فاحكم به:\n${ref}`);
    }
    // a handover into a new context (the mode or the riwaya changed) is not a drop, and that context has none of the talk so far
    if (handedOver) return `(ملاحظة آلية من التطبيق: هذا اتصال جديد بالجلسة نفسها، بتعليماتها الجديدة؛ ما مضى منها عند session_review. تابع من حيث كنّا، ولا تقل شيئاً بسبب هذه الملاحظة.${parts.length ? ' ' + parts.join(' ') : ''})`;
    // a long outage: he recited on, and all but the last HELD_FRAMES never reaches the teacher, whose place above is
    // where it last heard him (not said for a few seconds of voice: the transcription loses that much anyway)
    const unheard = Math.round(this.heldLostVoiced / 10);
    const span = unheard <= 10 ? `${unheard} ثوانٍ` : unheard < 90 ? `${unheard} ثانية` : minutesAr(unheard * 1000);
    if (unheard >= 5 && parts.length) parts.push(`طال الانقطاع، وقرأ القارئ في أثنائه نحو ${span} لم تصلك، فهو الآن أبعد من هذا الموضع: لا تعدّ ما لم يصلك متروكاً، واتبعه من حيث تسمعه.`);
    if (!parts.length) return '';
    return `(ملاحظة آلية من التطبيق: انقطع الاتصال ثم عاد. تابع من حيث كنّا، ولا تقل شيئاً بسبب هذه الملاحظة. ${parts.join(' ')})`;
  }

  private send(obj: unknown) {
    // ے is how the KFGQPC Warsh/Qaloon fonts write a final ya (فِے = فِي, ~3000 words): the model does not read it as
    // one, and spoke «شُرَكَآءِے» (41:46) as «شركاؤو». The screen keeps the mushaf's own letter.
    const text = (obj as { realtimeInput?: { text?: string } })?.realtimeInput?.text;
    // a note that may be answered opens the «asked» window; one that wants no reply does not (see SILENT_NOTE)
    if (text && !SILENT_NOTE.test(text)) this.noteAt = Date.now();
    if ((obj as { realtimeInput?: { activityEnd?: unknown } })?.realtimeInput?.activityEnd) {
      this.turnNo++;
      this.endAt = Date.now();
      this.quietCut = true;
    } else if ((obj as { realtimeInput?: { activityStart?: unknown } })?.realtimeInput?.activityStart) this.startAt = Date.now();
    else if (!(obj as { realtimeInput?: { audio?: unknown } })?.realtimeInput?.audio) this.quietCut = false; // (a note, a tool's answer…)
    const s = JSON.stringify(obj);
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(s.includes('ے') ? s.replaceAll('ے', 'ي') : s);
      if (this.refMissing && s.includes(`REFERENCE TEXT (KFGQPC، رواية ${riwayaOf(this.deps.mushaf.key).short})`)) this.refMissing = false;
    }
  }

  // ── mic & turns ────────────────────────────────────────────────────────
  /** In salat, with SALAT_GAIN.on (off by default, N5), the stream to Gemini is raised: a gain that brings his voiced
   *  frames to −20 dBFS, at most ×8, lowered at once on a loud frame so nothing clips. Outside salat a voice that stays quiet is raised
   *  (quiet.ts) only when QUIET.raise says so (by default it is measured and named, not raised). The recording (recorder.ts) keeps what the mic heard. */
  private raise(f32: Float32Array): number {
    if (!this.praying) {
      this.salatGain = 1;
      this.salatRms = 0;
      // outside salat a quiet voice is raised too (quiet.ts), never while something plays (its echo)
      const ctx = this.outCtx;
      const end = Math.max(this.playEnd, this.wordEnd);
      const audible = !!(this.mushafAudio || this.fathClip || this.myVoice) || (!!ctx && end > 0 && ctx.currentTime < end + 0.5);
      // Live, a raised stream made Google write less, not more, whether Gemini heard it or only the segmenter (N5
      // report): by default (QUIET.raise 'none') the stage measures and names a quiet voice, and raises nothing.
      const toGemini = QUIET.raise === 'gemini';
      const lifted = toGemini ? f32 : f32.slice();
      const flip = this.quiet.process(lifted, audible);
      this.lifted = QUIET.raise === 'segmenter' ? lifted : null;
      const would = `×${Math.min(QUIET.max, QUIET.target / this.quiet.level).toFixed(1)}`;
      if (flip === 'on') this.ev.onEvent(`quiet voice: ${QUIET.raise === 'none' ? `level ${this.quiet.level.toFixed(3)}, not raised (would be ${would})` : `gain ${would} (level ${this.quiet.level.toFixed(3)})`}`);
      if (flip === 'off') this.ev.onEvent(`quiet voice: off (level ${this.quiet.level.toFixed(3)})`);
      return this.quiet.on && QUIET.raise !== 'none' ? this.quiet.gain : 1;
    }
    this.quiet.skip();
    this.lifted = null;
    if (!SALAT_GAIN.on) return 1;
    let sum = 0;
    let peak = 0;
    for (let i = 0; i < f32.length; i++) {
      const v = Math.abs(f32[i]);
      sum += v * v;
      if (v > peak) peak = v;
    }
    const rms = Math.sqrt(sum / Math.max(1, f32.length));
    if (rms > 0.006) this.salatRms = this.salatRms ? this.salatRms * 0.9 + rms * 0.1 : rms; // his voice, not the room
    const want = this.salatRms ? Math.min(SALAT_GAIN.max, Math.max(1, SALAT_GAIN.target / this.salatRms)) : 1;
    this.salatGain = want < this.salatGain ? want : this.salatGain * 0.8 + want * 0.2; // down at once, up slowly
    const g = Math.min(this.salatGain, peak > 0 ? 0.95 / peak : this.salatGain);
    if (g !== 1) for (let i = 0; i < f32.length; i++) f32[i] *= g;
    return g;
  }

  private record(pcm: Int16Array) {
    const n = this.tape.length;
    const p = this.tapePos % n;
    const first = Math.min(pcm.length, n - p);
    this.tape.set(pcm.subarray(0, first), p);
    if (first < pcm.length) this.tape.set(pcm.subarray(first), 0);
    this.tapePos += pcm.length;
  }

  /** A generation is done (a reply, or silence that accepted the stretch): what it was about is the audio from the first
   *  stretch since the generation before, up to the last cut. */
  private markJudged() {
    if (this.voiceFrom !== null && this.lastCutPos > this.voiceFrom) {
      // recitation: most words heard followed (none written: as the session was going); talk at its end is left out
      const recited = this.heardWords ? this.judgedFollowed > 0 && this.judgedFollowed * 2 >= this.heardWords : this.reciting;
      const tail = recited && this.talkAfter >= 2 && this.followedPos > this.voiceFrom && this.followedPos < this.lastCutPos;
      const to = tail ? this.followedPos : this.lastCutPos;
      this.judgedAudio = { from: Math.max(this.voiceFrom, to - JUDGED_MAX_S * 16000), to, recited };
      if (recited) this.recitedAudio = { from: this.judgedAudio.from, to, at: Date.now() };
    }
    this.voiceFrom = null;
    this.judgedFollowed = this.talkAfter = 0;
  }

  /** Plays him the audio the last reply was about; the seconds played, 0 when there is none (or it left the ring). */
  /** His «أعد» alone: what he heard last is played again, as it was heard (the teacher's audio, the recorded word, the
   *  fath's clip, the ayat from the recorded mushaf), and the model is told and kept silent. Not in salat, nor on the
   *  echo of what just played (the word coming back through the mic would ask for itself again), nor twice in 5 s. */
  private repeatHeard(): void {
    const h = this.heardLast, ctx = this.outCtx;
    if (this.praying || !h || !ctx || Date.now() - h.at > REPEAT_WITHIN_MS) {
      this.ev.onEvent(`his «أعد»: nothing heard lately to play again`);
      return;
    }
    const end = Math.max(this.playEnd, this.wordEnd);
    const sounding = (end > 0 && ctx.currentTime < end + 0.8) || this.fathClip || !!this.mushafAudio;
    if (sounding || Date.now() - this.repeatAt < 5000) {
      this.ev.onEvent(`his «أعد» while it still sounds: not played again`);
      return;
    }
    this.repeatAt = Date.now();
    this.ev.onEvent(`his «أعد»: ${h.kind} played again`);
    if (h.kind === 'word') this.sayWord(h.w);
    else if (h.kind === 'teacher') {
      let at = ctx.currentTime;
      for (const b of h.bufs) {
        const src = ctx.createBufferSource();
        src.buffer = b;
        const g = ctx.createGain();
        g.gain.value = this.voiceScale;
        src.connect(g).connect(ctx.destination);
        src.start(at);
        at += b.duration;
      }
      this.playEnd = at;
    } else if (h.kind === 'fath') {
      this.fathClip = true;
      this.over = null; // (FATH_OVER) a new clip: its own frames
      this.fath.play(h.span, VOICE_GAIN).catch(() => {}).finally(() => {
        this.fathClip = false;
        this.fathClipEnd = Date.now();
      });
      this.ev.onTeacher(h.words, h.words);
    } else {
      this.playAyat(h.s, h.from, h.to).catch((e) => this.ev.onEvent('his «أعد»: the ayat not played: ' + String(e).slice(0, 80)));
      return; // (playAyat tells the model itself)
    }
    this.send({ realtimeInput: { text: '(ملاحظة آلية من التطبيق: قال القارئ «أعد»، أي أعِد عليه ما سمعه الآن، فأعاده التطبيق. لا تقل شيئاً، واسمعه.)' } });
  }

  private playMyVoice(what: string): number {
    const ctx = this.outCtx;
    // what was last judged when it was recitation; after talk, the recitation a recent «أعد» was about, else the last
    // recitation judged (never the talk: nothing to play when none is left on the tape)
    const r = this.redoAudio && Date.now() - this.redoAudio.at < REDO_REPLAY_MS ? this.redoAudio : null;
    const j = this.judgedAudio?.recited ? this.judgedAudio : r ?? this.recitedAudio;
    if (!ctx || !j || j.to <= j.from || this.tapePos - j.from > this.tape.length || this.praying) {
      this.ev.onEvent(`my voice: nothing to play (${what})`);
      return 0;
    }
    this.stopMushaf(false, 'his own recording played');
    const len = j.to - j.from;
    const buf = ctx.createBuffer(1, len, 16000);
    const ch = buf.getChannelData(0);
    const n = this.tape.length;
    for (let i = 0; i < len; i++) ch[i] = this.tape[(j.from + i) % n] / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const g = ctx.createGain();
    g.gain.value = VOICE_GAIN * this.voiceScale;
    src.connect(g).connect(ctx.destination);
    this.myVoice = src;
    // (the ayat of his last run and of his place: a word of them heard as the stop word would stop it, holdsStopWord)
    const q = this.deps.mushaf.quran, L = this.lastRead;
    const near = [...(L ? q.filter((x) => x.s === L.s && x.a >= L.from && x.a <= L.to) : []), ...(this.tracker.current() ? [this.tracker.current()!] : [])];
    if (typeof this.deps.getListenToken === 'function' && !holdsStopWord(near))
      this.voiceListener = new StopListener(this.deps.getListenToken, (said) => this.stoppedByWord(said), (what) => this.ev.onEvent(what), hushIn(near));
    this.ev.onMushafAudio('ما قلتَ');
    this.ev.onEvent(`my voice ${(len / 16000).toFixed(1)}s (${what})`);
    src.onended = () => {
      if (this.myVoice !== src) return;
      this.myVoice = null;
      this.voiceListener?.close();
      this.voiceListener = null;
      this.ev.onMushafAudio(null);
      this.lastActiveAt = Date.now();
    };
    src.start();
    return len / 16000;
  }

  stopMyVoice() {
    const src = this.myVoice;
    if (!src) return;
    this.myVoice = null;
    this.voiceListener?.close();
    this.voiceListener = null;
    try {
      src.stop();
    } catch {
      /* already ended */
    }
    this.ev.onMushafAudio(null);
    this.lastActiveAt = Date.now();
  }

  /** A step that held the page this long (SLOW_STEP_MS) is said in the session's events, with what it was. */
  private slowStep(t0: number, msg?: any) {
    const ms = Date.now() - t0;
    if (ms < SLOW_STEP_MS || this.slowSteps >= SLOW_STEPS) return;
    this.slowSteps++;
    const sc = msg?.serverContent;
    const what = !msg ? 'mic frame' : sc?.outputTranscription ? `teacher «${String(sc.outputTranscription.text ?? '').trim().slice(0, 20)}»` : sc?.inputTranscription ? 'his words' : msg.toolCall ? 'tool call' : sc?.generationComplete || sc?.turnComplete ? 'answer end' : 'message';
    this.ev.onEvent(`slow step ${ms} ms: ${what}`);
  }

  private onMic(f32: Float32Array) {
    if (this.hiddenAt) {
      // (HIDDEN_LOST_MS) the platform mutes a hidden page's mic: pure zeros, not a quiet room (its floor is ~0.001)
      this.hiddenMic.frames++;
      let peak = 0;
      for (let i = 0; i < f32.length; i++) peak = Math.max(peak, Math.abs(f32[i]));
      if (peak < 1e-5) this.hiddenMic.zero++;
    }
    const gain = this.raise(f32);
    const pcm = new Int16Array(f32.length);
    for (let i = 0; i < f32.length; i++) pcm[i] = Math.max(-1, Math.min(1, f32[i])) * 0x7fff;
    const data = toBase64(new Uint8Array(pcm.buffer));
    const now = Date.now();
    const gap = this.pulse(now);
    if (this.holding) return;
    if (!this.myVoice) this.record(pcm);
    if (this.ready && this.idleOver(now)) {
      this.endedAway();
      this.stop();
      this.ev.onState('closed', IDLE_MSG);
      return;
    }
    // (after the idle rule: a page back from a sleep longer than it is ended as idle, not reconnected first)
    if (gap >= SLEPT_MS) this.woke(gap);
    this.seg.talking = !this.reciting;
    // Before anything was heard he may talk or recite: talk pauses, but a stretch is cut at its first 500 ms dip after
    // 6 s, not 20 (11-09 campaign: every cold start's first transcript came at ~20 s, isti'adha, basmala and ayat in one)
    this.seg.talkMaxMs = this.lastAliveAt || this.reciting ? 0 : FIRST_TALK_MS;
    // (SPEED.earlyCut: until he is placed, 6 s of his voice in a stretch, then his first breath ends it)
    this.seg.talkVoiceMs = SPEED.earlyCut && !this.everFollowed ? FIRST_VOICE_MS : 0;
    // A long answer is playing: its echo must not open or close a stretch. A short remark («أعد») is not concerned,
    // so recitation over it is judged at once.
    const deaf = this.longAnswer();
    // the tracker as the session starts: the first stretch is judged against it like every other (the guards had no
    // mark before the first cut, so a «أعد» on the first stretch was never checked)
    this.lastCut ??= this.tracker.mark();
    const lifted = this.lifted;
    const cut = this.seg.feed(lifted ? Int16Array.from(lifted, (v) => Math.max(-1, Math.min(1, v)) * 0x7fff) : pcm, 16000, deaf);
    this.ev.onLevel(this.seg.level);
    if (this.spoken && this.seg.level >= SPOKE_OVER_LEVEL) this.micLoud++;
    this.reportLink(now);
    this.micMax = Math.max(this.micMax, this.seg.level);
    if (++this.micFrames % 300 === 0) {
      this.ev.onEvent(`mic max=${this.micMax.toFixed(3)} ${gain > 1 ? `${this.lifted ? 'seg-' : ''}gain=×${gain.toFixed(1)} ` : ''}${this.ready ? '' : 'not-ready '}${this.closing ? 'held' : 'open'}${this.seg.ownLevel ? ` his=${this.seg.ownLevel.toFixed(3)} line=${Math.max(this.seg.line, this.seg.roomLine).toFixed(3)}` : ''}`);
      this.micMax = 0;
    }
    if ((this.sound.length || this.seg.speaking || deaf) && this.sound.length < LOUD.maxFrames) {
      this.sound.push(deaf ? Infinity : this.seg.level);
      this.soundVoiced.push(this.seg.speaking && !deaf);
    } else if (this.sound.length) this.sound[this.sound.length - 1] = Infinity; // (longer than what is kept: his to the end)
    if (this.seg.speaking && !deaf) {
      this.voiceEver = true;
      this.voiceSinceGen += 100;
      this.stretchVoiced += 100;
      if (this.seg.level >= DEAD_MIC) this.stretchLoud += 100;
      if (this.seg.level >= UNHEARD_HIS * this.seg.ownLevel) this.stretchHis += 100;
      // (thinFath) the stretch's last sound: what follows a pause inside it is measured alone, with the quiet before it
      if (!this.tail.voiced || this.quietRun >= FATH_PAUSE_MS) this.tail = { voiced: 0, level: 0, gap: this.quietRun };
      this.tail.voiced += 100;
      this.tail.level += this.seg.level;
      this.quietRun = 0;
      if (!this.stretchBegan) this.voiceBack(now);
      this.stretchBegan ||= now;
      this.voiceFrom ??= Math.max(0, this.tapePos - pcm.length - TAPE_BEFORE);
    } else this.quietRun += 100;
    if (!deaf && !this.seg.speaking && this.seg.level > Math.max(MURMUR_K * this.seg.noiseFloor, MURMUR_MIN)) this.murmurMs += 100;

    // Client-side barge-in for long answers only: a one-word «أعد» must play over the recitation.
    this.voicedRunMs = this.seg.speaking ? this.voicedRunMs + 100 : 0;
    if (!deaf && this.voicedRunMs >= 500 && this.outCtx && this.playEnd - this.outCtx.currentTime > 1) this.bargeIn();
    // Nothing but listening may keep the mic waiting: the reciter speaks while a lookup's answer is awaited → listen.
    if (this.closing && this.afterTool && !this.toolPending && !this.playing.length && this.voicedRunMs >= 600) {
      this.ev.onEvent('barge-in');
      this.afterTool = false;
      this.reopen();
    }
    // No quiet moment came since the handover was due: hand over now, mid-turn (what the model was saying is lost;
    // Google would cut the connection a little later anyway).
    if (this.handoverDue() && now - this.connectedAt >= HANDOVER_FORCE_MS) {
      clearTimeout(this.idleTimer);
      clearTimeout(this.hardTimer);
      const said = cleanSpoken(this.teacher);
      if (said && this.voiced) this.teacherSaid(said);
      this.teacher = '';
      this.voiced = this.muted = this.genHadAudio = this.fathPending = this.afterTool = false;
      this.pending = [];
      this.earDrop();
      this.finishYou();
      this.closing = true;
      this.handOver(true);
    }
    // The recorded mushaf is playing: its sound must not reach the teacher as recitation.
    if (this.mushafAudio) {
      this.stopListener?.feed(data, frameLevel(pcm));
      return;
    }
    // the recorded fath plays: its sound must not come back as recitation, but his own voice over it stops it (FATH_OVER)
    if (this.fathClip) {
      this.fathOver(data, frameLevel(pcm), this.seg.speaking && !deaf);
      return;
    }
    this.over = null;
    if (this.myVoice) {
      // his own recording plays: it must not come back as recitation; «حسبك» or «اسكت» stops it, as a recording of the
      // mushaf (11-21 23:26, s717: 30 s of his voice played over the fath he asked for, his «اسكت» heard by no one)
      this.voiceListener?.feed(data, frameLevel(pcm));
      return;
    }

    // the second ear hears what the teacher hears, held or sent, in the same stretches; not while the teacher's own link
    // is behind (its audio comes first)
    this.deps.ear?.feed(this.ready && (this.ws?.bufferedAmount ?? 0) > EAR_YIELD_BYTES ? null : data, this.seg.speaking && !deaf);
    if (!this.ready || this.closing) {
      this.held.push(data);
      this.heldVoiced.push(this.seg.speaking && !deaf);
      if (this.reconnecting && this.seg.speaking && !deaf) this.outageVoice += 100;
      if (this.held.length > HELD_FRAMES) {
        // an outage longer than what is held: the oldest frame goes (it stays in the owner's recording, recorder.ts);
        // counted, and named when the connection is back
        this.held.shift();
        this.heldLost++;
        if (this.heldVoiced.shift()) this.heldLostVoiced++;
      }
      // He stopped while the turn is closed: the cut is owed, or these words stay unwritten until he speaks again.
      // Not while the teacher plays: the voice heard then may be the echo.
      if (cut && !this.playing.length) this.cutOwed = true;
      return;
    }
    this.send({ realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data } } });
    if (this.seg.speaking) this.lapseSent = false;
    // In salat the reciter cannot ask for help: a long stop inside an ayah is the fath. Outside salat he asks («افتح»):
    // the 5 s fath on his own silence was dropped (user 2026-11-06, it came while he was thinking).
    // Not when the last stretch does not read at the tracker's place (a fath from there would be wrong words).
    if (!deaf && !this.noOwnFath && this.praying && !this.lapseSent && this.seg.silentMs >= LAPSE_MS &&
        this.tracker.midAyah() && this.tracker.leftInAyah() >= 2 && this.tracker.onTrack && now - this.lastRecitedAt < 15000) {
      if (!this.stretchVoiced && this.murmurMs < LAPSE_MURMUR_MS) {
        this.askFath('توقّف المصلي');
        return;
      }
      // his voice since the last cut is not written yet: cut now (below), and choose the fath once its words are back
      this.lapseSent = true;
      this.lapseHold = { at: now, words: false };
      this.ev.onEvent(`lapse: voice since the last cut (${this.stretchVoiced} ms, murmur ${this.murmurMs} ms): cut first`);
      clearTimeout(this.lapseTimer);
      this.lapseTimer = setTimeout(() => this.lapseDecide('timeout'), LAPSE_VERIFY_MS);
      this.cutOwed = true;
    }
    if (cut || (this.cutOwed && this.seg.silentMs >= DEFAULT_PAUSES.pauseMs)) {
      this.cutOwed = false;
      // the words that come back now are this stretch's: placed together, not with the one before. (Before the marks:
      // a last word of the stretch before that this cut settles as a word changed is that stretch's, not this one's)
      this.cutShort();
      this.tracker.cut();
      this.tracker.dip = !Number.isFinite(HEAD_DIP_MS); // (this cut's own: known when his voice is back, voiceBack)
      this.stretchMark = { ...this.tracker.mark(), reached: this.tracker.reached };
      this.stretchFrom = this.lastCut;
      this.lastCut = this.tracker.mark();
      this.cuts = [...this.cuts.slice(-9), { m: this.lastCut, at: now, began: this.stretchBegan || now, of: this.tracker.ayat, said: '', quiet: this.seg.silentMs, loud: loudSpan(this.sound, this.soundVoiced) }];
      [this.sound, this.soundVoiced] = [[], []];
      this.earCut();
      this.stretchBegan = 0;
      this.ev.onEvent(`cut lvl=${this.seg.level.toFixed(3)}`);
      this.lastCutPos = this.tapePos;
      // the stretch cut before this one: none of its words followed, its voice is unexplained (a skip there may be
      // words the transcription lost)
      if (!this.cutMatched) this.voiceUnmatched += this.cutVoiced;
      this.cutVoiced = this.stretchVoiced;
      this.cutTail = { voiced: this.tail.voiced, level: this.tail.voiced ? this.tail.level / (this.tail.voiced / 100) : 0, gap: this.tail.gap };
      this.tail = { voiced: 0, level: 0, gap: 0 };
      this.stretchVoiced = 0;
      const held = this.stretchLoud >= DEAD_HELD_MS; // (DEAD_HELD_MS)
      this.stretchLoud = 0;
      const his = this.stretchHis >= UNHEARD_HIS_MS; // (UNHEARD_HIS)
      this.stretchHis = 0;
      this.murmurMs = 0;
      this.cutMatched = false;
      this.cutWords = 0;
      this.cutCount++;
      this.muteCheck(now);
      if (his && ++this.cutsUnheard === UNHEARD_CUTS) this.ev.onEvent(`unheard: ${UNHEARD_CUTS} cuts, no word back (mic max=${this.micMax.toFixed(3)})`);
      // a connection that answers nothing at all, with his voice clearly there: dead on Google's side (2026-11-08 00:31:
      // five stretches, 50 s, no transcript, no generation, no close; the next session heard him at once)
      // (checked at every such cut from the third: a live connection ends a generation for every turn, even a silent one;
      // in talk pauses five cuts took 50 s, 11-08 23:00 replayed in the mushaf mode: 80 s of turn acks and nothing else)
      // (…each of those cuts made since it last answered, on this connection: see DEAD_CUTS. Its clock starts no earlier
      // than the connection: after an outage the last answer is as old as the outage, and the first stretch cut on the new
      // connection was called deaf in the second it came up — live on the 11-10 build: «reconnected … in 1.6s», then
      // «reconnect: no reply in 54s with voice»)
      // (only stretches that held his voice count: DEAD_HELD_MS; a resumed connection on trial: PROBE_VOICE_MS)
      const alive = Math.max(this.lastAliveAt || this.lastServerAt, this.connectedAt);
      if (held) this.cutsSinceAlive++;
      const p = this.deafProbe, can = !this.praying && this.ws && !this.reconnecting && !this.switching;
      const still = !!p && can && p.due >= PROBE_VOICE_MS && p.words < PROBE_WORDS;
      if (p && held) p.sent += this.cutVoiced;
      const deaf = still || (this.cutsSinceAlive >= DEAD_CUTS && this.cutsUnheard >= DEAD_CUTS && can && this.micMax >= DEAD_MIC && alive && Date.now() - alive > DEAD_MS);
      if (deaf && this.deadDrops === DEAD_TRIES) {
        this.deadDrops++; // (said once; an answer starts the count again)
        this.ev.onEvent(`no reply in ${Math.round((Date.now() - alive) / 1000)}s after ${DEAD_TRIES} reconnects: not the connection, no more of them`);
      } else if (deaf && this.deadDrops < DEAD_TRIES) {
        const old = this.ws!, quiet = Math.round((Date.now() - alive) / 1000);
        this.ws = null;
        this.ready = false;
        detach(old);
        // the new connection gets its own window (the check stayed true and reconnected 5 times in 17 s, then ended the
        // session: 11-09 campaign, w-qaz-024-035); resumed and still deaf, the next one starts a new context (the app's
        // note tells it the place and the text)
        this.cutsUnheard = this.cutsSinceAlive = 0;
        this.lastAliveAt = Date.now();
        if (++this.deadDrops >= DEAD_TRIES) this.resumeHandle = null;
        this.deafProbe = this.resumeHandle ? { due: 0, sent: 0, words: 0 } : null; // (a resumed one is on trial)
        void this.reconnect(still
          ? `resumed and still deaf: ${p!.words} words written of ${Math.round(p!.due / 1000)}s of his voice${this.resumeHandle ? '' : ', new context'}`
          : `no reply in ${quiet}s with voice (mic max=${this.micMax.toFixed(3)})${this.resumeHandle ? '' : ', new context'}`);
      }
      this.send({ realtimeInput: { activityEnd: {} } });
      this.closing = true;
      this.answered = false;
      this.finishYou();
      clearTimeout(this.hardTimer);
      this.hardTimer = setTimeout(() => this.reopen(), 5000);
    }
  }

  /** His first voiced frame since the last cut: how long the quiet around that cut lasted, from his last voiced frame
   *  before it. A dip inside continuous speech (HEAD_DIP_MS) is where the app's own cut clips a word, and the tracker is
   *  told: only then is the stretch's last word, cut short, taken as read. */
  private voiceBack(now: number) {
    const c = this.cuts.at(-1);
    if (!c || c.voiced) return;
    c.voiced = true;
    c.quiet = Math.max(0, now - c.at + (c.quiet ?? 0) - 100);
    this.tracker.dip ||= c.quiet <= HEAD_DIP_MS;
  }

  /** A cut is about to be made and the last word heard is only the head of its word: said for the session's events
   *  whether it is taken as read (the cut before it was a dip in his voice) or left to the teacher (a real pause). */
  private cutShort() {
    const h = this.tracker.cutShort(), c = this.cuts.at(-1);
    if (!h || !c || c.of !== this.tracker.ayat) return;
    const word = this.tracker.wordAt(h.k)?.text ?? '';
    this.ev.onEvent(this.tracker.dip
      ? `clipped «${word}»: «${h.said}» heard, his voice back after ${c.voiced ? c.quiet : '?'} ms of quiet: read`
      : `«${h.said}» for «${word}» before a pause${c.voiced ? ` of ${c.quiet} ms` : ''}: not read as clipped`);
  }

  /** Words only come back when a stretch closes, so while he recites this is the screen's sign that the voice goes
   *  out. Audio held between stretches counts as sending: the connection is up and it follows at the reopen. */
  private reportLink(now: number) {
    if (this.seg.speaking) this.voicedAt = now;
    this.queuedMs = this.ready && (this.ws?.bufferedAmount ?? 0) > STALLED_BYTES ? this.queuedMs + 100 : 0;
    const link: VoiceLink = this.queuedMs >= STALLED_MS ? 'stalled'
      : this.ready && this.cutsUnheard >= UNHEARD_CUTS ? 'unheard'
      : this.ready && !this.mushafAudio && now - this.voicedAt < LINK_HOLD_MS ? 'sending'
      : 'quiet';
    if (link === 'stalled' && this.queuedMs >= STALL_RECONNECT_MS && this.ws && !this.reconnecting && !this.switching) {
      const old = this.ws;
      this.ws = null;
      this.ready = false;
      detach(old);
      this.queuedMs = 0;
      this.reconnect(`link stalled ${STALL_RECONNECT_MS / 1000}s, queued=${old.bufferedAmount}`);
    }
    if (link === this.link) return;
    if (link === 'stalled' || this.link === 'stalled') this.ev.onEvent(`link ${link} queued=${this.ws?.bufferedAmount ?? 0}`);
    this.link = link;
    this.ev.onLink(link);
  }

  /** The reply is the correction word: «أعد…» anywhere, «سبحان الله…» in salat (user 2026-11-06: gentler there). On the
   *  mushaf page too (owner 2026-11-21, M1 question 3: the same word on both screens; the page's prompt said «أعِد»
   *  until then, and a context opened before that keeps saying it): there a «أعد» said in salat is played as the
   *  recorded «سبحان الله». The conversation screen too since 2026-12-16 (owner, review-1215 s-redo-salat: «سبحان الله» on
   *  both screens; until then a model «أعِد» in salat there was played as «أعِد», R2 N3). */
  private redoWord(norm: string): Word | '' {
    if (norm.startsWith('اعد')) return this.praying ? 'subhan' : 'aad';
    if (this.praying && norm.startsWith('سبحان الله')) return 'subhan';
    return '';
  }

  /** The reply so far is only the start of the correction word («سبحان», «أعِ»): nothing is decided on it yet. The
   *  transcript comes in pieces, and on «سبحان» alone the salat guard muted every «سبحان الله» as «not a fath» (11-10
   *  19:01: 34, 97, 142, 150 s); at a place with «سبحان…» near, the model's own audio played instead of the word. */
  private redoSoon(norm: string): boolean {
    if (!norm) return false;
    const words: string[] = this.praying ? ['اعد', 'سبحان الله'] : ['اعد'];
    return words.some((w) => w.length > norm.length && w.startsWith(norm));
  }

  /** His stretch is only «أعد», a moment after the app played its own: the correction word coming back through the
   *  mic, not written as his line (12-07 00:36, 20 s: «أعد.» shown as his; rightly not played again, repeatHeard; S1 #11). */
  private redoEcho(): boolean {
    return Date.now() - this.redoPlayedAt < REDO_ECHO_MS && /^(اعد|اعد اعد)$/.test(plain(this.you).trim());
  }

  /** He asked why the last «أعِد», or what he got wrong, in his words since the last answer. */
  private askedWhy(): boolean {
    const his = plain(`${this.lastAsked} ${this.you} ${this.heardText}`).trim();
    const bare = (x: string) => WHY_BARE.test(plain(x).trim()) && !WHY_FATH.test(plain(x).trim());
    return WHY_REDO.test(his) || bare(this.you) || bare(this.lastAsked) || Date.now() - this.whyAt < ASKED_MS;
  }

  /** Why this reply is not played (empty: it is). Checked on its first words, before any audio plays. */
  private whyMute(norm: string, first: string, redo: Word | ''): string {
    this.tracker.strict = this.praying; // (what the guards below read off the trail: no tolerance in salat)
    // the model's own annotations, spoken: «🧠[ar]<already ar>وجعلنا الليل لباسا✨», «🧠[ِا۬لَارْضَ]...» (11-09 campaign: 17
    // in ~350 runs, 3 played, each the mushaf's next words: an unasked fath); never meant to be heard
    if (this.teacher.includes('🧠')) return 'thinking';
    // he asked to hear again what he just heard and the app plays it (repeatHeard): the model's «أعِد» or remark on it is not wanted
    if (Date.now() - this.repeatAt < ASKED_MS) return 'he asked to hear it again';
    // ...and its plan in English, spoken while he recites («The user stopped at "ويقيمون". I will remain silen…»)
    // (not a translation he asked for, read from the tool's text; one he asked for without the tool: muted, translations/tool.ts)
    const foreign = foreignReply(this.teacher, !!(this.recitingNow() || this.lesson?.waiting), this.you || this.lastAsked);
    if (foreign) return foreign;
    // the recorded mushaf plays: the teacher is not heard over it, and its remark (often the tool's «اسكت حتى ينتهي» turned
    // into «إلى أن ينتهي القارئ من التلاوة», requests test 11-09) is not written either
    if (this.mushafAudio) return 'recording';
    if (this.ownEcho()) return 'echo';
    // the fath was just played from the recording: the model's own whisper of it is not wanted
    // (…not the answer to a why-note sent after the clip ended: «لماذا؟» asked right after a fath is answered; 12-07 16:59,
    // 201 s, S1 #9. Its quoting the mushaf is judged as ever below)
    if (this.fathClip || (Date.now() - this.fathClipEnd < AFTER_CLIP_MS && !(this.whyAt > this.fathClipEnd && Date.now() - this.whyAt < ASKED_MS))) return 'fath played';
    // the stretch he read over a fath his voice stopped (FATH_OVER): followed, not judged. Before, nothing of it reached
    // the teacher; live (s3, the harness), its words were written «أنزل الفرقان على عبده» for his right «أنزله بعلمه»
    // and the teacher said «أعِد» (2 of the 2 runs that played the fath; the 4 s above muted one)
    // (RV17 F3) only the reply to the words said over the clip: bounded in time from the stop, AFTER_CLIP_MS and a
    // reply's latency (OVER_REPLY_MS). He reads on without a pause and the stretch can last 20 s: a slip seconds into
    // that continuation keeps its «أعِد» (before FATH_OVER, his words after the clip were judged 4 s after it)
    if (FATH_OVER.mute && this.cutCount <= this.overCut + 1 && Date.now() - this.overAt < AFTER_CLIP_MS + OVER_REPLY_MS) return 'his stretch over the fath';
    // nothing came in since its last generation and the app asked it nothing: a remark on nothing (greetings on
    // silence, «أعد» again on a breath; sessions 2026-11-05 01:38, 2026-11-06 09:27)
    const asked = this.afterTool || this.toolPending || this.fathPending || Date.now() - this.toolAt < ASKED_MS || Date.now() - this.noteAt < ASKED_MS || (!!this.exam && !redo);
    // His own voice that Google wrote nothing of (a question) is answered; a bare «أعد» on words the app never saw is not.
    // A note is not a stretch: «أعد» on nothing stays muted after one too (2026-11-08 02:44: the resume note, then a
    // bare «أعد» at 6 s, which then refused his real move to 19:49 as a slip after «أعد»).
    if (this.heardWords === 0 && ((redo && !this.exam) || (!asked && this.voiceSinceGen < UNHEARD_VOICE_MS))) return 'nothing heard';
    // ...nor on words before any of his was followed: his first sounds written as words (with the vocabulary, his quiet
    // 23:02 opening came back «قال», «قسيم», not junk, and «أعد» played; 11-09 campaign: 4 such «أعد» in ~400 runs, all
    // false, 3 on his own audio, no injected error caught so)
    // (the resume note counts as no question here: the bare «أعد» at 4.6 s came right after it)
    if (redo && !this.everFollowed && !this.tracker.matched && !this.exam && !this.afterTool && !this.fathPending) return 'nothing followed yet';
    // a «أعد» with no mushaf text of this riwaya in its context (a new context, a riwaya switch before open_mushaf): judged
    // from memory, which leans to Hafs
    if (redo && !this.exam && this.refMissing) return 'no reference';
    // a question the app holds the data for, answered before the tool was called: from memory (the app's note follows)
    // (a surah's ayah count is judged at the answer's end, by the number it states: countHeld)
    if (this.dataAsk && !this.dataAsk.called && Date.now() - this.dataAsk.at < DATA_ASK_MS && !redo && this.dataAsk.tool !== 'ayah_count') return `no data: ${this.dataAsk.tool}`;
    // the tool refused the change and the reply says it is done
    if (this.toolFailed && Date.now() - this.toolFailed.at < ASKED_MS && !redo && SAYS_DONE.test(norm)) return `tool failed: ${this.toolFailed.name}`;
    // a correction stated in words, which he did not ask for: «أعِد» is bare, the reason only if asked (owner). 12-07
    // 01:35, 17 s: its «أعِد» on 4:168 read right was muted (second ear: followed), then «لقد قلت "غير الله"، والصواب هو:
    // "ليغفر لهم"» played over his «ماذا بعدها؟» (S1 #8). Not after a note or a tool (a why-note, session_review's
    // mistakes), nor when he asked why or what was wrong, nor in a lesson or an exam
    if (!redo && !asked && !this.lesson && CORRECTS.test(norm) && !this.askedWhy()) return 'correction unasked';
    // a call repeated on nothing (not run again): its reply has nothing to say
    if (this.dupToolAt && Date.now() - this.dupToolAt < ASKED_MS && !redo && this.heardWords === 0) return 'repeated tool';
    // the same remark again, with hardly anything new heard
    const recent = Date.now() - this.lastSaid.at < REPEAT_MS;
    if (recent && redo && this.lastSaid.word === redo && this.heardWords < 3 && !this.newJump()) return 'repeat'; // 2 words tell nothing either (00:34 213 s «كائن لا», 15:52 313 s «شر مكانا»: both false)
    // (…nor one the guards just took back, said again on a word or two that are the mushaf's own at his place. Any
    // other word since then may be the mistake itself, heard a moment after the «أعد» it brought: one that fits nowhere
    // (R2's runs of 11-10 12:41, his slip «إذ جاء | ربه بقلب سليم», the first «أعد» taken back on the words before it
    // and the second, 2.4 s on, the real one), and one followed at a place as a word changed or in Hafs's form («كتب
    // عليهم» for «كتب على الذين» right after 2:182's first words were vouched for: muted as a repeat, in talk and in
    // salat, until the second review of 11-21, M2))
    if (redo && this.vouched && Date.now() - this.vouched.at < VOUCHED_MS && this.heardWords < 3 && this.vouched.of === this.tracker.ayat && this.tracker.ownSince(this.vouched.m)) return 'repeat';
    if (recent && !redo && norm === this.lastSaid.text && this.heardWords < 3) return 'repeat';
    if (!redo && isInvite(norm) && Date.now() - this.lastInviteAt < INVITE_MS) return 'invite again'; // (voice() notes the time)
    // ...nor an answer to his isti'adha or basmala alone: no echo of it, no «بسم الله، أسمعك» (in salat too)
    // (an invitation so muted counts as said for «invite again»: the model tries it again a moment later, replays FA-1215)
    if (!redo && this.heardOnlyOpening() && norm.split(' ').filter(Boolean).every((w) => OPENING_REPLY.has(w))) {
      if (isInvite(norm) || /(^| )(اسمعك|تفضل|ابدا)( |$)/.test(norm)) this.lastInviteAt = Date.now();
      return 'after his opening';
    }
    // ...nor the welcome again, to his greeting (or its echo) said once more
    if (!redo && this.welcomedAt && WELCOME.test(norm) && normalizeTranscript(this.heardText).split(' ').filter(Boolean).every((w) => GREET_HEARD.has(w) || NODS.has(w))) return 'welcome again';
    // ...nor an invitation in answer to a mere «طيب» / «نعم» / «خلاص»: he asked for nothing and is about to go on
    // (11-09 22:52 and its replay: «تفضّل، أسمعك» over the first words of his recitation; user: no invitation unasked)
    if (!redo && isInvite(norm) && onlyNod(this.heardText)) return 'unasked invite';
    // ...nor to his recitation: he has begun, and the mushaf opened on his words is no announcement (the prompt: «إذا بدأتُ
    // بتلاوة فنفّذ بلا تحية ولا تفضّل ولا دعوة للبدء»; 12-05 03:54: «بسم الله، أسمعك» at 10 s over 4:166, after open_mushaf)
    // (…the place just opened on his own words, read there: the invitation can come a generation after them)
    if (!redo && isInvite(norm) && (this.overRecitation() || Date.now() - this.firstReadAt < ASKED_MS)) return 'unasked invite';
    // (…or what he said is the head of the ayah just opened, though the model called it announced: 12-07 01:08:45 «قل أعوذ
    // برب الفلق.» → open_mushaf 113:1 announced=true → «بسم الله، أسمعك.» played over him)
    if (!redo && isInvite(norm) && this.saidOpenedHead()) return 'unasked invite';
    // a greeting answered to words that hold none, while he recites («سلام إليك» for «أنزل إليك»: «وعليكم السلام ورحمة الله»)
    // (a bare «سلام» said alone is one)
    if (!redo && GREETS_BACK.test(norm) && (this.reciting || this.overRecitation()) && !GREETED.test(normalizeTranscript(`${this.lastAsked} ${this.you} ${this.heardText}`)) && !/^(ال)?سلام$/.test(normalizeTranscript(this.heardText)))
      return 'unasked greeting';
    if (!redo && isPraise(norm) && this.praiseOverRecitation()) return 'unasked praise';
    if (!redo && this.askedInRecitation()) return 'question of his recitation';
    if (this.praying) return redo ? (this.stretchWasRight() ? 'breath' : this.earMute()) : this.noOwnFath || !this.tracker.isNear(first) ? 'not a fath' : '';
    // (the second ear last: what the first transcript can vouch for needs no second reading)
    if (redo && this.surahEnded()) return 'surah ended';
    if (redo && this.answersRedo()) return this.answersRedo();
    if (redo && this.leftOut()) {
      if (this.leftOutSaid !== this.leftOut()) this.ev.onEvent(`left out behind him, never read: «${this.leftOut()}»: the «أعِد» is not vouched against`);
      this.leftOutSaid = this.leftOut();
      return this.talkedLast ? 'talk' : this.sameBreath();
    }
    if (redo)
      return this.breathNotSlip() ? 'breath' : this.followedNotSlip() ? 'followed' : this.guardFrom() && this.tracker.shortRight(this.guardFrom()!) ? 'short' : this.talkedLast ? 'talk' : this.rereadRight() || this.sameBreath() || this.redoEar(true);
    // mushaf words at his place, unasked, while he recites: a fath he did not ask for (user 2026-11-06)
    // a lesson's step he is repeating: nothing but «أعد» while he recites (it said «أحسن» and recited «أحسنُ عملاً وهو العزيز
    // الغفور» over him; the quoting check below needs 3 words, and the first streamed word decides)
    if (this.lesson?.waiting && !redo && this.heardWords >= 2 && (this.tracker.matched - this.heardFrom) * 2 >= this.heardWords) return 'lesson: he recites';
    // and in a lesson, while he repeats the step (requests test 11-09: the teacher recited 24:4–5 over his turn); recitingNow:
    // the stretch still open counts too (its transcript comes after its cut)
    if ((this.recitingNow() || this.lesson?.waiting || this.pageNoFath()) && !this.fathPending && !this.afterTool && !this.exam && this.isQuoting(norm)) return 'unasked fath';
    return '';
  }

  /** The reply is played (its held audio first), as the recorded word when it is «أعد». */
  private voice(redo: Word | '') {
    this.voiced = true;
    this.lastTeacherAt = Date.now();
    this.lastActiveAt = Date.now();
    if (!redo && isInvite(normalizeTranscript(cleanSpoken(this.teacher)))) this.lastInviteAt = Date.now();
    if (!redo && WELCOME.test(normalizeTranscript(cleanSpoken(this.teacher)))) this.welcomedAt = Date.now();
    if (redo) this.redoPlayedAt = Date.now();
    if (redo && this.sayWord(redo)) {
      // the recorded word plays; the model's audio for this turn (the word, and anything after it) is dropped
      this.wordPlayed = redo;
      this.pending = [];
    } else {
      this.startTurnAudio(cleanSpoken(this.teacher));
      if (this.spoken?.text) this.saidLately = [...this.saidLately.slice(-2), { text: this.spoken.text, at: Date.now() }];
      this.micLoud = 0;
      if (this.outCtx) this.spoken = { text: this.teacher, t0: Math.max(this.outCtx.currentTime, this.playEnd) };
      this.pending.forEach((d) => this.play(d));
      this.pending = [];
    }
    if (redo) this.noteNowhere();
  }

  /** The reply so far opens as a correction stated in words («لقد قلتَ…», «الصواب…»), and nothing asked it one: held
   *  until CORRECTS can tell (whyMute «correction unasked»), a dozen words at most. Never a «أعِد» (redo replies are
   *  not held here): the correction word is as fast as ever. */
  private mayCorrect(norm: string): boolean {
    if (this.lesson || this.exam || this.afterTool || this.toolPending || this.fathPending || Date.now() - this.toolAt < ASKED_MS || Date.now() - this.noteAt < ASKED_MS) return false;
    // («لقد» or «قد» alone, the first streamed piece of «لقد قلتَ…»: held for the next piece too, RV 12-15 #5)
    return (CORRECTS_HEAD.test(norm) || /^(لقد|قد)$/.test(norm)) && norm.split(' ').length < 12 && !CORRECTS.test(norm) && !this.askedWhy();
  }

  /** While he recites, a reply whose words so far (fewer than `upTo`) are all the mushaf's near his place could be a
   *  fath he did not ask for. */
  private mayQuote(norm: string, upTo = 3): boolean {
    if (!(this.recitingNow() || this.lesson?.waiting || this.pageNoFath()) || this.fathPending || this.afterTool || this.exam || this.praying) return false;
    const ws = norm.split(' ').filter((w) => w.length >= 2);
    return ws.length > 0 && ws.length < upTo && ws.every((w, i) => this.tracker.isNear(w) || (i === 0 && CONJ.some((c) => this.tracker.isNear(c + w))));
  }

  /** On the mushaf page: praise said while he recites on, with nothing to praise him for. 2026-11-19 21:08: «أحسنت، بارك
   *  الله فيك» at 607 s, 660 s and 705 s, in the middle of al-Shuʿarāʾ's last page; twice his voice cut it («stopped by
   *  voice after «…أحسنت،»»), and after the first he lost his line and got «أعد» (612 s). The prompt asks for «أحسنت» only
   *  when he stumbled, read it again right and waits; the README promises no «أحسنت» at every ayah end. Praise stays:
   *  within half a minute of a played «أعد», after a stretch that left the text or went back over it (the stumble put
   *  right), at a surah's last words, after his own words of talk or a tool's answer, and out of recitation. */
  private praiseOverRecitation(): boolean {
    if (!this.onPage || this.praying || this.exam || this.lesson || this.afterTool || Date.now() - this.toolAt < ASKED_MS || !this.recitingNow()) return false;
    if (this.passageDone()) return false;
    if (isTalk(plain(this.you || this.lastAsked)) || Date.now() - this.redoPlayedAt < PRAISE_AFTER_REDO_MS) return false;
    const t = this.tracker, g = this.guardFrom();
    const r = g ? t.since(g) : null;
    if (r && (r.broke || r.pass < r.words)) return false;
    const next = t.ayahAt(t.at() + 1), last = t.ayahAt(t.at() - 1);
    return !!next && !!last && next.s === last.s; // (two words or fewer left of the surah: its end is praised)
  }

  /** His stretch, written as a question, is his recitation at his place and one word more at most, a word that asks
   *  nothing: the transcript's «؟» on recitation, with a word misheard or added. S2 bug 8: 12-08 11:50:36 188 s, «متى
   *  وفصل الخطاب؟» written for his «وفصل الخطاب» (38:20), answered aloud over his recitation with 93 characters of tafsir
   *  («قال ابن جُزَيّ: فصل الخطاب هو…»). A question in words of talk or a request («ما معنى…», «ماذا بعدها؟», «اقرأ…») is
   *  answered as before, and so is anything the app asked or a tool answers. Checked on the reply's first words, with
   *  what is already known: nothing waits on it. */
  private askedInRecitation(): boolean {
    if (this.praying || this.exam || this.lesson || this.afterTool || this.toolPending || this.fathPending || Date.now() - this.toolAt < ASKED_MS || Date.now() - this.typedAt < ASKED_MS) return false;
    const open = !!this.you.trim();
    const said = open ? this.you : Date.now() - this.lastAskedAt < ASKED_MS ? this.lastAsked : '';
    if (!/[؟?]\s*$/.test(said)) return false;
    const p = plain(said);
    if (TALK.test(p) || REQUEST.test(p) || ASKING.test(p) || FATH_ASKED.test(p) || ASKS_NEXT.test(p) || ASKS_STEM.test(p) || QUESTION_OF.test(p)) return false;
    const { heard, matched } = open ? { heard: this.heardOf(this.you), matched: this.tracker.matched - this.youMatched } : this.lastYouCount;
    return heard >= 3 && matched >= heard - 1;
  }

  /** passageDone() without its clearing of a passage he has read past (followedThrough only asks). */
  private passageEnds(): boolean {
    const p = this.passage, t = this.tracker;
    if (!p) return false;
    const began = t.ayahAt(t.hits[t.ayat === p.of ? p.hits : 0] ?? -1);
    const to = passageEnd(p, began?.a);
    const last = t.ayahAt(t.at() - 1), ahead = t.ayahAt(t.at() + 1);
    if (to === undefined || !began || !last || last.s !== began.s) return false;
    return last.a === to && (!ahead || ahead.s !== last.s || ahead.a > to);
  }

  /** He has come to the end of the passage he said he would recite («سأقرأ من الآية 1 إلى 10», «سأقرأ خمس آيات»: passage.ts):
   *  his last word followed is in its last ayah and two words or fewer of that ayah are left (the transcript often
   *  drops a stretch's last word, as at a surah's end). The prompt and the skill ask the teacher to praise him there;
   *  on the page that praise was muted with the praise said in mid-recitation (the second review of 11-21, S3). Once he
   *  reads past it the passage is over. */
  private passageDone(): boolean {
    const p = this.passage, t = this.tracker;
    if (!p) return false;
    // (where he began it: the first word followed since he named it, in the range opened then or in the one opened for it)
    const began = t.ayahAt(t.hits[t.ayat === p.of ? p.hits : 0] ?? -1);
    const to = passageEnd(p, began?.a);
    const last = t.ayahAt(t.at() - 1), ahead = t.ayahAt(t.at() + 1);
    if (to === undefined || !began || !last || last.s !== began.s) return false;
    if (last.a > to) this.passage = null;
    return last.a === to && (!ahead || ahead.s !== last.s || ahead.a > to);
  }

  /** The reply now coming answers a question about a surah's ayah count (dataAsk): it is heard to its end before it
   *  is played or not. Muted on its first words, a right answer was lost with the wrong ones, and the model, which
   *  does not know it was muted, answered the app's note with the rest of its sentence («آية في مصحف ورش.», live 11-21). */
  private countHeld(): boolean {
    const d = this.dataAsk;
    return !!d && d.tool === 'ayah_count' && !d.called && Date.now() - d.at < DATA_ASK_MS;
  }

  /** On the mushaf page there is no fath but the one he asks for (played from the recording), so the mushaf's words
   *  near his place in the teacher's voice are an unasked one whatever his last stretch looked like, unless he asked
   *  something in words. «He is reciting» (recitingNow) failed on a stretch of one word, or
   *  one the transcript followed badly, and the teacher's own voice gave the fath: 2026-11-19 21:47, «وهم صاغرون» at 83 s
   *  after «…بها ولا نخرج | منها», and «صاغرون» at 86 s on his voice alone, each after two attempts the guard had muted. */
  private pageNoFath(): boolean {
    return this.noOwnFath && this.everFollowed && !isTalk(plain(this.you || this.lastAsked));
  }

  /** He is reciting: his last finished stretch read at his place, or the stretch whose transcript came in since (a stretch
   *  is finished at the next cut, after the reply to it: «…الكتاب المبين…» played on «تلك آيات الكتاب», 11-09 campaign). */
  private recitingNow(): boolean {
    if (this.recitedLast) return true;
    const heard = this.heardOf(this.you);
    return heard >= 2 && this.tracker.matched - this.youMatched >= heard * 0.6;
  }

  /** What he said since the last generation is only the isti'adha and/or the basmala (whole or cut short), and they are
   *  not the mushaf's next words (27:30; al-Fatiha's first ayah in the counts that hold it). */
  private heardOnlyOpening(): boolean {
    const ws = normalizeTranscript(this.heardText).split(' ').filter(Boolean);
    if (!ws.length || !ws.every((w) => OPENING_HEARD.has(w))) return false;
    if (!ws.some((w) => w === 'اعوذ' || w === 'بسم' || w === 'باسم')) return false;
    return !(ws.includes('بسم') && this.tracker.nextWords(2) === 'بسم الله');
  }

  /** What he said since the last generation begins with the first three words of the ayah the teacher has just opened. */
  private saidOpenedHead(): boolean {
    const at = this.current;
    return !!at && this.saidHeadOf(this.deps.mushaf.quran.find((y) => y.s === at.s && y.a === at.a));
  }

  /** What he said since the last generation begins with the first three words of ayah `x`. */
  private saidHeadOf(x: Ayah | undefined): boolean {
    if (!x || !this.heardText) return false;
    let said = notAyahWords(normalizeTranscript(this.heardText).split(' ').filter(Boolean));
    if (said.slice(0, 4).join(' ') === 'بسم الله الرحمن الرحيم') said = said.slice(4);
    const head = normalizeTranscript(x?.c ?? '').split(' ').filter(Boolean).slice(0, 3);
    return head.length === 3 && said.length >= 3 && head.every((w, i) => said[i] === w);
  }

  /** What he has said since the teacher last spoke is recitation: two words or more, no word of talk among them, and
   *  half of them or more followed in the mushaf. What the teacher says then is said over a recitation. (With nothing
   *  written since, nothing is known: his voice that Google wrote no word of may be a question.) */
  private overRecitation(): boolean {
    if (isTalk(plain(this.you || this.lastAsked))) return false;
    return this.heardWords >= 2 && (this.tracker.matched - this.heardFrom) * 2 >= this.heardWords;
  }

  /** The teacher's words are the mushaf's from the place a fath would start at: its first words, two at least. */
  private isFathText(said: string): boolean {
    const got = normalizeTranscript(said).split(' ').filter((w) => w.length >= 2);
    const want = normalizeTranscript(this.tracker.nextPhrase()).split(' ').filter((w) => w.length >= 2);
    const n = Math.min(got.length, want.length, 4);
    return n >= 2 && got.slice(0, n).every((w, i) => sim(w, want[i]) >= 0.8);
  }

  /** Three or more words that read in order at a place near the reciter's. */
  private isQuoting(norm: string): boolean {
    return norm.split(' ').filter((w) => w.length >= 2).length >= 3 && ['', ...CONJ].some((c) => this.tracker.asPrinted(c + norm) !== undefined);
  }

  /** Every word of the last stretch matched the mushaf and it stopped inside an ayah: a «أعد» there is a false
   *  alarm (the model takes a stretch cut at a pause for an unfinished, wrong one). The only guard in salat, and a
   *  plain one: each word as the transcript wrote it (the tracker is `strict` there: no word cut short, no first letter
   *  lost, no opening letters taken for the place's, counts as read). */
  private stretchWasRight(): boolean {
    const m = this.stretchMark;
    if (!m) return false;
    const seen = this.tracker.seen - m.seen;
    return seen >= 2 && this.tracker.exactSince(m) === seen && this.tracker.midAyah();
  }

  /** Out of salat: the whole stretch read right and stopped inside an ayah. A «أعد» then is the same false alarm
   *  (he stopped at «الذي» to breathe, user 2026-10-30). Words left out anywhere in the stretch keep it. */
  private breathNotSlip(): boolean {
    const from = this.guardFrom();
    return !!from && this.tracker.readRight(from);
  }

  /** Where the words the reply judges begin: the stretch before the one just closed (a reply may lag a stretch), unless
   *  the model already said «أعد» on that one (played or muted, before the last cut): then the words since. His 11-08
   *  23:02 audio, the branch head live: a sound written «وا» got a (muted) «أعد», then 26:1 read exact in the next stretch
   *  got «أعد», «followed» failing on that «وا». */
  private guardFrom(): ReturnType<PositionTracker['mark']> | null {
    const f = this.stretchFrom, j = this.judgedTo, c = this.lastCut;
    // (by the words heard, each on the tracker's trail: a stretch placed whole, a skip or a return, adds none to `seen`,
    // and the «أعد» on it was taken for one said before it)
    return f && j && c && j.trail > f.trail && j.trail <= c.trail ? j : f;
  }

  /** Out of salat: every word of the stretch followed at his place, in order, none left out, none in its Hafs form,
   *  none changed beyond the transcription's own kind of error, up to a stop anywhere (an ayah end too: 11-08 23:02,
   *  26:1 read whole after a resume at 26:2 got «أعد» twice). The transcript cannot tell a slip from a mishearing there
   *  (11-09 campaign: a recorded reciter's «ننزل» written «ينزل» got «أعد»); a word left out, a word that fits nowhere
   *  near, a letter changed inside a word, a jump keep it. */
  private followedNotSlip(): boolean {
    const from = this.guardFrom();
    return !!from && this.tracker.followed(from) && !this.twinWording(from);
  }

  /** The stretches the reply judges begin after a phrase of the same ayah he left out and never went back to (three
   *  words or more, with words of that ayah followed before it: tracker.holeBehind). The guards that vouch for the
   *  words of a stretch («followed», «breath», the second ear) see nothing wrong in it, and the «أعِد» is for what is
   *  missing before it: 11-27 20:48, 131 s, 31:14 read to its end with «وصاحبهما في الدنيا معروفا» never said (J5 M3).
   *  Not when the second ear's reading of those stretches holds half of the phrase (the first transcript lost it):
   *  the last two stretches, and every stretch begun up to 30 s before the last (EAR_BEFORE_MS, the same look back as
   *  earOpinion's «left out before what it heard»: the phrase is lost at the cut where he passed it, some stretches
   *  before the one judged; INT1, fx1_ear_1205 case 5's control). */
  private leftOut(): string {
    const from = this.guardFrom();
    if (!from || this.praying || this.exam) return '';
    const hole = this.tracker.holeBehind(from);
    if (!hole) return '';
    const ws = hole.split(' ');
    const since = (this.cuts.at(-1)?.began ?? 0) - EAR_BEFORE_MS;
    const ear = normalizeTranscript(this.cuts.filter((c, i) => i >= this.cuts.length - 2 || c.began >= since).map((c) => c.ear?.heard?.text ?? '').join(' ')).split(' ');
    if (ws.filter((w) => ear.some((e) => sim(e, w) >= 0.8)).length * 2 >= ws.length) return '';
    return hole;
  }

  /** Out of salat, on the tracker's trail (where each word of his was followed): the words the reply judges were read
   *  in order with nothing passed over, from wherever he took them up again («followed»: after «أعد» he went back to the
   *  ayah's start, or three ayat back, and read on right: 11-09 23:02 at 266 s, 23:14 at 71 s); or he left the text and
   *  put it right himself before the reply came, going back before the place and reading through it («corrected»:
   *  «…بعصاك الحجر. أن اضرب بعصاك البحر فانفلق…», 23:14 at 43 s: the prompt's own rule, broken when the reply lags). */
  private rereadRight(): string {
    const from = this.guardFrom();
    if (!from) return '';
    const r = this.tracker.since(from);
    // a last run of a word or two, the mushaf's own, taken up from an ayah's beginning behind him («فأتبعوهم مشرقين»,
    // back at 26:60), with nothing wrong before it
    if (!r.broke && r.pass >= 1 && r.pass <= 2 && this.tracker.shortClean(r.pass) && this.tracker.pendingFits()) return 'short';
    if (this.tracker.beganAgain(from) && this.tracker.pendingFits()) return 'short'; // (an ayah begun again, its first short word not placed)
    if (r.words < 3 || r.brk >= 0 || r.pass < 3 || !this.tracker.pendingFits()) return '';
    // put right: the run that mended it must have come up to where he had got to (all he said wrong is behind him)
    if (this.twinWording(from)) return ''; // (a near form that is another place's wording: no «followed» of any kind)
    // ...or every word he passed over or said wrong has been gone back to and read right since, wherever that run
    // stopped (11-26 23:55, 199 s: after the «أعِد» on «وهو السميع العليم» he said «وتلك الأمثال نضربها للناس», then the
    // ending asked for, «وهو العزيز الحكيم»: a second «أعِد», the event itself saying «nothing of the mushaf left unread»)
    return !r.broke ? 'followed' : r.caught || r.mended ? 'corrected' : '';
  }

  /** The word or two heard since the last «أعد» are the mushaf's own, written as it has them, further on than his
   *  place with words passed over to reach them: a new slip, no «same remark again» (11-27 20:48, 104 s: on his second
   *  pass of 31:14, «فلا تطعهما | إلي مرجعكم», eight words left out, 15 s after the played «أعِد»: muted as a repeat, J5 M2).
   *  The leap is from the word he was last followed at, over two words or more (tracker.leapSince; INT1). One word
   *  passed over is the transcript's own loss (corpus w-kou-078, 63 s: 78:14-15 read right by the recorded reciter,
   *  written «…ما سجاجا | به حبا», «لنخرج» not written: a false «أعِد»); and words that follow a word followed
   *  nowhere or at another place are the slip the «أعِد» was just played for, read on (11-19 21:47, 189 s: «فلما جاء
   *  سليمان قال أهكذا», «أعِد», then «قالت كأنه»: a second «أعِد» for the same slip, naming 27:37). */
  private newJump(): boolean {
    const from = this.guardFrom(), t = this.tracker;
    if (!from || this.praying) return false;
    const seen = t.seen - from.seen;
    return t.jumps > from.jumps && seen >= 2 && t.unfollowedSince(from) === 0 && t.exactSince(from) === seen && t.leapSince(from) >= 2;
  }

  /** Within half a minute of a played «أعد», his last words are his answer to it (`ear`: as the second ear wrote them;
   *  else as the first transcript did). «corrected»: they end with the two words that «أعد» sent him back to, as the
   *  mushaf has them (11-27 20:57, 205 s: «إن الله خلق ذلك. إن الله عزيز حكيم.», the words asked for at 185 s, got a third
   *  «أعِد», for the next ayah's ending: the tracker had gone on there on a transcript that wrote the mushaf's next words
   *  for what he said). «going back»: the second ear's words end with three of the mushaf's that stand just before
   *  that word, four words before it at most: he took the ayah up again and has not reached the place yet (191 s: «ما
   *  نفدت كلمات الله», a second «أعِد» on his way to «عزيز»). J4, B and C. */
  private answersRedo(ear?: string): string {
    const r = this.redoAt, t = this.tracker;
    if (!r || r.of !== t.ayat || this.praying || this.exam || Date.now() - r.at > PRAISE_AFTER_REDO_MS) return '';
    const ws = normalizeTranscript(ear ?? this.cuts.at(-1)?.said ?? '').split(' ').filter(Boolean);
    const endsAt = (e: number, n: number) => ws.length >= n && e - n + 1 >= 0 && ws.slice(-n).every((w, i) => !!t.plainAt(e - n + 1 + i) && sim(w, t.plainAt(e - n + 1 + i).replace(/ءا/g, 'ا')) >= 0.88);
    // (the first transcript's own words only: R2's runs of 11-10 12:41, 39 s, «ماذا تعبدون» said again for «ما تعبدون»
    // after the «أعد» on it, the second ear writing «ما تعبدون»: a real «أعد», lost in 18 replays when the ear's words counted)
    // (…those two words letter for letter, and everything he said in that stretch followed with no word lost, none
    // that fits nowhere, none in another place's wording: the tail alone muted a new slip made on the way to it, 26:155
    // «لها ولكم شرب» with the first «شرب» dropped this time, and 0.88 let «فسيكفيكم» pass for «فسيكفيكهم»; R3 §2)
    if (ear === undefined) {
      if (t.ayahAt(r.k + 1) !== t.ayahAt(r.k) || !endsAt(r.k + 1, 2) || !t.endsOwn(ws, r.k)) return '';
      // (the stretch these words are of, and every one he began after the «أعد» played: an answer in two breaths with
      // the slip in the first, «قال هذه لها شرب | ولكم شرب», was taken on its last breath alone; R4 §1)
      const after = this.cuts.find((c) => c.of === t.ayat && c.began >= this.redoPlayedAt);
      const m = after?.m ?? this.cuts.at(-1)?.m ?? r.m;
      return t.since(m).brk < 0 && t.unfollowedSince(m) === 0 && !this.twinWording(m) ? 'corrected' : '';
    }
    // (…and «going back» only when the first transcript ran ahead of that word: three words or more followed since, all
    // of them past it, none that fits nowhere. In the same runs the ear's window ended before «ماذا تعبدون», which the
    // first transcript had at the place itself)
    const since = t.hits.slice(r.hits);
    if (since.length < 3 || since.some((k) => k <= r.k + 1) || t.unfollowedSince(r.m) > 0) return '';
    for (let e = r.k - 1; e >= r.k - 4; e--) if (endsAt(e, 3)) return 'going back (second ear)';
    return '';
  }

  /** He has read a surah to its last word and nothing of the next one: his place is its first word, and the word or
   *  three heard since were followed nowhere. A «أعد» on them would be judged against a surah he has not begun
   *  (11-23 07:47, 416 s: ash-Shuʿarāʾ finished and praised, two unclear words written «قال أبي», «أعِد» «back to
   *  «طَسِٓۖ تِلْكَ ءَايَٰتُ اُ۬لْقُرْءَانِ»»: J1's J21). Four words or more that fit nowhere are judged as before. */
  private surahEnded(): boolean {
    const t = this.tracker;
    if (this.praying || this.exam || this.lesson) return false;
    const next = t.ayahAt(t.at()), last = t.ayahAt(t.at() - 1);
    if (!next || !last || next.s === last.s || t.position()?.word !== 0) return false;
    if (!(this.heardWords >= 1 && this.heardWords <= 3 && t.matched === this.heardFrom)) return false;
    // (not when a word heard looks like the next surah's opening: he has begun it, wrong. «طسم» said for 27:1 «طسٓ»,
    // «طا سين ميم», «طس» for 28:1 «طسٓمٓ» fit nowhere either, and were muted here: R3 §1. Such a «أعِد» goes on to the
    // other guards and the second ear)
    const open: string[] = [0, 1, 2].map((i) => (t.ayahAt(t.at() + i) === next ? t.plainAt(t.at() + i) : '')).filter((w) => !!w);
    const heard = normalizeTranscript(this.heardText).split(' ').filter(Boolean);
    return !heard.some((w) => w.length === 1 || OPENING_SAID.test(w) || open.some((o) => sim(w, o) >= 0.5));
  }

  /** A second «أعد» in the same breath: the stretch it judges was already being said when the first one played, and
   *  ended within four seconds of it (he was finishing the phrase, not reading on past the mistake). One «أعد» for one
   *  mistake (user): 11-09 22:52, 442 s then 445 s on «قالوا أرجه وابعث | في المدائن حاشرين». */
  private sameBreath(): string {
    const last = this.cuts.at(-1);
    const t = this.redoPlayedAt;
    return t && last && Date.now() - t < 8000 && last.began < t + 600 && last.at < t + 4000 ? 'same breath' : '';
  }

  // ── the second ear (ear.ts) ──
  /** The stretch was cut: what the second ear heard is asked for and kept with the cut. */
  private earCut() {
    const ear = this.deps.ear;
    const c = this.cuts.at(-1);
    if (!ear || !c) return;
    const hear: { heard?: Heard | null } = {};
    c.ear = hear;
    const got = (heard: Heard | null) => {
      hear.heard = heard;
      if (this.earWait && this.cuts.at(-1) === c) this.earDecide(); // the «أعِد» was waiting for these words
    };
    ear.cut().then(got, () => got(null));
  }

  /** earOpinion() would say 'wait': the second ear's words of the last stretch are not in yet. Asked on its own where
   *  only that is wanted (whether a «أعِد» waits): the whole opinion reads the ear's words against the range, the
   *  costliest step of a «أعِد» (P4, 2026-12-15: 0.1–0.7 s of the VM's CPU each, and it was made twice). */
  private earWaiting(): boolean {
    if (!this.deps.ear || !this.guardFrom()) return false;
    const t = this.tracker;
    const e = this.cuts.filter((c) => c.of === t.ayat).at(-1)?.ear;
    return !!e && e.heard === undefined;
  }

  /** The second ear's reading of what a «أعِد» now is about, against the mushaf from his place when that audio began.
   *  It heard the last stretch, with the one before it as one when it could; the stretches the guards judge (guardFrom)
   *  must all be in what it heard. 'wait': its words are not in yet; null: no second reading (no ear, audio it did not
   *  get, a «أعِد» that may be about a stretch it did not hear). */
  private earOpinion(): (Opinion & { heard: string }) | 'wait' | null {
    if (this.earWaiting()) return 'wait';
    const g = this.guardFrom();
    const t = this.tracker;
    if (!this.deps.ear || !g) return null;
    const mine = this.cuts.filter((c) => c.of === t.ayat);
    const e = mine.at(-1)?.ear;
    if (!e || e.heard === null) return null;
    if (e.heard === undefined) return 'wait';
    let j = mine.findIndex((c) => c.m === g);
    if (j < 0) j = mine.findIndex((c) => c.m.trail >= g.trail);
    // (a stretch it heard with this one that is not of this range, said before it was opened: the window begins at the
    // range's first cut, and what it wrote of that stretch is read as words said there. J2 #1: the istiʿadha, then the
    // basmala and «طسم» in the first stretch of 28:1). Not in salat: a range is opened there at each new surah, and a
    // reading of words said before it is no opinion (none: the «سبحان الله» is the teacher's; R3 §5a, R4 §3)
    if (this.praying && mine.length < e.heard.stretches) return null;
    const from = Math.max(0, mine.length - e.heard.stretches);
    if (j < 0 || j < from) return null;
    const win = mine.slice(from);
    const first: FirstHearing = t.heardSince(win[0].m, win.slice(1).map((c) => c.m.trail));
    // a word it wrote in another's place that is the wording of an ayah reading like his: the slip itself, which the
    // second reading does not make good
    for (const x of t.strayedSince(win[0].m)) {
      const a = t.ayahAt(x.due);
      const b = a && twinWording(this.deps.mushaf.quran, a, x.before, x.said);
      if (!b) continue;
      first.twin = `«${x.said}» for «${t.wordAt(x.due)?.text ?? ''}», the wording of ${b.s}:${b.a}`;
      break;
    }
    // the window's first cut is a cut like those inside it: a word the first hearing lost there, which the ear's reading of
    // the stretch before heard as the mushaf has it, is not left out (his place is after it)
    const before = mine[from - 1]?.ear?.heard?.text;
    const lost = before ? t.heardOn(win[0].m.at, joinLetters(normalizeTranscript(before)).split(' ').filter((w) => w.length >= 2)) : 0;
    // (the head words of its window that its own reading of an earlier stretch holds, as the mushaf has them, with a
    // neighbour: said, and its audio of this window began after them. ear.ts, «its words begin a word or two after».
    // Only its reading of the stretch just before the window or of one inside it, and only where that reading ENDS with
    // the mushaf's words in order through the head word: a pair it heard anywhere in 30 s, «إن الله» of another ayah or
    // the same ayah read right before and its head word dropped on the re-reading, vouched for a word not said; R4 B)
    const earlier = mine.slice(Math.max(0, from - 1), -1).filter((c) => c.began >= win[0].began - EAR_BEFORE_MS).map((c) => joinLetters(normalizeTranscript(c.ear?.heard?.text ?? '')).split(' ').filter(Boolean));
    const at0 = win[0].m.at + lost;
    // (…or its reading of a stretch inside the window, made at that stretch's own cut, has the head word between the word
    // before it and the very words its reading of the window begins with: the same audio read twice, the head word lost
    // the second time. A long first stretch never ENDS on its own head word: 11-19 21:08, 404 s, 26:167-170 read right,
    // «…لتكونن من | المخرجين قال إني لعملكم … وأهلي من | ما يعملون فنجيناه وأهله», the ear at the second cut «…لتكونن من
    // المخرجين قال اني لعملكم…», at the third «قال اني لعملكم…»: «not read: «اَ۬لْمُخْرَجِينَ»»; 27:11, «بعد سوء فان» then
    // «فاني غفور رحيم»: «not read: «سُوٓءٖ»». A word said in an earlier reading of the ayah and dropped on this one is
    // not followed there by this window's words; X3)
    const now = joinLetters(normalizeTranscript(e.heard.text)).split(' ').filter(Boolean);
    const inside = win.slice(0, -1).map((c) => joinLetters(normalizeTranscript(c.ear?.heard?.text ?? '')).split(' ').filter(Boolean));
    const headHeard = [at0, at0 + 1].filter((k) => earlier.some((ws) => t.endsThrough(ws, k)) || inside.some((ws) => t.holdsBefore(ws, k, now)));
    // (RV17 F2) the cut before the window fell inside his voice (his voice back within HEAD_DIP_MS): only there can the
    // window's audio have begun inside its head word (ear.ts detectorSpelling, the head letter lost at the cut)
    const cutBefore = mine[from - 1];
    const headDip = !!cutBefore?.voiced && (cutBefore.quiet ?? Infinity) <= HEAD_DIP_MS;
    const o = secondOpinion(t.ayat, this.deps.mushaf.diffs, at0, e.heard.text, first, { strict: this.praying, dip: this.tracker.dip, pairs: mushafPairs(this.deps.mushaf.quran), headHeard, headDip });
    // It read its window right, and words of the mushaf were left out just before the window (30 s back at most), never
    // read since, in no stretch it heard: the «أعِد» may be for them, and it is not this reading's to take back (J5 M3).
    if (o.right) {
      const c0 = mine.find((c) => c.began >= win[0].began - EAR_BEFORE_MS) ?? win[0];
      const gap = t.leftOutSince(c0.m, win[0].m.trail + 1);
      const texts = mine.slice(mine.indexOf(c0)).map((c) => joinLetters(normalizeTranscript(c.ear?.heard?.text ?? '')).split(' '));
      if (gap && !texts.some((ws) => t.holds(ws, gap[0])))
        return { ...o, right: false, why: `«${t.printed(gap[0], gap[1])}» left out before what it heard`, heard: e.heard.text };
    }
    return { ...o, why: lost && o.right ? `${o.why}, +${lost} at the cut` : o.why, heard: e.heard.text };
  }

  /** The second ear read those stretches right: the «أعِد» is not played (the reason). '' when it did not, or cannot
   *  tell: the «أعِد» is the teacher's to say. What it heard is kept with the session either way. */
  private earMute(o = this.earOpinion()): string {
    if (!o || o === 'wait') return '';
    this.ev.onEvent(`second ear: «${o.heard.slice(-90)}» ${o.right ? o.why : 'not right (' + o.why + ')'}`);
    // (its last words only: a question asked stretches ago, answered and recited past, is not this «أعِد»'s; R3 §5)
    if (!o.right && ASKS_NEXT.test(plain(o.heard).trim().split(' ').slice(-5).join(' '))) return 'talk (second ear: he asks for the next words)';
    if (!o.right && this.answersRedo(o.heard)) return this.answersRedo(o.heard); // («going back» alone: see answersRedo)
    // ...or talk in another language: not one Arabic letter in its reading of the stretches judged (12-06 21:24, 79 s:
    // «intéressant. Si je peux me permettre de dire…», French to a companion, «not read: «وَإِذْ»», and «أعِد» played on
    // the first hearing's lone «قدير»; S1 #10)
    // (…and only when the first hearing followed hardly anything there: a stretch it followed as recitation, written in
    // Latin letters by the second ear, keeps its «أعِد», RV 12-15 #3)
    if (!o.right && !/\p{Script=Arabic}/u.test(o.heard) && (o.heard.match(/\p{L}{2,}/gu) ?? []).length >= 3 && this.followedFew()) return 'talk (second ear: another language)';
    return o.right ? `second ear: ${o.why}` : '';
  }

  /** The first hearing followed one word at most in the stretches judged (since guardFrom). */
  private followedFew(): boolean {
    const g = this.guardFrom();
    return !g || this.tracker.matched - (g.matched ?? 0) <= 1;
  }

  /** The turn a «أعِد» was waiting in is gone (the connection dropped, a forced handover): so is the wait. */
  private earDrop() {
    if (this.earWait) clearTimeout(this.earWait.timer);
    this.earWait = null;
  }

  /** The «أعِد» waited for the second ear (its words of the last stretch came, or EAR_WAIT_MS passed): dropped or
   *  played now, and the generation's end, kept meanwhile, is taken up. */
  private earDecide() {
    const w = this.earWait;
    if (!w) return;
    clearTimeout(w.timer);
    this.earWait = null;
    const redo = this.redoWord(normalizeTranscript(cleanSpoken(this.teacher)));
    if (redo && this.earWaiting()) this.ev.onEvent('second ear: no words in time');
    const why = redo ? this.redoEar(false) : '';
    // what the second ear added to the time a «أعِد» takes (feedback speed is the user's first priority): kept with the session
    this.ev.onEvent(`second ear: «أعِد» waited ${Date.now() - w.at} ms, ${why ? 'dropped' : 'played'}`);
    if (why) {
      this.mutedWhy = why;
      this.muted = true;
      this.pending = [];
    } else if (!this.voiced && !this.muted && cleanSpoken(this.teacher)) this.voice(redo);
    for (const m of w.ended) this.handle(m);
  }

  /** The run of stretches a «أعد» now would judge (backTo): back from the last one over those that did not read right,
   *  30 s at most; `r`: the tracker's reading of them, `was`: the word that was due if they took him back to an ayah
   *  behind (-1: none). Reads only: backTo moves his place after. null: no stretch cut in this range. */
  private redoRun() {
    const t = this.tracker;
    const mine = this.cuts.filter((c) => c.of === t.ayat);
    let k = mine.length - 1;
    if (k < 0) return null;
    for (let i = k; i >= 0; i--) {
      const r = t.since(mine[i].m, mine[i + 1]?.m.trail);
      if ((i < mine.length - 1 && !r.broke) || Date.now() - mine[i].at > 30_000) break;
      k = i;
    }
    // the stretch it judges took the tracker back to an ayah behind him that opens like the words due: the «أعد» says
    // that was no return but the slip. His place is the word that was due (tracker.undoBack)
    return { mine, k, r: t.since(mine[k].m), was: t.wentBackSince(mine[k].m) };
  }

  /** The second ear's say on a «أعِد» no other guard muted (earMute), its reading taken once. LOG ONLY besides: a
   *  «أعِد» that would point to nothing (pointsNowhere) is noted `would mute: nothing to point to`, and still played. */
  private redoEar(waitEar: boolean): string {
    const o = this.earOpinion();
    const why = this.earMute(o);
    // (the log-only check runs once the «أعِد» plays, in voice(): nothing extra before the word, RV 12-15 #6)
    this.nowhereDue = why ? null : { o, waitEar, gen: this.genAt };
    return why;
  }

  /** The «أعِد» just started playing: note it if it pointed to nothing (pointsNowhere, log only). The tracker and the
   *  cuts are as redoEar saw them: nothing moved in between (voice() follows in the same call, backTo comes later). */
  private noteNowhere() {
    const d = this.nowhereDue;
    this.nowhereDue = null;
    if (!d || d.gen !== this.genAt || !this.pointsNowhere(d.o, d.waitEar)) return;
    const last = this.cuts.at(-1);
    this.ev.onEvent(`would mute: nothing to point to (last cut ${last ? Date.now() - last.at : -1} ms ago, heard=${this.heardWords})`);
  }

  /** Out of salat: a «أعِد» now would point to nothing. No word was written of the stretches it judges (redoRun: the
   *  last one, and those before it that did not read right; Latin counts as written), nothing in them was passed over,
   *  said wrong or taken back to an ayah behind, and the second ear, when it read them, did not find them wrong. The
   *  owner's rule: «أعد» only on a real word unread or misread, never on silence or nothing. 11-27 20:57, 44 s
   *  (events-review 11-28, bug 5): «أعِد» on «» after his «افتح» was answered by the fath (no generation: his «مم، افتح»
   *  stayed «heard», so «nothing heard» did not hold), four stretches Google wrote no word of, and a reconnect.
   *  LOG ONLY (B5, 12-15): «no word written YET» is all that can be known when the «أعِد» comes. Google's input
   *  transcription has no end marker and no ordering with the model's output (API reference, BidiGenerateContent-
   *  Transcription), and in the pinned replays the transcript of the stretch judged came 3.0 s AFTER a played «أعِد»
   *  (n1-ear4 s3-2252, 218.8 s, «وأنت من الكافرين», the ear hearing «الظالمين»). Muting would need a wait, and a real
   *  «أعِد» is never delayed (owner). Not in salat, a lesson or an exam, nor with no stretch cut in this range.
   *  `waitEar`: the ear's reading on its way is waited for (whyMute: earWait does), or no longer (earDecide). */
  private pointsNowhere(o: ReturnType<RecitationSession['earOpinion']>, waitEar: boolean): boolean {
    if (this.praying || this.exam || this.lesson) return false;
    if (o === 'wait') return !waitEar;
    if (o && !o.right) return false;
    const run = this.redoRun();
    return !!run && run.r.brk < 0 && run.was < 0 && !run.mine.slice(run.k).some((c) => c.said.trim() || c.wrote);
  }

  /** A «أعد» was played: the word he must go back to is where the stretches it judges left the text (tracker.since),
   *  over the run of stretches up to now that did not read right, 30 s back at most. A fath he asks for starts there
   *  (11-09 23:02: «ما يافكون» after «قالوا يا موسى إما أن تلقي…» said for 26:42; 23:10: «كذلك» after «وزروع ونخل كريم»
   *  said for 26:58), and so does the next session. Returns what the why-answer needs: the words heard in those
   *  stretches, the mushaf's from where they began, and the first words not followed. */
  private backTo(): { heard: string; printed: string; where: string; missed: string; at: number } | null {
    const t = this.tracker;
    const run = this.redoRun();
    if (!run) return null;
    const { mine, k, r, was } = run;
    const brk = was >= 0 ? t.undoBack() : r.brk;
    if (was >= 0) this.ev.onEvent(`went back on a slip: his place stays ${this.where(t.ayahAt(brk))}`);
    else if (brk >= 0) t.slipAt(brk);
    const heard = mine.slice(k).map((c) => c.said.trim()).filter(Boolean).join(' ');
    // (from where he began when nothing was followed before: a place just opened, he began further on: since().start)
    const from = was >= 0 ? brk : brk >= 0 ? Math.min(r.start, brk) : r.start;
    const to = Math.min(from + 30, t.ayahEnd(Math.max(was >= 0 ? from : t.at() - 1, brk, from)));
    const first = t.ayahAt(from);
    const name = first ? (this.deps.mushaf.surahs.find((x) => x.no === first.s)?.name_ar ?? String(first.s)) : '';
    return {
      heard,
      printed: t.printed(from, to),
      where: first ? `سورة ${name}، الآية ${first.a}` : '',
      missed: brk >= 0 ? t.printed(brk, Math.min(brk + 4, t.ayahEnd(brk))) : '',
      at: brk,
    };
  }

  /** «26:70» of an ayah, for the events. */
  private where(a?: Ayah): string {
    return a ? `${a.s}:${a.a}` : '?';
  }

  /** «افتح» as the first transcript wrote it, from a sound that can hardly hold the word: the whole stretch is under
   *  300 ms of voice, or its last sound (what follows the last pause inside it) is voice under 0.65 of his own level
   *  that went on from his words before it with no pause. Returns how it is thin, '' when it is not (a clear request,
   *  or a low one after he stopped: the fath at once, as ever), when there is no second ear to ask, or when the last
   *  cut is not this request's. (Not the last sound's own ms of voice: his whispered «افتح افتح» after a pause, 11-09
   *  23:02 at 340 s, is one frame over the voice line, and a real request.) `open`: its stretch is the one still being
   *  said, measured so far (FATH_CUT_WAIT_MS). */
  private thinFath(): { thin: string; open: boolean } {
    const c = this.cuts.at(-1);
    // the request's stretch still open (FATH_CUT_WAIT_MS): the turn reopened after the last cut (its answer ended) and
    // the mic has had voice since, which is what Google wrote now (while the turn is closed nothing new is sent to it)
    const open = !this.closing && this.stretchVoiced > 0;
    // (an ear that is off is no ear: its «nothing» would refuse every quiet «افتح» for its minute off, T1 12-15 #5)
    if (!this.deps.ear || this.deps.ear.off?.() || (!open && (!c || Date.now() - c.at > FATH_STRETCH_MS))) return { thin: '', open };
    const voiced = open ? this.stretchVoiced : this.cutVoiced;
    const t = open ? { level: this.tail.voiced ? this.tail.level / (this.tail.voiced / 100) : 0, gap: this.tail.gap } : this.cutTail;
    const own = this.seg.ownLevel, of = open ? ', its stretch not cut yet' : '';
    if (voiced < FATH_THIN_MS) return { thin: `${voiced} ms of voice${of}`, open };
    if (own && t.level < own * FATH_QUIET && t.gap < FATH_PAUSE_MS) return { thin: `voice at ${(t.level / own).toFixed(2)} of his level, ${t.gap} ms after his words${of}`, open };
    return { thin: '', open };
  }

  /** «افتح» with no place known yet: no fath can be played, and the teacher, told by the prompt that the app plays it,
   *  said nothing (12-15 21:24 s1: «افتح», then silence; he left at 9 s and started again: T1-sessions-1215 FAULTS #4).
   *  The teacher says the fixed line NO_PLACE_LINE, once for the stretch (its words come in pieces). Not on a thin
   *  stretch (thinFath: the transcription may have made the word up), nor in salat, nor over a recording. */
  private fathNowhere() {
    if (this.stopped || this.praying || this.fathClip || this.mushafAudio || this.myVoice) return;
    const of = this.stretchOf();
    if (this.nowhereOf === of || this.nowhereWait?.of === of) return;
    // (RV17 F1) the stretch's words come in pieces: «افتح» may be the head of «افتح سورة الملك». The line waits
    // NOWHERE_SETTLE_MS for the rest of the stretch; any word other than the bare request takes it back (in handle).
    // Only the no-place line waits: no fath and no «أعِد» is ever asked here.
    const timer = setTimeout(() => this.nowhereSettled(of), NOWHERE_SETTLE_MS);
    this.nowhereWait = { of, timer };
  }

  /** The stretch of a bare «افتح» has settled: Google acknowledged its cut (ACTIVITY_END: its words always come before
   *  that), or NOWHERE_SETTLE_MS passed. The line goes now, before the model answers the stretch: sent 600 ms late, it
   *  interrupted the model's silent turn and was said only after his next stretch, ~3 s later (live s1, 2 of 2 runs). */
  private nowhereSettled(of: number) {
    if (this.nowhereWait?.of !== of) return;
    clearTimeout(this.nowhereWait.timer);
    this.nowhereWait = null;
    if (this.stopped || this.praying || this.fathClip || this.mushafAudio || this.myVoice || this.tracker.current() || this.exam) return;
    this.nowhereSay(of);
  }

  /** The stretch new words belong to: the one cut last while the turn is held, else the one he is in. */
  private stretchOf(): number {
    return this.cutCount + (!this.closing && this.stretchVoiced > 0 ? 1 : 0);
  }

  private nowhereSay(of: number) {
    if (this.nowhereOf === of) return;
    this.nowhereOf = of;
    const { thin } = this.thinFath();
    if (thin) {
      this.ev.onEvent(`fath asked with no place known (${thin}): nothing said`);
      return;
    }
    this.ev.onEvent(`fath asked with no place known: «${NO_PLACE_LINE}»`);
    this.send({ realtimeInput: { text: `(ملاحظة آلية من التطبيق: طلب القارئ الفتح، ولم يحدّد التطبيق موضعه بعد، فلم يفتح عليه. قل هذه الجملة وحدها كما هي، ثم اسكت: «${NO_PLACE_LINE}»)` } });
  }

  /** The thin stretch's «افتح» is played only when the second ear, which heard the same stretch, wrote a request for
   *  the fath too (its words are waited for, EAR_WAIT_MS at most). Nothing from it, or other words: the transcription
   *  made the word up, nothing is played, and he may say it again. */
  private async fathIfHeard(thin: string, open: boolean) {
    const of = this.cutCount + (open ? 1 : 0); // (a stretch not cut yet is the one its cut will count)
    if (this.fathDoubted === of) return; // (the stretch's words come in pieces)
    this.fathDoubted = of;
    const at = Date.now(), said = plain(this.you).trim();
    for (let i = 0; i < FATH_CUT_WAIT_MS / 50 && this.cutCount < of; i++) await new Promise((r) => setTimeout(r, 50));
    if (this.cutCount < of) {
      this.ev.onEvent(`fath asked on «${said.slice(-40)}» (${thin}): not cut in ${Date.now() - at} ms, the second ear has nothing of it: not played`);
      return;
    }
    const c = this.cuts.at(-1);
    for (let i = 0; i < EAR_WAIT_MS / 50 && c?.ear && c.ear.heard === undefined; i++) await new Promise((r) => setTimeout(r, 50));
    const heard = plain(c?.ear?.heard?.text ?? '').trim();
    if (!FATH_ASKED.test(heard)) {
      this.ev.onEvent(`fath asked on «${said.slice(-40)}» (${thin}): the second ear heard ${heard ? `«${heard.slice(-60)}»` : 'nothing'}, no request: not played`);
      return;
    }
    if (this.stopped || this.fathClip || this.mushafAudio || !(this.tracker.at() > 0 || this.exam)) return;
    this.ev.onEvent(`fath asked on «${said.slice(-40)}» (${thin}): the second ear heard it too, ${Date.now() - at} ms`);
    this.lapseSent = false;
    this.askFath('طلب القارئ الفتح');
  }

  /** A mic frame while a fath clip plays (FATH_OVER): his voice clearly above the clip's echo stops the clip; his last
   *  frames go to the teacher (held: the turn the fath closed reopens with them) and to the second ear. */
  private fathOver(data: string, level: number, voiced: boolean) {
    const F = FATH_OVER;
    const o = (this.over ??= { ms: 0, ratios: [], his: [], frames: [], voiced: [] });
    o.ms += 100;
    o.frames.push(data);
    o.voiced.push(voiced);
    if (o.frames.length > F.keep) {
      o.frames.shift();
      o.voiced.shift();
    }
    if (!F.on || this.praying) return;
    const [ref, low] = this.fath.level();
    // the mic's coupling to the clip, from the frames where the clip held one level its last 300 ms (inside a word: the
    // echo's delay does not matter there): the lowest mic/clip seen, as his own voice can only add to it. Unknown until
    // such a frame came (a clip that sounds and no coupling known: no stop; none sounds yet: no echo to expect)
    if (ref >= F.refMin && low >= F.steady * ref) {
      o.ratios.push(level / ref);
      if (o.ratios.length > 100) o.ratios.shift();
    }
    const g = o.ratios.length ? Math.min(...o.ratios) : ref >= F.refMin ? Infinity : 0;
    const line = Math.max(F.min, F.his * this.seg.ownLevel, F.k * g * ref);
    o.his.push(o.ms > F.warmMs && level >= line);
    if (o.his.length > F.of) o.his.shift();
    if (o.his.filter(Boolean).length < F.need) return;
    this.ev.onEvent(`fath clip stopped by his voice (lvl ${level.toFixed(3)}, line ${line.toFixed(3)}, ${o.ms} ms in)`);
    this.overCut = this.cutCount;
    this.overAt = Date.now();
    const { frames, voiced: vs } = o;
    this.over = null;
    for (let i = 0; i < frames.length; i++) this.deps.ear?.feed(frames[i], vs[i]);
    if (this.ready && !this.closing) {
      // (a fath he asked to hear again, «أعد»: the turn is open) his words go at once
      for (const f of frames) this.send({ realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: f } } });
    } else {
      this.held.push(...frames);
      this.heldVoiced.push(...vs);
    }
    this.stopMushaf(); // playFath goes on from its await: fathClip cleared, the turn reopens with what is held
  }

  /** The fath: in salat when the reciter stopped or repeated where they stopped (asking for what follows), out of it
   *  when asked. The words come from the default reciter's recording (fath.ts); only a recording without word timings
   *  for this surah leaves them to the model's whisper. */
  private askFath(what: string, cutDone = false) {
    this.lapseSent = true; // one fath per stop
    if (this.lapseHold) {
      clearTimeout(this.lapseTimer);
      this.lapseHold = null;
    }
    const next = this.tracker.nextPhrase();
    this.ev.onEvent(`fath? (${what}) ${next}`);
    // (cutDone: a salat lapse that cut first, the turn still closed: its activityEnd is sent, none is open)
    if (!cutDone) this.send({ realtimeInput: { activityEnd: {} } });
    this.answered = false;
    this.closing = true;
    this.finishYou();
    clearTimeout(this.hardTimer);
    this.playFath(what, next);
  }

  /** The salat lapse held for the words of the stretch it cut (onMic): decided at the first of its words back (plus
   *  LAPSE_SETTLE_MS), the held turn's end, or LAPSE_VERIFY_MS. No fath when he speaks again or the fath can no longer
   *  play; else the lapse rule again on the place the words gave (none came: the place as it was, as before). */
  private lapseDecide(how: 'words' | 'turn end' | 'timeout') {
    const h = this.lapseHold;
    if (!h) return;
    this.lapseHold = null;
    clearTimeout(this.lapseTimer);
    const ms = Date.now() - h.at;
    const t = this.tracker;
    const no = this.stopped || !this.ready || this.switching ? 'the session is not up'
      : !this.praying || this.noOwnFath ? 'no longer in salat on this screen'
      : this.stretchVoiced > 0 || this.seg.speaking ? 'he speaks again'
      : this.fathClip || this.mushafAudio || this.myVoice || this.longAnswer() ? 'something plays'
      // (an «أعِد» or another reply already played for the held stretch, or a tool on it: a fath would contradict it, RV16b F2)
      : this.lastTeacherAt >= h.at || this.redoPlayedAt >= h.at || this.toolPending || this.afterTool ? 'an answer came for it'
      : !(t.midAyah() && t.leftInAyah() >= 2 && t.onTrack && Date.now() - this.lastRecitedAt < 15000)
        ? `his place is now ${t.current() ? `${t.current()!.s}:${t.current()!.a}` : '?'}${t.midAyah() ? `, ${t.leftInAyah()} left` : ', not mid-ayah'}${t.onTrack ? '' : ', off track'}`
      : '';
    this.ev.onEvent(`lapse hold ${ms} ms (${how}${h.words ? '' : ', no words'}): ${no ? `dropped, ${no}` : 'fath'}`);
    // a drop for anything but his new place arms the rule again: a stray frame (a breath, a knock) in the hold, or a
    // reconnect, must not leave a real stop with no fath while he stays silent (RV16b F1)
    if (no && !no.startsWith('his place is now')) this.lapseSent = false;
    if (!no) this.askFath('توقّف المصلي', this.closing);
  }

  private async playFath(what: string, next: string) {
    const span = await this.fathSpan().catch(() => null);
    if (span?.words) next = span.words; // more than the tracker's when the reciter reads through that waqf mark: to his stop
    if (span && !this.stopped) {
      this.fathClip = true;
      this.over = null; // (FATH_OVER) a new clip: its own frames
      this.send({ realtimeInput: { text: `(ملاحظة آلية من التطبيق: ${what}. فتح عليه التطبيق بصوت القارئ المسجّل بهذه الكلمات: «${next}». لا تقل شيئاً، واسمعه يكمل.)` } });
      this.ev.onEvent(`fath clip ${span.reciter} ${span.start.toFixed(2)}–${span.end.toFixed(2)}${this.fath.ready(span) ? '' : ' (not prefetched)'}`);
      this.ev.onTeacher(next, next);
      this.lastTeacherAt = this.lastActiveAt = Date.now();
      // a fath runs to the reciter's stop, however far (al-Kouchi: half last under 6 s, one in ten over 15 s, the
      // longest 88 s: the first waqf mark of 24:59 is on its 49th word): a long one says so on the screen, and a tap
      // ends it (stopMushaf) instead of ending the session
      const long = span.end - span.start > FATH_TAP_S;
      if (long) this.ev.onMushafAudio(`${span.reciter} · فتح`);
      let played = false;
      try {
        played = await this.fath.play(span, VOICE_GAIN);
      } catch (e) {
        this.ev.onEvent('fath clip failed: ' + String(e).slice(0, 80));
      }
      if (long) this.ev.onMushafAudio(null);
      this.fathClip = false;
      this.fathClipEnd = Date.now();
      // what he heard last, and where a fath took him: only a clip that sounded (one stopped while it downloaded, or
      // that failed, is not his «أعد»'s to replay nor «أكمل»'s to go on from: RV 12-15 #2)
      if (played) {
        this.heardLast = { kind: 'fath', span, words: next, at: Date.now() };
        this.fathEnd = span.to ? { s: span.s, a: span.to.ayah, w: span.to.word } : null;
      }
      if (!this.stopped) this.reopen();
      return;
    }
    this.ev.onEvent('fath: no recording for these words, the model whispers it');
    this.fathPending = true;
    this.send({ realtimeInput: { text: `(ملاحظة آلية من التطبيق: ${what}. قل همساً هذه الكلمات وحدها كما هي مضبوطة، ثم اسكت: «${next}»)` } });
    // the turn reopens by itself when the whisper has been said; this is the net under it. The words now run to the
    // waqf mark however far (the net's 5 s were sized for 10 words at most): a longer whisper is given its time
    this.hardTimer = setTimeout(() => this.reopen(), Math.max(5000, 2000 + next.split(' ').length * 650));
  }

  /** The recording of the fath's words in the reciter's recording, when it has word timings: from the word he needs
   *  (tracker.fathPlace) to the reciter's next stop, never the middle of a jumla (owner 2026-11-13; audio.ts
   *  stopsAfter): the waqf mark the tracker's words end at if he stops there, else on to the next one he stops at, or
   *  to the ayah's end, and past it when he joins the next ayah to it. `words`: the mushaf's words the clip holds. */
  private async fathSpan(): Promise<(Span & { words: string; s: number; to?: WordPlace }) | null> {
    const m = this.deps.mushaf;
    const p = this.tracker.fathPlace();
    if (!p) return null;
    const s = p.ayah.s;
    const r = await phraseSpan(m.key, s, { ayah: p.ayah.a, word: p.word }, { ayah: p.ayah.a, word: p.word + p.count - 1 }, { at: 'word', marks: marksOf(m.quran, s), reciter: this.prefReciter || undefined });
    if ('error' in r || !r.exact || !r.to) return null;
    // an ayah held without word times (scripts/timings: doubted, not yet listened to) plays whole from its start: no
    // fath can be cut from it, the teacher whispers the words
    if (r.from.ayah !== p.ayah.a || (r.from.word ?? 0) !== p.word) return null;
    const to = r.to;
    const words = m.quran
      .filter((x) => x.s === s && x.a >= p.ayah.a && x.a <= to.ayah)
      .flatMap((x) => printedWords(x).slice(x.a === p.ayah.a ? p.word : 0, x.a === to.ayah ? (to.word ?? Infinity) + 1 : undefined))
      .join(' ');
    return { ...r, words, s };
  }

  /** The recording of the ayah he is in, fetched now so that a fath in it starts at once (once per ayah). */
  private prefetchFath() {
    const at = this.tracker.current();
    const m = this.deps.mushaf;
    if (!at || !m || this.exam) return;
    const key = `${m.key}:${at.s}:${at.a}`;
    if (key === this.prefetched) return;
    this.prefetched = key;
    // from the ayah's first word to the reciter's stop after its last one (further than its end where he joins the next
    // ayah to it): every fath that starts in it lies inside
    phraseSpan(m.key, at.s, { ayah: at.a, word: 0 }, undefined, { at: 'word', marks: marksOf(m.quran, at.s), reciter: this.prefReciter || undefined })
      .then((r) => !('error' in r) && r.exact && this.fath.prefetch(r.url, r.start, r.end))
      .catch(() => {});
  }

  // ── the recorded words («أعِد», «سبحان الله») ──
  private loadWord(w: Word): Promise<AudioBuffer | null> {
    let p = this.words.get(w);
    if (!p) {
      p = fetch(`/voice/${WORDS[w].file}.mp3`)
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))))
        .then((b) => this.outCtx!.decodeAudioData(b))
        .then((buf) => (this.wordBufs.set(w, buf), buf))
        .catch((e) => {
          this.ev.onEvent(`voice ${w} failed: ${String(e).slice(0, 60)}`);
          this.words.delete(w);
          return null;
        });
      this.words.set(w, p);
    }
    return p;
  }

  /** Play the recorded word now, if it is loaded (else the model's own voice says it). */
  private sayWord(w: Word): boolean {
    const ctx = this.outCtx;
    const buf = this.wordBufs.get(w);
    if (!ctx || !buf) return false; // not decoded yet: the model's own voice says it this time
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const g = ctx.createGain();
    g.gain.value = WORD_GAIN * this.voiceScale;
    src.connect(g).connect(ctx.destination);
    src.start();
    this.wordEnd = ctx.currentTime + buf.duration;
    this.ev.onSpeaking(true);
    src.onended = () => this.ev.onSpeaking(false);
    return true;
  }

  /** A message of the model's answer arrives: the first one of a generation says which turn it answers: the last one
   *  closed. Or the one before it, when that cut is too fresh for an answer (MIN_ANSWER_MS and the link's round trip):
   *  the message was already on its way when he was cut, or it is the «interrupted» of the answer that the reopen
   *  before this cut cut short. (Whatever was sent since the cut, a note or his typed words, changes nothing to that.)
   *  A generation begins after the turnComplete of the one before; and, should that never come, with output after a
   *  generationComplete, after an «interrupted» (one cut short says no more), or after GEN_GAP_MS of silence: an old
   *  tag is never carried over to a later answer, which would keep the turn closed on its end. */
  private genBegins(sc: { modelTurn?: unknown; outputTranscription?: unknown; generationComplete?: boolean; turnComplete?: boolean; interrupted?: boolean }) {
    const now = Date.now(), g = this.gen;
    const output = !!(sc.modelTurn || sc.outputTranscription || sc.generationComplete);
    if (!output && !sc.interrupted && !sc.turnComplete) return;
    if (sc.interrupted && this.startAt) {
      // (the first «interrupted» after an activityStart is that start's doing: the round trip)
      if (now - this.startAt < 3000) this.linkMs = [...this.linkMs.slice(-3), now - this.startAt];
      this.startAt = 0;
    }
    if (output ? !g || g.ended || g.cut || now - (g.at ?? now) > GEN_GAP_MS : !g) {
      const fresh = MIN_ANSWER_MS + Math.min(LINK_MAX_MS, this.linkMs.length ? Math.min(...this.linkMs) : 0);
      this.gen = { turn: this.closing && now - this.endAt < fresh ? this.turnNo - 1 : this.turnNo, ended: false };
    }
    this.gen!.at = now;
    if (sc.interrupted) this.gen!.cut = true;
    // An «interrupted» with the turn closed, when nothing but his voice went out since the cut (quietCut): only the
    // activityStart before the cut can have cut a generation short, so it is the answer before, however late it comes
    // (a link slower than the window above: X4 12-06; in the 260 logged runs 42 of 42 such were the reopen's, 0-80 ms
    // after an owed cut). Its turnComplete then reopens nothing; no answer of this stretch is touched. (Not after a
    // generationComplete: the turn was due to open on it; an «interrupted» behind one comes from an activityStart.)
    if (sc.interrupted && this.closing && this.quietCut && !this.gen!.ended && this.gen!.turn >= this.turnNo) {
      this.gen!.turn = this.turnNo - 1;
      // (kept with the session: how late the link brought it, so his phone's cases can be counted)
      this.ev.onEvent(`late «interrupted» ${now - this.endAt} ms after the cut: the answer before`);
    }
  }

  /** The end of a generation (generationComplete, turnComplete): is it the end of an answer to a turn before the last
   *  cut? Then it says nothing about the stretch just cut, and the turn stays closed until that stretch is answered
   *  (its own generationComplete, the 1.5 s of no output, or the cut's hard timer), the mic held meanwhile as between
   *  any two stretches. 'drop': nothing more to do with it (a turnComplete whose generationComplete has come, or of an
   *  answer cut short before it said anything: no answer at all, the words heard so far are still to be answered);
   *  'closed': the answer's end is handled as ever (what it said, a «أعِد» and its facts), only the turn is not reopened:
   *  a generationComplete, or the turnComplete of an answer cut short after it began to speak. A «أعِد» is played when it
   *  arrives, as before. of: the generation of an end that waited for the second ear (earDecide), as it was when the
   *  message arrived: the generation in progress now is another one, and is left alone. */
  private staleTurnEnd(sc: { generationComplete?: boolean; turnComplete?: boolean }, of?: GenOf): '' | 'drop' | 'closed' {
    if (!sc.generationComplete && !sc.turnComplete) return '';
    let g = of;
    if (!g && this.gen) {
      g = { ...this.gen };
      if (sc.generationComplete) this.gen.ended = true;
      if (sc.turnComplete) this.gen = null;
    }
    this.endSeen = g ?? null;
    if (!g || g.turn >= this.turnNo || !this.closing) return '';
    const said = this.voiced || this.muted || this.genHadAudio || this.pending.length || cleanSpoken(this.teacher);
    const how = sc.generationComplete || (!g.ended && said) ? 'closed' : 'drop';
    if (how === 'drop' || !this.earWait) this.ev.onEvent(STALE_END); // (one kept for the second ear says so when it is taken up)
    return how;
  }

  /** SPEED.earlyReopen: the turn is closed, Google acknowledged the cut, and the stretch just cut (with the one before
   *  it, which a lagging reply judges too: guardFrom) was read right or followed word for word: the guards would mute a
   *  «أعِد» on it as «breath» or «followed», whatever the second ear says. Not while anything else is awaited or playing
   *  (a tool, a note, a fath, a recording, an answer already begun), nor in salat, a lesson or an exam, nor at a
   *  surah's end or with a phrase left out behind him (leftOut: its «أعِد» is played). '' = wait as before. */
  private followedThrough(): string {
    if (!this.closing || !this.ready || this.switching || this.praying || this.exam || this.lesson) return '';
    if (this.afterTool || this.toolPending || this.fathPending || this.fathClip || this.mushafAudio || this.myVoice) return '';
    if ((this.gen && !this.gen.ended) || this.playing.length || this.noteTurnUntil > Date.now() || this.lapseHold) return '';
    if (this.dataAsk && Date.now() - this.dataAsk.at < DATA_ASK_MS) return '';
    // (words of his written since the last answer: his voice that Google wrote nothing of may be a question; f13-chat)
    if (!this.reciting || this.talkedLast || !this.cuts.at(-1)?.wrote || this.heardWords < 1) return '';
    // (a surah read to its last two words, or the passage he named read to its end: its praise is left to the teacher,
    // as praiseOverRecitation leaves it)
    const t = this.tracker, next = t.ayahAt(t.at() + 1), last = t.ayahAt(t.at() - 1);
    if (!next || !last || next.s !== last.s || this.passageEnds() || this.surahEnded() || this.leftOut()) return '';
    // (nor where the prompt asks for «أحسنت»: he stumbled and read it again right, after a «أعِد» played or by himself,
    // the stretches that praiseOverRecitation lets through: f13-chat 67 s, f14-ahsant 113 s in the pinned replays)
    const g = this.guardFrom(), r = g ? t.since(g) : null;
    if (Date.now() - this.redoPlayedAt < PRAISE_AFTER_REDO_MS || !r || r.broke || r.pass < r.words) return '';
    return this.breathNotSlip() ? 'breath' : this.followedNotSlip() ? 'followed' : '';
  }

  private reopen() {
    if (!this.closing || !this.ready || this.toolPending || this.switching || this.fathClip) return;
    // a data note is being answered: its turn first. This reopen comes back by itself when the wait is over, whoever
    // asked for it (the timers that call it are cleared by other paths: a turn left closed would hold his voice for good)
    const noteWait = this.noteTurnUntil - Date.now();
    if (noteWait > 0) {
      clearTimeout(this.noteTimer);
      this.noteTimer = setTimeout(() => this.reopen(), noteWait + 20);
      return;
    }
    if (this.handoverDue()) {
      clearTimeout(this.idleTimer);
      clearTimeout(this.hardTimer);
      this.fathPending = false;
      this.handOver(false);
      return;
    }
    if (this.held.length > 20) this.ev.onEvent(`reopen after ${this.held.length / 10}s held`);
    clearTimeout(this.idleTimer);
    clearTimeout(this.hardTimer);
    this.fathPending = false;
    this.closing = false;
    this.judged();
    endReading(); // his next stretch: whatever the teacher says now is no translation's reading
    this.send({ realtimeInput: { activityStart: {} } });
    for (const data of this.held) this.send({ realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data } } });
    this.held = [];
    this.heldVoiced = [];
    if (this.noteOnReopen) this.send({ realtimeInput: { text: this.noteOnReopen } });
    this.noteOnReopen = '';
    this.lessonCheck();
  }

  private finishYou() {
    if (this.you) {
      const heard = this.heardOf(this.you);
      const matched = this.tracker.matched - this.youMatched;
      this.recitedLast = heard >= 2 && matched >= heard * 0.6;
      this.talkedLast = heard >= 1 && this.talkIn(this.you) && matched < heard * 0.5;
      this.readLittleLast = heard >= 1 && matched < heard * 0.5; // (optionAsked: talk, whatever its words)
      this.lastYouCount = { heard, matched };
      const words = this.youLine(heard);
      if (!this.redoEcho()) this.ev.onYou(this.you.trim(), true, this.youInMushaf(), words); // trimmed: App's already-shown check missed the untrimmed text, lines twice
      if (words) this.ev.onVerdict?.(words.some((w) => !w.ok || w.d) || matched < heard * 0.8 ? 'doubt' : 'right');
      else if (heard) this.ev.onVerdict?.('talk');
      this.lastAsked = this.you;
      this.lastAskedAt = Date.now();
      if (askedToPlay(this.you) && !(thinPlayRequest(this.you) && this.lastRecitedAt && Date.now() - this.lastRecitedAt < RECITING_MS)) this.playAskAt = this.lastAskedAt; // (a request the teacher may answer after a question back)
      if (this.seeSpent.at === -1) this.seeSpent.at = this.lastAskedAt; // (the stretch that let a show_ayah through, now lastAsked)
      const named = matched < heard * 0.5 ? namedPassage(this.you) : null; // (his own words, not recitation)
      if (named) {
        this.passage = { ...named, of: this.tracker.ayat, hits: this.tracker.hits.length };
        this.ev.onEvent(`passage named: ${named.to !== undefined ? `to ayah ${named.to}` : `${named.count} ayat`}${named.from !== undefined ? ` from ${named.from}` : ''}`);
      }
      if (STANDING.test(plain(this.you)) && namesAnEnd(this.you)) this.standing = this.you; // «في كل مرة آيتين»
      // no word of it followed, and no talk: if its place is opened next and it is read there, its line takes its words (firstWordsRead)
      this.unread = heard >= 2 && matched === 0 && !this.talkedLast && !named && !isTalk(plain(this.you)) ? { text: this.you.trim(), at: Date.now() } : null;
      const first = this.tracker.ayahAt(this.youFrom);
      const end = this.tracker.ayahAt(this.tracker.at() - 1);
      if (matched > 0 || this.recitedLast) {
        const name = first ? (this.deps.mushaf.surahs.find((x) => x.no === first.s)?.name_ar ?? String(first.s)) : '';
        this.lastStretch = { heard: this.you.trim(), printed: this.tracker.printed(this.youFrom, this.tracker.at()), where: first ? `سورة ${name}، الآية ${first.a}` : '' };
      }
      if (first && end && end.s === first.s && this.tracker.at() > this.youFrom) {
        this.lastRead = readRunAfter(this.lastRead, first.s, first.a, end.a);
        const prev = this.runs.at(-1);
        if (prev && prev.s === this.lastRead.s && this.lastRead.from <= prev.to + 1 && this.lastRead.to >= prev.from - 1) this.runs[this.runs.length - 1] = { s: prev.s, from: Math.min(prev.from, this.lastRead.from), to: Math.max(prev.to, this.lastRead.to) };
        else this.runs.push(this.lastRead);
        if (this.readSinceOpen && this.deps.mushaf) this.readPlace = this.place() ?? this.readPlace; // (its run now holds this stretch)
      }
    }
    this.you = '';
    this.youOpening = '';
    this.whyTold = false;
    this.repeatTold = false;
  }

  /** Words heard in a stretch, the isti'adha and basmala he opened it with left out (they are not the mushaf's). */
  private heardOf(text: string): number {
    const n = plain(text).split(/\s+/).filter(isWord).length;
    return Math.max(0, n - this.youOpening.split(' ').filter((w) => w.length >= 2).length);
  }

  private teacherSaid(said: string) {
    this.ev.onTeacher(said, this.tracker.asPrinted(said));
  }

  /** The stretch as printed in the mushaf, when it read right at the tracker's place (user, 2026-10-30: what I say
   *  right is written from the mushaf, fully vowelled; a mistake stays as heard). */
  /** His line as the mushaf writes it: from the first to the last word his stretch reached, each followed or not;
   *  the ayah's number after its last word. Empty when nothing of the stretch was followed. */
  private youWords(hits = this.tracker.hits.slice(Math.min(this.youHits, this.tracker.hits.length)), youFrom = this.youFrom, onTrack = this.youOnTrack): YouWord[] {
    const t = this.tracker;
    if (!hits.length) return [];
    const got = new Set(hits);
    const to = Math.max(...hits) + 1;
    let from = Math.min(...hits);
    // words left out between his last stretch and this one are shown in place too, in doubt, as inside a stretch (user
    // 2026-11-09: «في الكلمات الساقطة يظهرها ويلونها بما يوحي أنه لم يسمعها بيقين»)
    if (onTrack && from > youFrom && from - youFrom <= GAP_SHOWN) from = youFrom;
    const out: YouWord[] = [];
    for (let k = from; k < to; k++) {
      const w = t.wordAt(k);
      if (!w) continue;
      const p = t.printedAt(k);
      out.push({ t: w.text, ok: got.has(k), ...(p && { at: p.id * 1000 + p.k }), ...(w.hafs && got.has(k) && { d: w.hafs }) });
      if (w.num) out.push({ t: w.num, ok: true, ...(p && { at: p.id * 1000 + 999 }) });
    }
    return out;
  }

  /** The words he said before the teacher opened their place have just been read in it (heardBeforeOpen: on the talk
   *  screen with no last place, his first stretch is written before the mushaf is open). 2026-12-05 03:54: «لكن الله يشهد
   *  بما» written at 8 s, open_mushaf at 9 s: nothing told the app he was reciting, «بسم الله، أسمعك» then «وعليكم السلام»
   *  were played over him, and his first four words were never written. The rest of the session is told what the
   *  tracker now knows: he is reciting (the guards on what the teacher says over a recitation, the cut at his breath),
   *  and his line is written from the mushaf: the stretch still open, or the one just closed with nothing followed
   *  (App fills its words in). `m`, `hits`: the tracker when the place was opened, before those words. */
  private firstWordsRead(m: ReturnType<PositionTracker['mark']>, hits: number) {
    const t = this.tracker;
    this.noteRead();
    this.lastRecitedAt = this.firstReadAt = Date.now();
    this.recitedLast = true;
    this.talkedLast = false;
    this.readLittleLast = false;
    this.cutMatched = true;
    this.voiceUnmatched = 0;
    this.cutWords += t.hits.length - hits;
    if (this.heardText) this.heardFrom = m.matched;
    const prior = this.unread && Date.now() - this.unread.at < FIRST_WORDS_MS ? this.unread : null;
    this.unread = null;
    if (this.you.trim() && !isTalk(plain(this.you))) {
      this.youFrom = m.at;
      this.youMatched = m.matched;
      this.youHits = hits;
      this.youOnTrack = false;
      const followed = this.youWords();
      if (!followed.length) return;
      const words = [...this.openingWords(), ...followed];
      this.ev.onYou(this.you.trim(), false, undefined, words);
      this.ev.onVerdict?.(words.some((w) => !w.ok || w.d) ? 'doubt' : 'right');
    } else if (prior) {
      const words = this.youWords(t.hits.slice(hits), m.at, false);
      if (words.length) this.ev.onYou(prior.text, true, undefined, words);
    }
  }

  /** The words just written are the teacher's own small words coming back through the mic: an invitation or a greeting
   *  heard in the last SMALL_ECHO_MS (or still playing), two words or more at the head of a stretch, every one of them
   *  a word of it, and not the mushaf's next words. 2026-12-05 03:54: «بسم الله، أسمعك» played at 10 s and cut by his
   *  voice; «بسم الله.» written as his at 15 s with no voice of his in the recording (the teacher's sound at 9.3–9.8 s of
   *  it), followed as 4:166's «الله» five words behind him, and it stopped the answer then playing («stopped by voice»:
   *  the echo guard knows only the answer playing now, and a stopped one not at all). */
  private smallEcho(t: string): boolean {
    const ws = normalizeTranscript(t).split(' ').filter((w) => w.length >= 2);
    if (ws.length < 2 || ws.length > 6 || this.you.trim()) return false;
    if (normalizeTranscript(this.tracker.nextWords(ws.length)) === ws.join(' ')) return false;
    const now = Date.now();
    const said = [...this.saidLately.filter((x) => now - x.at < SMALL_ECHO_MS).map((x) => x.text), ...(this.spoken ? [this.spoken.text] : [])];
    return said.some((x) => {
      const norm = normalizeTranscript(cleanSpoken(x));
      if (!isInvite(norm) && !GREETS_BACK.test(norm)) return false;
      const own = new Set(norm.split(' '));
      return ws.every((w) => own.has(w));
    });
  }

  /** At the cut: the words followed, or, when none was and he was reciting on track before, the transcript as heard
   *  with every word in doubt. Undefined for talk: the transcript is his line. */
  private youLine(heard: number): YouWord[] | undefined {
    if (this.talkedLast) return undefined; // talk, or a request: his words as heard
    const pre = this.openingWords(); // the isti'adha / basmala he opened with, as said
    const words = this.youWords();
    if (words.length) return [...pre, ...words];
    if (pre.length && !heard) return pre;
    if (!heard) return undefined;
    // recitation found elsewhere is written from the mushaf; «(تلاوة لم أتابعها)» only when he was reciting on track
    // before (nothing followed yet: «افتح المصحف», «سورة الشعراء» were written so, 11-08 23:00 and the requests test)
    const found = this.elsewhere(normalizeTranscript(plain(this.you)).split(' ').filter((w) => w.length >= 2));
    return found ?? (this.youOnTrack ? [{ t: UNFOLLOWED, ok: false }] : undefined);
  }

  /** Recitation not followed at his place: the mushaf's own words where it is found in the whole mushaf (all in doubt:
   *  it is not his place), never Google's letters (user 2026-11-08: «هل نأمن من خلط ما ليس بصحيح بالكتابة المصحفية»;
   *  15:52 «ألم تر أن الله يسجد له…» was shown as heard). */
  private elsewhere(heard: string[]): YouWord[] | undefined {
    const m = this.deps.mushaf;
    if (!m || heard.length < 3) return undefined;
    this.locator ??= new MushafLocator(m.quran);
    const found = this.locator.locate(heard, undefined, true);
    if (!found) return undefined;
    const t = new PositionTracker();
    t.setRange(rangeFrom(m.quran, found.ayah.s, found.ayah.a));
    const rest = heard.slice(found.from);
    t.feed(rest.join(' ') + ' ');
    // the place must read like what was heard: most words exact and in order there, or nothing is shown from it
    if (t.hits.length < 3 || t.exact < rest.length * 0.7 || !t.onTrack) return undefined;
    const out: YouWord[] = [];
    for (let k = Math.min(...t.hits); k <= Math.max(...t.hits); k++) {
      const w = t.wordAt(k);
      if (!w) continue;
      out.push({ t: w.text, ok: false });
      if (w.num) out.push({ t: w.num, ok: false });
    }
    return out.length ? out : undefined;
  }
  private youInMushaf(): string | undefined {
    const from = this.youFrom;
    const to = this.tracker.at();
    const heard = this.heardOf(this.you);
    if (from < 0 || to <= from || heard < 2 || !this.tracker.onTrack) return undefined;
    const matched = this.tracker.matched - this.youMatched;
    if (matched < heard * 0.8 || to - from > heard + 3) return undefined;
    return this.tracker.printed(from, to);
  }

  // ── server messages ────────────────────────────────────────────────────
  private handle(msg: any) {
    this.lastServerAt = Date.now();
    const sc0 = msg.serverContent;
    // a salat lapse waiting for the words of the stretch it cut: their first ones (settled), or the held turn's end (once
    // this message is handled: the turn reopened, so the end was that stretch's answer, not a stale one)
    const hold = this.lapseHold;
    if (hold && sc0?.inputTranscription?.text?.trim() && !hold.words) {
      hold.words = true;
      clearTimeout(this.lapseTimer);
      this.lapseTimer = setTimeout(() => this.lapseDecide('words'), Math.max(0, Math.min(LAPSE_SETTLE_MS, hold.at + LAPSE_VERIFY_MS - Date.now())));
    }
    if (hold && (sc0?.generationComplete || sc0?.turnComplete))
      setTimeout(() => this.lapseHold === hold && !this.closing && this.lapseDecide('turn end'), 0);
    if (sc0?.inputTranscription?.text?.trim() || sc0?.generationComplete || sc0?.turnComplete || msg.toolCall) {
      this.lastAliveAt = Date.now();
      this.cutsSinceAlive = 0;
      if (!this.deafProbe) this.deadDrops = 0; // (on trial, a scrap is no answer: PROBE_VOICE_MS)
    }
    if (this.deafProbe) this.probe(sc0);
    if (msg.sessionResumptionUpdate?.resumable && msg.sessionResumptionUpdate.newHandle) {
      this.resumeHandle = msg.sessionResumptionUpdate.newHandle;
    }
    if (msg.goAway) {
      const old = this.ws;
      if (old) {
        old.onclose = null;
        old.close();
      }
      this.ready = false;
      this.reconnect('goAway');
      return;
    }
    // (RV17 F1) a bare «افتح» waiting for its stretch to settle: the ack of its cut says all its words are in
    if (msg.voiceActivity?.type === 'ACTIVITY_END' && this.nowhereWait) {
      const of = this.nowhereWait.of;
      setTimeout(() => this.nowhereSettled(of), 0); // (once this message is handled)
    }
    if (msg.voiceActivity?.type === 'ACTIVITY_END' && this.closing && !this.fathPending) {
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => this.reopen(), 1500);
      // (once this message is handled; the stretch's transcript came before its ack in every logged live run)
      if (SPEED.earlyReopen) {
        const turn = this.turnNo;
        setTimeout(() => {
          const why = turn === this.turnNo ? this.followedThrough() : '';
          if (!why) return;
          this.ev.onEvent(`reopen at once: ${why}`);
          this.reopen();
        }, 0);
      }
    }
    if (msg.toolCall?.functionCalls) {
      this.quietCut = false; // (an answer that calls a tool may be cut short by the tool's own answer: genBegins)
      const names: string[] = msg.toolCall.functionCalls.map((c: { name: string }) => c.name);
      // with its arguments: 11-09 22:51 logged «tool set_option» twice and nothing tells what the model asked for
      const args = msg.toolCall.functionCalls.map((c: { args?: unknown }) => (c.args && Object.keys(c.args).length ? JSON.stringify(c.args).slice(0, 80) : '')).filter(Boolean);
      this.ev.onEvent('tool ' + names.join(',') + (args.length ? ' ' + args.join(' ') : ''));
      this.toolWaitMs = names.every((n) => QUICK_TOOLS.has(n)) ? 2500 : 8000;
      // a lookup can take seconds: no timer may reopen the turn (that would cancel the answer)
      this.afterTool = true;
      this.toolPending = true;
      clearTimeout(this.idleTimer);
      clearTimeout(this.hardTimer);
      this.onTools(msg.toolCall.functionCalls);
    }

    const sc = msg.serverContent;
    if (!sc) return;
    if (!msg.endOf) this.genBegins(sc); // (not an end taken up after the second ear's wait: its generation is known)
    if (sc.inputTranscription?.text) {
      const t: string = sc.inputTranscription.text;
      // the teacher's own invitation or greeting, heard again through the mic: not his words (smallEcho)
      const echo = ARABIC.test(t) && this.smallEcho(t);
      const wrote = this.cuts.at(-1);
      if (wrote && !echo && /\p{L}/u.test(t)) wrote.wrote = true; // (Latin too: words, even when nothing reads them)
      if (echo) this.ev.onEvent(`echo of the teacher's own words, not his: «${t.trim()}»`);
      if (echo) {
        if (/بسم/.test(normalizeTranscript(t))) this.openedAt = Date.now(); // (were it his basmala after all, its tail is still the opening's)
      } else if (ARABIC.test(t)) {
        this.chunkText = t;
        this.ev.onHeard();
        this.cutsUnheard = 0;
        if (!this.you) {
          this.youFrom = this.tracker.at();
          this.youMatched = this.tracker.matched;
          this.youHits = this.tracker.hits.length;
          this.youOnTrack = this.tracker.onTrack && this.tracker.matched > 0; // nothing followed yet: no recitation to go on from («افتح المصحف» was written «(تلاوة لم أتابعها)»)
        }
        if (!this.heardText) this.heardFrom = this.tracker.matched;
        this.skipGapMs = this.lastRecitedAt ? Date.now() - this.lastRecitedAt : 0;
        this.skipUnmatched = this.heardWords - (this.tracker.matched - this.heardFrom);
        // the isti'adha / basmala heading the chunk are no ayah words: off the tracker (whose «الله», «الرحمن» matched
        // anywhere near, and whose locate found 27:30), and the recitation they open keeps the recitation's short pauses
        // (11-08 23:00 and 23:02: after the basmala, 28–44 s stretches cut as talk)
        const open = this.opening(t);
        if (open) this.youOpening = `${this.youOpening} ${open.text}`.trim();
        let ayahWords = open ? open.rest : t;
        // a chunk of the prayer's own words is no ayah (the takbir that opens the salat too): off the tracker and out of
        // the words that find his place (11-10 19:01, 129 s and 199 s: «سمع الله لمن حمده، الله أكبر», «الله أكبر» and
        // al-Fatiha's head placed as 2:215, «…منه اكبر عند الله والفتنه اكبر…»)
        if (this.salatWords(ayahWords)) ayahWords = '';
        // (every word of two letters counts here, a «يا» too: what the «nothing heard» guard goes by. R2's runs of 11-10
        // 12:41 replayed: a real «أعد» whose only new words were «يا» was muted as said on nothing when it did not)
        const chunkWords = plain(t).split(/\s+/).filter((w) => w.length >= 2).length;
        // the mushaf's word due at his place: «أعدّ الله لهم» (9:89, 33:35…) cut after its first word is no «أعد» of his
        if (!this.you.trim()) this.dueWord = normalizeTranscript(this.tracker.nextPhrase()).split(' ')[0] ?? '';
        const before = this.tracker.save();
        this.tracker.strict = this.praying; // (in salat nothing is taken as read that was not written so: reference.ts)
        let moved = ayahWords.trim() ? this.tracker.feed(ayahWords + ' ') : false;
        // the words this chunk followed: its hits (a stretch the tracker placed further on, a skip or a move, adds hits
        // but no `matched`: counted as none, every such move read as «weak», cut his next stretch as talk: 20–24 s)
        const chunkHits = () => Math.max(0, this.tracker.hits.length - before.hits);
        // talk or a request that matched a word or two of the mushaf here and there: taken back, not his place
        const talkBack = (this.talkIn(this.you + t) && isTalk(plain(t)) && chunkHits() < chunkWords * 0.6) || FATH_ONLY.test(plain(t).trim()) || (REPEAT_ME.test(plain(t).trim()) && this.dueWord !== 'اعد');
        // ...and, before any word of his was followed, one word matched at the end of a stretch of four or more that
        // followed nowhere: no recitation begun (11-24 20:00, 23-28 s, Ṣād's page open: «كن مستعدا للسورة جيدا كلها حتى
        // لا تخطئ في شيء», its «في» followed as 38:1's «فِے»; «a word of his was followed» then held for the whole
        // session, and the «أعِد» on his first sounds, which «nothing followed yet» mutes, was played at 95 s)
        const stray = !this.everFollowed && !talkBack && !open && before.matched === 0 && chunkHits() === 1 && this.tracker.hits.length - this.youHits === 1 && this.heardOf(this.you + t) >= 4;
        if ((talkBack || stray) && chunkHits() > 0) {
          this.tracker.restore(before);
          moved = false;
        }
        // words a cut inside his voice split from the phrase they end, read where they continue (tracker.splitRest)
        const split = this.tracker.splitRead;
        this.tracker.splitRead = null;
        if (split && moved) this.ev.onEvent(`split by a cut inside his voice: «${split.said}» read as «${this.tracker.printed(split.from, split.to)}»`);
        this.countFarsh();
        this.reveal(moved);
        if (moved) this.followLine(before.hits);
        this.heardWords += chunkWords;
        const got = chunkHits();
        if (got > 0) this.noteRead();
        if (got > 0) [this.judgedFollowed, this.followedPos, this.talkAfter] = [this.judgedFollowed + got, this.tapePos, 0];
        else this.talkAfter += chunkWords;
        this.skipWords = got;
        this.cutWords += got;
        // Recitation is words followed, not a place moved: re-reading the ayah just before his place brings the tracker
        // back where it was (11-09 campaign: 26:1 again after a resume at 26:2 read as talk, the next stretches 16–20 s).
        // One common word of four or more matched near the opened page is no place (2026-11-08 02:44: «من» inside 25:12
        // while he read 19:49, so the app never looked for him).
        const recited = got >= 2 || (got === 1 && chunkWords < 4);
        if (recited) {
          this.prefetchFath();
          this.lastRecitedAt = Date.now();
          this.reciting = true;
          this.deps.ear?.warm?.(); // (the second ear listens from his first followed words on)
          if (this.praying) this.remember(ayahWords);
          // (followed at his confirmed place: words heard elsewhere before this are no part of a move he makes next)
          else if (this.tracker.matched >= 6 && !this.twin) this.unplaced = [];
          this.guessPlace(ayahWords, before.hits);
          this.extendReference();
        } else {
          if (open) this.reciting = true;
          // (not right after a «أعد»: he is going back to read it again, and words not followed yet, with no word of talk
          // among them, are that: the stretch keeps the recitation's short pauses, or the next verdict comes 15–20 s late)
          else if (t.trim().split(/\s+/).length >= 2 && !(Date.now() - this.redoPlayedAt < REDO_HOLD_MS && !isTalk(plain(t)))) this.reciting = false;
          // in salat, or before his place is confirmed (he reads far from where the range was opened), or with no
          // place at all (02:43: no resume, three right stretches of 19:49–50, nothing placed)
          // ...or after a slip into a similar passage, whatever was followed before: reading on there is a move
          // (and with his place confirmed: a slip there is recorded as one (twinOf), a new place begun at an ayah's first
          // word is followed (findPlace, freshMove); 12-05 03:21)
          [this.hitsBefore, this.chunkNow] = [before.hits, ayahWords];
          if (ayahWords.trim() && !talkBack && this.leftFor && this.backPastLeft(ayahWords)) {
            // (back in the surah he left, past the rest of his ayah: his place is there again, and the «أعِد» asked)
          } else if (ayahWords.trim() && !talkBack && (this.praying || !this.exam)) this.findPlace(ayahWords, before.matched);
          [this.hitsBefore, this.chunkNow] = [null, ''];
        }
        // his words read at his place again: the slip into the similar passage is over (what was heard of it too)
        if (got >= 2 && this.twin) {
          this.twin = null;
          if (!this.praying) this.unplaced = [];
        }
        if (this.lesson?.waiting) this.lesson.heard += t + ' ';
        if (this.exam && ayahWords.trim()) this.examElsewhere(ayahWords); // common words may move the tracker a little: judge the stretch
        if (this.tracker.skipped) this.reportSkip(this.tracker.skipped);
        if (recited) {
          // this stretch's voice is explained; his pace (pauses included, and voiced) from the chunks followed lately
          this.cutMatched = true;
          this.voiceUnmatched = 0;
          const last = this.paced.at(-1);
          if (last && last.cut === this.cutCount) last.words += got; // another chunk of the same stretch
          else this.paced = [...this.paced.filter((p) => Date.now() - p.at < 90_000), { at: Date.now(), cut: this.cutCount, words: got, voiced: this.cutVoiced }];
        }
        // (words written now with no voice on the mic since the answer began were said before it: the frames held while
        // the turn was closed go out at the reopen and come back late. 12-05 03:54: «أنزل إليك», said at 8-9.6 s, written at
        // 11 s over «بسم الله، أسمعك», and the invitation's echo written at 13 s over the next answer: «stopped by voice»
        // twice, the recording silent from 8.6 s on, W6)
        if (this.longAnswer() && this.spokeOver(t) && this.micLoud >= SPOKE_OVER_FRAMES) {
          this.bargeIn();
          this.seg.credit(500); // his words before the stop belong to this stretch
        }
        this.you += t;
        this.heard += t.length;
        this.heardText += t;
        const cut = this.cuts.at(-1);
        if (cut) cut.said += t;
        // he is speaking (reciting where the tracker cannot follow yet counts too: 2026-10-30 07:15 the session
        // ended «after 3 minutes without recitation» while he recited 23:52–62 from a place opened at 23:81)
        if (plain(this.you).trim().split(/\s+/).length >= 3) this.lastActiveAt = Date.now();
        // «افتح»: the exact words come from the app, so the teacher never says them from memory
        // up to 4 words, or up to 8 when none of them is recitation («لا لا، افتح بعد ذلك» was missed, 2026-11-02 21:10)
        const youWords = plain(this.you).trim().split(/\s+/).length;
        if (FATH_ASKED.test(plain(this.you).trim()) && !SCREEN_ASKED.test(plain(this.you).trim()) && (youWords <= 4 || (youWords <= 8 && this.tracker.matched === this.youMatched))) {
          if (this.tracker.at() > 0 || this.exam) {
            const { thin, open } = this.thinFath();
            if (thin) void this.fathIfHeard(thin, open);
            else {
              this.lapseSent = false;
              this.askFath('طلب القارئ الفتح');
            }
          } else if (FATH_ONLY.test(plain(this.you).trim()) && !this.tracker.current()) this.fathNowhere();
        }
        // (RV17 F1) «افتح» came first, and more words follow within NOWHERE_SETTLE_MS («افتح سورة الملك», in this
        // stretch or the next): a request to open a place, the model's to answer with open_mushaf. The fixed no-place
        // line waiting for them is not sent.
        if (this.nowhereWait && !FATH_ONLY.test(plain(this.you).trim())) {
          clearTimeout(this.nowhereWait.timer);
          this.nowhereWait = null;
        }
        // talk, not recitation: under half its words followed (a stray «ما» or «قلت» is in the mushaf too)
        const talk = this.tracker.matched - this.youMatched <= Math.floor(youWords / 2);
        const asks = plain(this.you).trim();
        if ((WHY_REDO.test(asks) || (WHY_BARE.test(asks) && !WHY_FATH.test(asks) && Date.now() - this.redoPlayedAt < WHY_AFTER_MS)) && youWords <= 8 && talk && this.redoFacts && !this.whyTold) {
          this.whyTold = true; // once a stretch (it comes in pieces: each one sent the note again)
          this.whyAt = Date.now();
          this.explainRedo();
        }
        this.askedData(asks, youWords, talk);
        if (REPEAT_ME.test(plain(this.you).trim()) && this.dueWord !== 'اعد' && !this.repeatTold) {
          this.repeatTold = true; // once a stretch
          this.repeatHeard();
        }
        if (PLAY_ME.test(plain(this.you).trim()) && youWords <= 6 && talk && this.judgedAudio) {
          const sec = this.playMyVoice('طلب القارئ');
          if (sec) {
            this.send({ realtimeInput: { text: `(ملاحظة آلية من التطبيق: طلب القارئ سماع ما قاله، فيشغّل له التطبيق تسجيل المقطع الذي حكمتَ عليه (${Math.round(sec)} ثوانٍ). لا تقل شيئاً، وما يصلك بعده كلامه الجديد.)` } });
          }
        }
        if (CONTINUE_ME.test(plain(this.you).trim()) && talk) void this.continueIfAsked();
        const said = plain(this.you);
        // «يكفي», «صافي»: talk, not an ayah that has «حسبك» in it (8:64) or the like
        if (this.lesson && asked(said).stop && this.tracker.matched - this.youMatched <= 1) this.endLesson(`«${said.trim().slice(0, 30)}»`);
        // (not the «الله أكبر» of the ayah he is reciting, followed in order: 29:45, 9:73, 40:9 in Warsh started a salat)
        if (!this.praying && TAKBIR.test(said) && !this.tracker.readPhrase(TAKBIR, this.youHits, this.youFrom))
          this.setPraying(true, '(ملاحظة آلية من التطبيق: كبّر تكبيرة الإحرام، فهو الآن في الصلاة. طبّق قواعد الصلاة، ولا تقل شيئاً الآن.)');
        else if (this.praying && TASLIM.test(said))
          this.setPraying(false, '(ملاحظة آلية من التطبيق: سلّم المصلي وانتهت صلاته. اسكت ولا تقل شيئاً، واسمعه إن كلّمك.)');
        const followed = this.youWords();
        const words = followed.length ? [...this.openingWords(), ...followed] : followed;
        if (!this.redoEcho()) this.ev.onYou(this.you.trim(), false, undefined, words);
        if (words.length) this.ev.onVerdict?.(words.some((w) => !w.ok || w.d) ? 'doubt' : 'right');
      } else if (/\p{L}{2,}/u.test(t)) {
        // (kept for an open_mushaf that answers it: otherTongue; the last of a long talk is enough)
        this.foreign = { text: `${this.foreign && Date.now() - this.foreign.at < FOREIGN_MS ? this.foreign.text + ' ' : ''}${t.trim()}`.slice(-300), at: Date.now() };
        this.heardLatin(t);
      }
    }
    if (!this.genAt && (sc.outputTranscription?.text || sc.modelTurn?.parts?.length)) this.genAt = Date.now();
    for (const part of sc.modelTurn?.parts ?? []) {
      if (part.inlineData?.data) {
        clearTimeout(this.idleTimer);
        this.genHadAudio = true;
        if (this.voiced) this.play(part.inlineData.data);
        else if (!this.muted) this.pending.push(part.inlineData.data);
      }
    }
    if (sc.outputTranscription?.text) {
      this.teacher += sc.outputTranscription.text;
      readingSpoke(); // (a translation's reading window: its answering generation has begun)
      // a reply that turns out longer than a remark goes back to the normal level
      if (this.voiced && this.turnGain && this.outCtx && cleanSpoken(this.teacher).split(/\s+/).length > 3)
        this.turnGain.gain.setTargetAtTime(VOICE_GAIN, this.outCtx.currentTime, 0.3);
      const norm = normalizeTranscript(cleanSpoken(this.teacher));
      const first = norm.split(' ')[0];
      const redo = this.redoWord(norm);
      // the start of the correction word: held unjudged until the next piece (or the turn's end) tells
      const soon = !this.voiced && !this.muted && this.redoSoon(norm);
      if (!this.voiced && !this.muted && !this.earWait && first && !soon) {
        const why = this.whyMute(norm, first, redo);
        if (why) {
          if (why === 'echo') this.ev.onEvent('echo: ' + this.heardText.trim());
          this.mutedWhy = why;
          this.muted = true;
          this.pending = [];
        }
      }
      if (this.voiced && this.spoken) this.spoken.text = this.teacher;
      // the mushaf's words at his place may be the start of an unasked fath: held until three words tell (whyMute
      // judges a quote on three; on the first one it let «…ربهم وأولئك…» and «أن لهم أجراً حسناً» play, 11-09 campaign)
      const held = soon || (!this.voiced && !this.muted && !redo && (this.countHeld() || this.mayQuote(norm) || this.mayCorrect(norm)));
      if (!this.voiced && !this.muted && !held && !this.earWait && cleanSpoken(this.teacher)) {
        // no guard vouches for the stretch and the second ear's words of it are a moment away: the «أعِد» waits for them
        if (redo && this.earWaiting()) this.earWait = { timer: setTimeout(() => this.earDecide(), EAR_WAIT_MS), ended: [], at: Date.now() };
        else this.voice(redo);
      }
    }
    const stale = this.staleTurnEnd(sc, msg.endOf);
    if (stale === 'drop') return;
    if (sc.generationComplete || sc.turnComplete) {
      if (this.earWait) {
        // taken up when the «أعِد» is decided (earDecide): the turn stays closed meanwhile, the mic held as between stretches
        // (endOf: the generation it ends, as it is now; he may cut another turn before it is taken up: staleTurnEnd)
        this.earWait.ended.push({ serverContent: { generationComplete: sc.generationComplete, turnComplete: sc.turnComplete }, endOf: this.endSeen ?? { turn: this.turnNo, ended: false } });
        return;
      }
      if (!stale) this.answered = true;
      const said = cleanSpoken(this.teacher);
      if (!this.voiced && !this.muted && said) {
        const norm = normalizeTranscript(said);
        // a reply that never got past the start of the correction word («سبحان» alone) was held unjudged: judged now
        const why = this.redoSoon(norm) ? this.whyMute(norm, norm.split(' ')[0], '') : '';
        if (why) {
          this.muted = true;
          this.mutedWhy = why;
          this.pending = [];
        }
        // the answer to «كم عدد آيات سورة …؟», held to its end: the mushaf's own count is played as it is; another count,
        // or none, is not, and the app's note gives the count (answeredAsk)
        else if (this.countHeld()) {
          const want = this.deps.mushaf.surahs.find((x) => x.no === this.dataAsk?.s)?.ayah_count;
          if (numberSaid(said) === want) {
            this.dataAsk = null;
            this.voice('');
          } else {
            this.muted = true;
            this.mutedWhy = 'no data: ayah_count';
            this.pending = [];
          }
        }
        // a short reply held as a possible quote: all of it the mushaf's words at his place → an unasked fath, not played
        else if (this.mayQuote(norm, Infinity)) {
          this.muted = true;
          this.mutedWhy = 'unasked fath';
          this.pending = [];
        } else this.voice(this.redoWord(normalizeTranscript(said)));
      }
      this.ev.onEvent(`gen heard=${this.heard} said=${said.length}${this.afterTool ? ' afterTool' : ''}`);
      const heardNow = this.heardText, recitedNow = this.tracker.matched - this.heardFrom, toolAsked = this.afterTool;
      this.heard = 0;
      // the teacher answers (MUTE_CUTS); the tries start again only on an answer to his words (a new context answers
      // its own place note first, and may go mute again)
      this.muteHeard = this.muteCuts = this.muteSince = 0;
      this.muteMark = null;
      if (heardNow.trim()) {
        this.muteFresh = 0;
        this.muteAnswered();
      }
      this.heardText = '';
      const redo = this.redoWord(normalizeTranscript(said));
      // he spoke and Google wrote nothing: the screen and the saved session show that something was said
      if (!this.muted && said && this.heardWords === 0 && this.voiceSinceGen >= UNHEARD_VOICE_MS) {
        this.ev.onEvent(`unheard voice ${(this.voiceSinceGen / 1000).toFixed(1)}s before the reply`);
        this.ev.onYou(UNWRITTEN, true);
      }
      if (this.muted && redo && VOUCHED.test(this.mutedWhy)) this.vouched = { at: Date.now(), m: this.tracker.mark(), of: this.tracker.ayat };
      if (this.muted) this.ev.onEvent(`muted${this.mutedWhy ? ' (' + this.mutedWhy + ')' : ''}: ` + said);
      else if (this.wordPlayed) this.teacherSaid(WORDS[this.wordPlayed].text); // the word alone: what was played
      else if (said) this.teacherSaid(said);
      const noted = this.answeredAsk(said);
      if (!this.muted && said) this.lastSaid = { text: normalizeTranscript(said), at: Date.now(), word: redo };
      this.markJudged(); // a silent generation accepted the stretch: what he asks to hear next is after it
      // a «أعد» (played or muted) answered the stretches so far: a later one is about what comes after (a silent
      // generation is no answer: the model may still correct that stretch after the next one, 11-09 campaign skipw)
      if (redo) this.judgedTo = this.tracker.mark();
      if (!this.muted && redo) {
        if (this.judgedAudio?.recited) this.redoAudio = { ...this.judgedAudio, at: Date.now() };
        // what this «أعد» was about: the stretches it judged (not their last piece alone) and the word to go back to
        const back = this.praying ? null : this.backTo();
        this.judgedTo = this.tracker.mark(); // (backTo may have put his place back at the due word: a slip into an ayah behind)
        this.redoFacts = back?.heard ? back : this.lastStretch;
        this.redoAt = back && back.at >= 0 ? { k: back.at, of: this.tracker.ayat, at: Date.now(), hits: this.tracker.hits.length, m: this.tracker.mark() } : null;
        // (kept with the session: what the «أعد» fell on as the app saw it, for whoever checks it against the audio)
        if (back) this.ev.onEvent(`«أعِد» on «${back.heard.slice(-60)}»${back.missed ? `: back to «${back.missed}» (${back.where})` : ': nothing of the mushaf left unread'}`);
        if (this.redoFacts) this.redos.push({ at: Date.now(), ...this.redoFacts });
        this.ev.onVerdict?.('redo');
        this.missed(back?.at);
        this.lessonRedo();
      }
      // He said «افتح» and Google wrote nothing of it (the 11-10 runs of his 23:02 audio, twice of twice at 98 s): the
      // teacher heard it and began the words itself, which the app mutes as a remark on nothing. Those words being the
      // mushaf's at his place after a moment of his voice, he asked: the fath is the recording's, as for a written «افتح».
      const unheardFath = this.muted && this.mutedWhy === 'nothing heard' && !redo && !this.praying && !this.exam &&
        this.voiceSinceGen >= FATH_VOICE_MS && this.tracker.at() > 0 && this.isFathText(said);
      if (!this.muted && this.wordPlayed) this.heardLast = { kind: 'word', w: this.wordPlayed, at: Date.now() };
      else if (!this.muted && this.genBufs.length) this.heardLast = { kind: 'teacher', bufs: this.genBufs, at: Date.now() };
      this.genBufs = [];
      this.heardWords = 0;
      this.voiceSinceGen = 0;
      this.mutedWhy = '';
      this.wordPlayed = '';
      this.muted = false;
      this.teacher = '';
      readingGenerationEnd(); // the reading of a translation, if this was it, is over
      this.voiced = false;
      this.pending = [];
      const spoke = this.genHadAudio;
      this.genHadAudio = false;
      if (noted) {
        // The app's data note is a turn of its own, which the model answers now (N4, 11-10): the mic's turn stays closed
        // until that answer ends (the end of a generation that says something, or NOTE_TURN_MS). Opened at once, as it
        // was, the new activity took the note's turn with it: the answer came only after his next stretch, if at all
        // (11-21 live, «كم عدد آيات سورة الملك؟»: the note sent at 12.9 s, nothing said in the 35 s of silence after it).
        // The muted reply's own turnComplete comes right after the note («interrupted», then «turnComplete»): reopen()
        // itself waits, whoever calls it.
        this.noteTurnUntil = Date.now() + NOTE_TURN_MS;
        clearTimeout(this.idleTimer);
        clearTimeout(this.hardTimer);
        this.reopen(); // (it waits, and comes back by itself)
        return;
      }
      if (said) this.noteTurnUntil = 0; // (the note's answer, played or not: the turn opens as after any reply)
      if (unheardFath) {
        this.ev.onEvent('fath asked: his word was not written, the teacher began the words');
        this.lapseSent = false;
        this.askFath('طلب القارئ الفتح');
        return; // the clip's end reopens the turn
      }
      if (this.fathPending && !spoke && !said) {
        this.ev.onEvent('fath: waiting');
        return; // askFath's hard timer reopens if it never comes
      }
      this.fathPending = false;
      if (this.afterTool && !spoke) {
        // the tool's answer is still to come
        clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => {
          this.afterTool = false;
          this.reopen();
        }, this.toolWaitMs);
      } else {
        this.afterTool = false;
        if (stale) return; // (the stretch cut since is still to be answered: the turn, and what is kept for its answer, stay)
        this.reopen();
        if (!said && !toolAsked) this.unanswered(heardNow, recitedNow);
        this.askRiwaya();
        // the stretch went back over what was already recited, up to where it stopped, and the teacher
        // stayed silent: that is asking for what follows (istiṭʿām), not a correction after «أعد»
        const mark = this.stretchMark;
        this.stretchMark = null;
        if (this.praying && !this.noOwnFath && mark && !said && Date.now() - this.lastTeacherAt > 10000 && this.tracker.matched - mark.matched >= 2 &&
            this.tracker.at() <= mark.reached && this.tracker.midAyah() && this.tracker.leftInAyah() >= 1 && this.tracker.onTrack)
          this.askFath('كرّر المصلي ما وقف عنده');
      }
    }
  }

  /** A stretch Google wrote in another script (Latin: «istamsaka bil urwatil», «fi deen»; once Devanagari): the words
   *  came back, so the link is fine (it showed «لا تصلني كلماتك»), and a Latin one is followed in the mushaf by its
   *  consonant skeleton (tracker.feedLatin): his place, his line and the page go on. The isti'adha and the basmala
   *  in Latin are the opening, as in Arabic. Unread letters stay nothing heard, as before. */
  private heardLatin(t: string) {
    if (!/[a-z]{2,}/i.test(t)) return;
    const sk = skeletonLatin(t);
    // the opening, whole or a part of it per chunk («Bismillah», then «Rahmanir Rahim»: 11-08 23:00, his own audio)
    const opening = LATIN_OPENINGS.find((o) => sim(sk, o.sk) >= 0.8 || (sk.length >= 4 && (o.sk.startsWith(sk) || o.sk.endsWith(sk))));
    if (!opening && !this.tracker.ayat.length) return;
    if (!this.you) {
      this.youFrom = this.tracker.at();
      this.youMatched = this.tracker.matched;
      this.youHits = this.tracker.hits.length;
      this.youOnTrack = this.tracker.onTrack;
    }
    if (opening) {
      this.ev.onHeard();
      this.cutsUnheard = 0;
      this.openedAt = Date.now();
      if (!this.youOpening.includes(opening.text)) this.youOpening = `${this.youOpening} ${opening.text}`.trim();
      this.reciting = true;
      if (!this.you.includes(opening.text)) this.you += (this.you ? ' ' : '') + opening.text;
      return;
    }
    if (!this.heardText) this.heardFrom = this.tracker.matched;
    const m0 = this.tracker.matched;
    const h0 = this.tracker.hits.length;
    const moved = this.tracker.feedLatin(t);
    this.reveal(moved);
    if (moved) this.followLine(h0);
    // letters that read as no words near his place (in 11-08 23:00 «troisième», «bilişim», «posible», «ही» for his quiet
    // recitation) are still «unheard»: the ring's «قرّب الهاتف أو ارفع صوتك» is right for them
    if (!moved) return;
    this.ev.onHeard();
    this.cutsUnheard = 0;
    const got = this.tracker.matched - m0;
    if (got > 0) this.noteRead();
    // not heardWords: a reply after a stretch written only in Latin stays «on nothing heard» as before (11-09 campaign:
    // the «أعد» muted so on al-Kouchi's «shuhada», «siratal» were false; counting them would have played them)
    this.cutWords += got;
    this.skipWords = got;
    this.lastRecitedAt = Date.now();
    this.reciting = true;
    this.extendReference();
    this.you += (this.you ? ' ' : '') + t.trim();
    this.heardText += t;
    this.cutMatched = true;
    this.voiceUnmatched = 0;
    const words = [...this.openingWords(), ...this.youWords()];
    this.ev.onYou(this.you.trim(), false, undefined, words);
    if (words.length) this.ev.onVerdict?.(words.some((w) => !w.ok) ? 'doubt' : 'right');
  }

  /** In salat: the words did not follow the open range, so look for them in the whole mushaf and open it there. */
  /** He nears the end of the text the teacher has: send the next ayat (and open the following pages when the
   *  tracker's own range ends too). Not in an exam: the expected answer is the whole text there. */
  private extendReference() {
    const m = this.deps.mushaf;
    const cur = this.tracker.current();
    if (this.exam || !cur) return;
    let i = this.tracker.ayat.indexOf(cur);
    if (i < 0 || i < this.refUntil - 2) return;
    if (this.refUntil >= this.tracker.ayat.length - 1) {
      // the range itself ends here: reopen it from his place (same word) so the next pages are followed too
      const at = this.tracker.position();
      const back = this.behind(cur); // (the ayat just behind him stay in it: he may go back after a «أعد»)
      const j = m.quran.indexOf(cur) - back;
      const range = rangeFrom(m.quran, m.quran[j].s, m.quran[j].a);
      if (!at || range.length <= back + 1) return;
      this.tracker.setRange(range, false, m.diffs);
      this.tracker.startAt(cur, at.word);
      this.tracker.matched = 6; // the place is known
      i = back;
      this.refUntil = back;
    }
    const next = this.tracker.ayat.slice(this.refUntil + 1, this.refUntil + 21);
    if (!next.length) return;
    this.refUntil += next.length;
    this.ev.onEvent(`reference +${next.length} to ${next[next.length - 1].s}:${next[next.length - 1].a}`);
    const ref = formatReference(next, m.surahs, m.diffs, riwayaOf(m.key).short);
    this.send({ realtimeInput: { text: `(ملاحظة آلية من التطبيق: تتمة النص المرجعي بعد ما معك، لأنه يقترب من آخره؛ احكم به. لا تقل شيئاً بسبب هذه الملاحظة.)\n${ref}` } });
  }

  private remember(chunk: string) {
    // (24 words: 14 dropped the first words of an ayah left unplaced while the next one came, and the tracker was fed
    // from its fourth word: «الذين كفروا وصدوا» of 47:1 never written, 12-05 03:30, W6 §5)
    // (a greeting and the isti'adha are no ayah's words: left in, they stood before his first phrase, which then read
    // at no single place and was not read at the place the teacher opened: 12-05 15:56, notAyahWords)
    // (...and never fewer than this chunk's own words: a long ayah written in one chunk, as his first words, lost the
    // words before its last 24 and was placed and followed from there: 2:59, 2:89, 4:90 read whole, X5/X14 12-06)
    const ws = normalizeTranscript(chunk).split(' ').filter((w) => w.length >= 2);
    this.unplaced = notAyahWords([...this.unplaced, ...ws]).slice(-Math.max(24, ws.length));
  }

  /** The place line follows him into the next surah: it named the surah of the place opened, found or resumed only,
   *  and stayed on «سورة فاطر · من الآية 1» for 41 minutes while he recited Ya-Sin and as-Saffat on from it (12-08
   *  10:23, V2 N1). His place is the last word read before the word due (not the word a slip into a similar ayah
   *  reached, tracker.dueAt); the line changes only when its surah does (one number compared per chunk), and names the
   *  first ayah of it this chunk read (`from`: the tracker's hits before the chunk). */
  private followLine(from: number) {
    if (!this.lineS || this.exam) return;
    const t = this.tracker;
    const k = t.dueAt() - 1;
    const now = k >= 0 ? t.ayahAt(k) : undefined;
    if (!now || now.s === this.lineS) return;
    this.lineS = now.s;
    const at = t.hits.slice(from).map((h) => t.ayahAt(h)).find((x) => x?.s === now.s) ?? now;
    const name = this.deps.mushaf.surahs.find((x) => x.no === at.s)?.name_ar ?? '';
    this.ev.onPosition(`سورة ${name} · من الآية ${at.a}`);
    this.ev.onEvent(`place line: ${at.s}:${at.a} (read on into it)`);
  }

  // ── mushaf mode ────────────────────────────────────────────────────────
  /** The words the tracker matched since the last call are written; the page follows the next word to recite. */
  private reveal(moved: boolean) {
    if (!this.ev.onWords) return;
    const t = this.tracker;
    if (t.ayat !== this.hitsOf) {
      this.hitsOf = t.ayat;
      this.hitsSeen = 0;
      this.stretchHits = [];
      this.lastJudged = -1;
    }
    const fresh = t.hits.slice(this.hitsSeen);
    this.hitsSeen = t.hits.length;
    // A page he looked at with his place kept (openAt) counts as where he went only until he reads on at his own place:
    // three words followed there one after the other since the look (a common word of the new page's first words can
    // match near his old place; three in a row do not). What he leaves out after that is left out. For two minutes after
    // the look any skip that landed on that page was a silent «move» (he slides from the bottom of 382 to 383 and back,
    // reads on for a minute, then leaves out 382's last ayah: no «أعد», the second review of 11-21, S1)
    if (this.turned) {
      const page = this.turned.page;
      const own = t.hits.slice(this.turned.hits).filter((k) => t.ayahAt(k)?.p !== page);
      if (own.some((k, i) => i >= 2 && own[i - 1] === k - 1 && own[i - 2] === k - 2)) this.turned = null;
    }
    if (fresh.length) {
      this.stretchHits.push(...fresh);
      this.ev.onWords(fresh.map((k) => t.printedAt(k)).filter((x): x is WordAt => !!x), false);
    }
    this.expectedDone();
    // (the word due, not the word reached: after a slip into a similar ayah further on, the page stays where he must
    // read from until he goes back there or reads on, tracker.dueAt)
    const next = t.printedAt(t.dueAt()) ?? t.printedAt(t.at()) ?? t.printedAt(t.at() - 1); // the range's end: its last word
    if (moved && !this.exam && !this.mushafAudio && next) this.ev.onPlace?.(next);
  }

  /** The stretch passed with no «أعد»: words between two it matched were said too (the transcript drops some), and
   *  so were one or two between it and the stretch before it (one heard wrong at the cut: «ليحكم» as «وما»). */
  private judged() {
    const hits = this.stretchHits;
    this.stretchHits = [];
    if (!this.ev.onWords || !hits.length || this.tracker.ayat !== this.hitsOf) return;
    let lo = Math.min(...hits);
    const hi = Math.max(...hits);
    const before = this.lastJudged;
    this.lastJudged = Math.max(before, hi);
    if (hi - lo > hits.length + 6) return; // a jump, not a few dropped words
    if (before >= 0 && lo - before >= 2 && lo - before <= 3) lo = before + 1;
    while (lo > 0 && this.tracker.tooShort(lo - 1)) lo--; // «صٓۖ وَالْقُرْءَانِ»: the letter before
    const got = new Set(hits);
    const gaps: WordAt[] = [];
    for (let k = lo; k <= hi; k++) {
      const w = got.has(k) ? undefined : this.tracker.printedAt(k);
      if (w) gaps.push(w);
    }
    if (gaps.length) this.ev.onWords(gaps, false);
  }

  /** A «أعد»: what the stretch wrote is taken back, and its place marked. `due` (backTo): the first word of the mushaf
   *  it did not read right, the word he must go back to. What it wrote before that word was read right and stays
   *  written (so does what it wrote at an ayah behind him when going there was the slip itself); the mark is on that
   *  word, which is the word expected of him now (onExpected, until he reads it or reads on), and the page shows it:
   *  after a slip into a similar ayah further on the page had followed him there, and the «أعد» left him on a page he
   *  had to turn back from by hand (2026-11-19 22:10: 27:60 → 27:71, page 383). Without `due` (in salat, or a stretch
   *  that left no word unread): the stretch's words are taken back and its first word marked, as before. */
  private missed(due = -1) {
    if (!this.ev.onWords) return;
    const t = this.tracker;
    const hits = due >= 0 ? this.stretchHits.filter((k) => k >= due) : this.stretchHits;
    if (hits.length && t.ayat === this.hitsOf)
      this.ev.onWords(hits.map((k) => t.printedAt(k)).filter((x): x is WordAt => !!x), true);
    const at = due >= 0 ? due : hits.length ? Math.min(...hits) : t.at();
    this.stretchHits = [];
    this.lastJudged = -1; // he repeats: what he skipped then is not «said»
    const w = t.printedAt(at) ?? null;
    this.ev.onMiss?.(w);
    if (this.praying || !w) return;
    this.expected = { k: at, of: t.ayat };
    this.ev.onExpected?.(w);
    if (due >= 0 && !this.exam && !this.mushafAudio) this.ev.onPlace?.(w);
  }

  /** The word expected of him after a «أعد» (missed) is so no more: read, read on past, or another place opened. */
  private expectedDone() {
    const e = this.expected;
    if (!e || (e.of === this.tracker.ayat && this.tracker.dueAt() <= e.k)) return;
    this.expected = null;
    this.ev.onExpected?.(null);
  }

  /** The robust farsh words the tracker just heard: in Hafs's form, or in this riwaya's own. */
  private countFarsh() {
    for (const f of this.tracker.takeFarsh()) {
      this.ev.onEvent(`farsh ${f.hafs ? 'hafs' : 'own'} ${f.ayah.s}:${f.ayah.a} ${f.heard}`);
      if (!f.hafs) this.farshOwn++;
      else this.farshHafs.set(`${f.ayah.id} ${f.own}`, f);
    }
  }

  /** After a judgement: two robust farsh words read Hafs's way and none his riwaya's way (each already a mistake, so
   *  already «أعِد»): the teacher asks once, «أَتَقْرَأُ لِحَفْصٍ؟» (user 2026-11-09: aloud, once, short; the «أعد» stays). Not in
   *  salat (asked after it), nor while he repeats a lesson's step. One Hafs form stays what it was: a mistake. */
  private askRiwaya() {
    if (this.riwayaAsked || this.praying || this.lesson?.waiting || this.farshOwn > 0 || this.farshHafs.size < 2) return;
    const m = this.deps.mushaf;
    if (m.key === 'hafs' || !this.ready || this.closing) return;
    this.riwayaAsked = true;
    const short = riwayaOf(m.key).short;
    const seen = [...this.farshHafs.values()];
    const name = (s: number) => m.surahs.find((x) => x.no === s)?.name_ar ?? String(s);
    const list = seen.slice(0, 3).map((f) => `«${f.heard}» مكان «${f.own}» (${name(f.ayah.s)} ${f.ayah.a})`).join('، ');
    this.ev.onEvent(`riwaya? hafs ×${seen.length}: ${seen.map((f) => `${f.heard} ${f.ayah.s}:${f.ayah.a}`).join(', ')}`);
    const yes = this.onPage
      ? 'فإن قال نعم فقل له إن رواية حفص في شاشة الكلام («ارجع إلى الكلام» ثم يطلبها)'
      : 'فإن قال نعم فاستدعِ set_riwaya بـ hafs ثم open_mushaf لموضعه';
    this.send({
      realtimeInput: {
        text: `(ملاحظة آلية من التطبيق: قرأ القارئ كلمات بصيغة حفص حيث تختلف ${short}، ولم يقرأ شيئاً منها بصيغة ${short}: ${list}. ` +
          `اسأله الآن مرة واحدة بهذه الكلمات وحدها: «أَتَقْرَأُ لِحَفْصٍ؟». ${yes}، وإن قال لا فلا تعد إلى السؤال، وصيغ حفص عنده أخطاء كما كانت.)`,
      },
    });
  }

  private async applyRiwaya(key: string): Promise<MushafData> {
    const next = await this.deps.switchRiwaya(riwayaOf(key).key);
    this.deps.mushaf = next;
    mushafPairs(next.quran);
    tailCounts(next.quran);
    this.farshHafs.clear(); // the farsh are the new riwaya's now
    this.farshOwn = 0;
    this.endLesson('riwaya');
    this.lastPlayed = null;
    this.locator = null;
    this.exam = null;
    this.anchor = null;
    this.tracker.setRange([]);
    this.current = null;
    // the model has the old riwaya's text and prompt: no «أعد» until the new text is sent, and a new context at the next quiet
    // moment brings the new riwaya's prompt (a resumed one would keep the old)
    this.refMissing = true;
    this.promptChanged(`riwaya ${next.key}`);
    return next;
  }

  /** The prompt or the tools of the session changed (riwaya, mode): the token minted now carries the new ones, and only a new
   *  context takes them, so the next handover (due at the next quiet moment) drops the resumption handle. */
  private promptChanged(why: string) {
    this.promptStale = why;
    if (this.connectedAt) this.connectedAt = Math.min(this.connectedAt, Date.now() - HANDOVER_MS); // handoverDue at the next quiet moment
  }

  /** The riwaya badge was tapped: the teacher and the recorded mushaf stop, and nothing he says reaches the teacher
   *  until he picks one or closes the sheet. */
  hold(on: boolean) {
    if (this.holding === on) return;
    this.holding = on;
    this.ev.onEvent(on ? 'hold' : 'hold off');
    if (on) {
      this.stopMushaf(false, 'hold');
      this.stopPlayback();
      this.fath.stop();
      // only a reply under way: with none, the flag stayed up and muted the next real answer (2026-11-07 15:52: hold
      // at 171 s, then the answer at 185 s about the mushaf button was swallowed)
      if (this.voiced || this.teacher || this.pending.length) {
        this.muted = true;
        this.mutedWhy = 'hold';
      }
      this.pending = [];
    }
    this.lastActiveAt = Date.now();
  }

  /** He picked a riwaya on the screen: switched as set_riwaya does, and the teacher is told. */
  async pickRiwaya(key: RiwayaKey) {
    const at = this.tracker.current();
    const next = await this.applyRiwaya(key);
    this.ev.onEvent(`riwaya ${next.key} (badge)`);
    const where = at ? ` كان يقرأ في سورة ${next.surahs.find((x) => x.no === at.s)?.name_ar ?? at.s}: استدعِ open_mushaf لموضعه إذا قرأ.` : '';
    const note = `(ملاحظة آلية من التطبيق: اختار القارئ من الشاشة رواية ${riwayaOf(next.key).name}. احكم بها من الآن، ولا تقل شيئاً بسبب هذه الملاحظة.${where})\n${riwayaBrief(riwayaOf(next.key))}`;
    if (this.ready && !this.closing) this.send({ realtimeInput: { text: note } });
    else this.noteOnReopen = note;
  }

  /** The screen changed between the conversation and the mushaf page (set_option screen, or the buttons): the mode's
   *  own rules hold here at once (in salat «سبحان الله» alone and no fath of the app's own), the teacher is told, and the mode's prompt and
   *  tools come with the next handover, due at the next quiet moment, into a new context (promptChanged: a resumed one
   *  keeps its first prompt and tools). The page's writing needs no catching up: the app
   *  keeps it in both modes. Returns the note: sent here for a button, carried in the tool's answer for the voice. */
  setMode(mode: 'mushaf' | undefined, how: 'voice' | 'button'): string {
    const note = mode === 'mushaf' ? NOTE_MUSHAF : NOTE_TALK;
    if (this.onPage === (mode === 'mushaf')) return note;
    this.deps.mode = mode;
    this.ev.onEvent(`screen ${mode ?? 'talk'} (${how})`);
    this.promptChanged(`screen ${mode ?? 'talk'}`); // the mode's prompt and tools: a new context at the next quiet moment
    if (how === 'button') {
      if (this.ready && !this.closing) this.send({ realtimeInput: { text: note } });
      else this.noteOnReopen = note;
    }
    return note;
  }

  /** He turned the mushaf to a page: he will recite from there. The tracker opens it (the place is not confirmed, so
   *  it is found anywhere in the next pages) and the teacher gets its text. */
  openAt(ayahId: number, page: number, how: 'turned' | 'remembered' | 'chosen' = 'turned'): boolean {
    const m = this.deps.mushaf;
    const at = m.quran.find((x) => x.id === ayahId);
    if (!at || this.exam || this.mushafAudio) return false; // (an exam's place is its question's; a recording moves the page itself)
    if (how === 'chosen') this.endLesson('reads from the page');
    // The page he is being followed on, or the one before or after it: he is looking, not starting anew. Every such
    // turn opened the page from its first ayah with his place forgotten, and the page is turned (or slid half-way and
    // let go) just when he stops to look at a word: 2026-11-19 21:08, 191 s and 1108 s, right after a «أعد», and 21:53,
    // 93 s, after his own slip; the words he then read right at his place were «(تلاوة لم أتابعها)» or in doubt, and no
    // guard could vouch for them. His place stays; if he does read on from the page he turned to, that is a move
    // (reportSkip), and a place further off is opened as before.
    const cur = this.tracker.current();
    if (how === 'turned' && cur && this.everFollowed && this.tracker.matched >= HELD_WORDS && this.tracker.ayat.includes(at) && Math.abs(page - cur.p) <= 1) {
      this.ev.onEvent(`page ${page} (${at.s}:${at.a}): his place ${cur.s}:${cur.a} kept`);
      this.shownPage = page;
      this.turned = { page, at: Date.now(), hits: this.tracker.hits.length };
      return true;
    }
    // The page turned while he is being followed somewhere else than the page shown (he recites from memory a place
    // the teacher opened for him, and the page on the screen was never his): the turn is no place either. 11-27 14:11,
    // 19 s: open_mushaf 30:3 on his recitation of ar-Rum with al-Hijr's page 262 shown; 24 s «page 263 (15:16)», the
    // range al-Hijr's again; 28 s «أعِد» on «ويومئذ يفرح المؤمنون», read right, «back to» 15:16 (J4 E). Only while his
    // words were followed there in the last ten seconds, and not when the page shown was his place's own.
    if (how === 'turned' && cur && this.everFollowed && !this.tracker.ayat.includes(at) && this.shownPage !== cur.p && this.lastRecitedAt && Date.now() - this.lastRecitedAt < TURN_HOLD_MS) {
      this.ev.onEvent(`page ${page} (${at.s}:${at.a}) turned while he recites ${cur.s}:${cur.a}, off the page shown: his place kept`);
      this.shownPage = page;
      return true;
    }
    this.turned = null;
    // (the ayat just behind the page's first are in the range too, as after a resume: the ayah that runs onto the page
    // from the one before, and the words he takes up again a little before it; not behind an ayah he chose to read from)
    const back = how === 'chosen' ? 0 : this.behind(at);
    const i = m.quran.indexOf(at);
    const range = [...m.quran.slice(i - back, i), ...rangeFrom(m.quran, at.s, at.a)];
    this.anchor = null;
    this.tracker.setRange(range, false, m.diffs);
    if (back) this.tracker.startAt(at, 0);
    this.guess = this.everFollowed ? null : { at, words: [], stretches: 0 }; // (a page shown before he read anything)
    if (this.guess) setTimeout(() => (this.locator ??= new MushafLocator(m.quran)), 300); // (built before his first words: R1 F1)
    this.expectedDone();
    this.unplaced = [];
    this.reciting = true;
    this.deps.ear?.warm?.();
    this.current = { s: at.s, a: at.a };
    const name = m.surahs.find((x) => x.no === at.s)?.name_ar ?? '';
    this.ev.onPosition(how === 'chosen' ? `سورة ${name} · من الآية ${at.a}` : `سورة ${name} · الصفحة ${page}`);
    this.lineS = at.s;
    this.ev.onReciting(this.current);
    this.ev.onEvent(`page ${page} (${at.s}:${at.a})${how === 'chosen' ? ' chosen' : ''}`);
    this.shownPage = page;
    const sent = rangeFrom(m.quran, at.s, at.a, 3);
    this.refUntil = sent.length - 1;
    const note =
      (how === 'chosen'
        ? // «أقرأ من هنا» in the page's ayah menu (client/src/mushaf/AyahMenu.tsx)
          `(ملاحظة آلية من التطبيق: اختار القارئ في الصفحة ${page} أن يقرأ من سورة ${name}، الآية ${at.a}. سيقرأ منها، وانتقاله إليها مقصود. ` +
          `هذا نصّها المرجعي فاحكم به، ولا تقل شيئاً بسبب هذه الملاحظة.)\n`
        : how === 'turned'
        ? `(ملاحظة آلية من التطبيق: فتح القارئ المصحف على الصفحة ${page}، وأولها سورة ${name}، الآية ${at.a}. إن قرأ فمنها أو مما بعدها غالباً، ` +
          `وانتقاله إليها مقصود. هذا نصّها المرجعي فاحكم به، ولا تقل شيئاً بسبب هذه الملاحظة.)\n`
        : // the page shown at launch is only the one he left the mushaf on (2026-11-08 02:44: 361 while he read Maryam)
          `(ملاحظة آلية من التطبيق: على الشاشة الصفحة ${page} التي ترك عندها المصحف آخر مرة، وأولها سورة ${name}، الآية ${at.a}. قد يقرأ منها أو من أيّ موضع آخر: ` +
          `إذا قرأ من غيرها فذلك انتقال مقصود، فاستدعِ open_mushaf لموضعه بلا كلمة، ولا «أعِد». هذا نصّ الصفحة المرجعي، ولا تقل شيئاً بسبب هذه الملاحظة.)\n`) +
      formatReference(sent, m.surahs, m.diffs, riwayaOf(m.key).short);
    if (this.ready && !this.closing) this.send({ realtimeInput: { text: note } });
    else this.noteOnReopen = note;
    return true;
  }

  // ── the screen's controls (client/src/mushaf: the ayah menu, «ماذا أستطيع أن أقول؟», the settings sheet) ──
  /** A request tapped on the screen (an example of the commands sheet), sent for him as typed words. Realtime text
   *  with no activity open is a user turn of its own, which the model answers (N4 probes, 2026-11-10), so the stretch
   *  still open is closed first, as a fath request closes it; play_recitation reads its count and range from these
   *  words as from his voice (lastAsked). False: nothing was sent (not connected, in salat, the riwaya sheet open). */
  say(text: string): boolean {
    text = text.trim();
    if (!text || !this.ready || this.stopped || this.holding || this.praying || this.switching) return false;
    this.ev.onEvent(`typed: «${text.slice(0, 60)}»`);
    // «حسبك» while a recording plays is the app's to obey, as when it is said (the stop word never reaches the teacher
    // then): typed on to it after the playback was cut, it called play_recitation for the next ayah (live probe 11-21)
    if ((this.mushafAudio || this.myVoice) && /(^| )(حسبك|اسكت)( |$)/.test(plain(text))) {
      this.stopMushaf(true, 'typed «حسبك»');
      return true;
    }
    this.stopMushaf(false, 'he typed');
    if (!this.closing) {
      this.send({ realtimeInput: { activityEnd: {} } });
      this.closing = true;
      this.finishYou();
    }
    this.answered = false;
    this.lastAsked = text;
    this.lastAskedAt = this.lastActiveAt = this.typedAt = Date.now();
    this.ev.onYou(text, true);
    this.send({ realtimeInput: { text } }); // (not a silent note: its reply is «asked», send() opens that window)
    clearTimeout(this.hardTimer);
    this.hardTimer = setTimeout(() => this.reopen(), 8000);
    return true;
  }

  /** A setting changed on the screen: the same path as set_option by voice (setOption), and the teacher is told what
   *  holds now, so that it does not speak of the old one. The screen itself is switched by setMode. */
  async option(name: Exclude<OptionName, 'screen'>, value: string, save: boolean): Promise<{ result?: string; error?: string }> {
    const r = (await this.setOption(name, value, save)) as { result?: string; error?: string };
    if (r.error || !r.result) return r;
    const note = `(ملاحظة آلية من التطبيق: غيّر القارئ إعداداً من الشاشة: ${r.result} لا تقل شيئاً بسبب هذه الملاحظة.)`;
    if (this.ready && !this.closing) this.send({ realtimeInput: { text: note } });
    else this.noteOnReopen = note;
    return r;
  }

  /** His «أكمل» / «واصل» / «زيد» (CONTINUE_ME), the whole stretch, CONTINUE_MS at most after the reciter's recording
   *  stopped (a fath clip, or ayat played), with no words of his followed since: that recording goes on from where it
   *  stopped. After a fath, the rest of the ayah the clip ended in (the next ayah when it ended at the ayah's end);
   *  after ayat, as many again after them (as «التالية»). Not in salat, the exam or a lesson (it moves itself), not
   *  while anything plays. When the second ear, which heard the same stretch, wrote two words or more and none of a
   *  request, the transcription made it up (as madeUp): nothing is played. */
  private async continueIfAsked() {
    if (this.continued === this.cutCount) return; // (the stretch's words come in pieces)
    const h = this.heardLast;
    const end = h?.kind === 'fath' ? h.at : h?.kind === 'ayat' ? Math.max(h.at, this.mushafEndAt) : 0;
    if (!end || Date.now() - end > CONTINUE_MS || this.praying || this.exam || this.lesson || this.stopped) return;
    if (this.mushafAudio || this.fathClip || this.myVoice || this.lastRecitedAt > end) return;
    const place = h!.kind === 'fath' ? this.fathEnd : h!.kind === 'ayat' ? this.lastPlayed : null;
    if (!place) return;
    this.continued = this.cutCount;
    this.continuing = true;
    const cut0 = this.cutCount, voiced0 = this.stretchVoiced;
    try {
      const c = this.cuts.at(-1), said = plain(this.you).trim();
      for (let i = 0; i < EAR_WAIT_MS / 50 && c?.ear && c.ear.heard === undefined; i++) await new Promise((r) => setTimeout(r, 50));
      const heard = plain(c?.ear?.heard?.text ?? '').trim();
      const ws = heard.split(/\s+/).filter((w) => w.length >= 2);
      if (ws.length >= 2 && !ws.some((w) => CONTINUE_ME.test(w) || ASKS_STEM.test(w))) {
        this.ev.onEvent(`«${said}» after the recording: the second ear heard «${heard.slice(-60)}», no request: not played`);
        return;
      }
      if (this.mushafAudio || this.fathClip || this.stopped) return;
      const m = this.deps.mushaf;
      const count = m.surahs.find((x) => x.no === place.s)?.ayah_count ?? 0;
      let args: { surah: number; from_ayah: number; to_ayah?: number; from_word?: number };
      if ('from' in place) {
        const n = place.to - place.from + 1;
        if (place.to >= count) return void this.ev.onEvent(`«${said}» after ${place.s}:${place.to}, the surah's last ayah: nothing played`);
        args = { surah: place.s, from_ayah: place.to + 1, to_ayah: Math.min(count, place.to + n) };
      } else {
        const ayah = m.quran.find((x) => x.s === place.s && x.a === place.a);
        const words = ayah ? printedWords(ayah).length : 0;
        if (place.w !== undefined && place.w + 1 < words) args = { surah: place.s, from_ayah: place.a, from_word: place.w + 2 };
        else if (place.a < count) args = { surah: place.s, from_ayah: place.a + 1 };
        else return void this.ev.onEvent(`«${said}» after a fath at the surah's end: nothing played`);
      }
      const r = await recitationSpan(m, { ...args, reciter: this.prefReciter || undefined }, place.s);
      if ('error' in r || this.mushafAudio || this.fathClip || this.stopped) return;
      // he went on reciting while it was looked at (the ear's wait, the span): the recording is not played over him, his
      // mic would go to the stop listener only (RV 12-15 #8)
      if (this.lastRecitedAt > end || this.cutCount !== cut0 || this.stretchVoiced > voiced0 + 300 || this.praying || this.myVoice)
        return void this.ev.onEvent(`«${said}» after the ${h!.kind === 'fath' ? 'fath' : 'recording'}: he went on reciting meanwhile, not played`);
      const played = r.ayat.length ? { s: place.s, from: r.ayat[0].a, to: r.ayat[r.ayat.length - 1].a } : null;
      if (played) [this.lastPlayed, this.heardLast] = [played, { kind: 'ayat', ...played, at: Date.now() }];
      this.ev.onEvent(`«${said}» after the ${h!.kind === 'fath' ? 'fath' : 'recording'}: on from ${args.surah}:${args.from_ayah}${args.from_word ? '@' + args.from_word : ''}`);
      const what = played && played.to > played.from ? `الآيات ${played.from}–${played.to}` : `بقية الآية ${args.from_ayah}`;
      const note = `(ملاحظة آلية من التطبيق: طلب القارئ أن يكمل التسجيل، فيتلو التطبيق الآن ما بعد ما سمع: ${args.from_word ? what : played && played.to > played.from ? what : `الآية ${args.from_ayah}`} بصوت ${r.span.reciter}. اسكت حتى ينتهي، ولا تستدعِ play_recitation لهذا.)`;
      if (this.ready && !this.closing) this.send({ realtimeInput: { text: note } });
      else this.noteOnReopen = note;
      this.playMushaf(r.span.url, r.span.start, r.span.end, r.label, !holdsStopWord(r.heard ?? r.ayat), r.ayat, r.span.reciter);
    } finally {
      this.continuing = false;
    }
  }

  /** A play_recitation of the model's while a «أكمل» is checked: waits for it (EAR_WAIT_MS and the span, ~1.5 s at most). */
  private async continueChecked(): Promise<boolean> {
    for (let i = 0; i < 30 && this.continuing; i++) await new Promise((r) => setTimeout(r, 50));
    return true;
  }

  /** «استمع» / «من هنا» in the page's ayah menu: ayat `from`..`to` of a surah from the recorded mushaf, `times` times,
   *  in the default reciter, played as play_recitation plays them (the same span, the same player, a lesson moved or
   *  ended the same way); the teacher is told, and keeps silent. '' when it plays, else why it does not. */
  async playAyat(s: number, from: number, to: number, times = 1): Promise<string> {
    const m = this.deps.mushaf;
    if (this.praying) return 'لا تشغيل في الصلاة.';
    if (!this.outCtx || this.stopped) return 'الجلسة لم تبدأ بعد.';
    const r = await recitationSpan(m, { surah: s, from_ayah: from, to_ayah: Math.max(from, to), reciter: this.prefReciter || undefined }, s);
    if ('error' in r) return r.error;
    if (this.stopped) return '';
    times = Math.max(1, Math.min(20, Math.round(times) || 1));
    const played = r.ayat.length ? { s, from: r.ayat[0].a, to: r.ayat[r.ayat.length - 1].a } : null;
    if (played) [this.lastPlayed, this.heardLast] = [played, { kind: 'ayat', ...played, at: Date.now() }];
    this.lessonFor(played, false, undefined, times);
    this.ev.onEvent(`page menu: play ${s}:${from}${to > from ? '–' + to : ''}${times > 1 ? ` ×${times}` : ''}`);
    const what = played && played.to > played.from ? `الآيات ${played.from}–${played.to}` : `الآية ${from}`;
    const name = m.surahs.find((x) => x.no === s)?.name_ar ?? String(s);
    const note = `(ملاحظة آلية من التطبيق: طلب القارئ من الصفحة سماع ${what} من سورة ${name}، فيتلوها التطبيق الآن بصوت ${r.span.reciter}${times > 1 ? ` ${times} مرات` : ''}. اسكت حتى تنتهي، ولا تقل شيئاً بسبب هذه الملاحظة.)`;
    if (this.ready && !this.closing) this.send({ realtimeInput: { text: note } });
    else this.noteOnReopen = note;
    this.playMushaf(r.span.url, r.span.start, r.span.end, r.label, !holdsStopWord(r.heard ?? r.ayat), r.ayat, r.span.reciter, times);
    return '';
  }

  /** The teacher opens, with nothing announced, the ayah after the one he is in the middle of (words of it followed, words
   *  of it left), by the number his own ayah has in Hafs's count. 12-05 03:54 and 03:21: open_mushaf 4:166 while he read
   *  Warsh's 4:165, Hafs's 166: opened as asked, his place was «166 word 0» and the text sent began after his ayah (the
   *  false «أعِد» of 03:21 on «أنزله بعلمه والملائكة»). Once the app has placed him itself (readsAtOne) heardNear leaves
   *  such a call alone, as it must when he reads on; but he has not finished his ayah and the number is its own in
   *  Hafs: his place stays, and the teacher gets the text from his ayah on. */
  private async midBefore(cur: Ayah, asked: Ayah): Promise<boolean> {
    const q = this.deps.mushaf.quran, t = this.tracker;
    if (cur.s !== asked.s || q[q.indexOf(cur) + 1]?.id !== asked.id || (t.position()?.word ?? 0) === 0 || !t.midAyah() || t.leftInAyah() < 1) return false;
    let hafs: { s: number; a: number } | null = null;
    try {
      hafs = (await this.deps.fromHafs?.(asked.s, asked.a)) ?? null;
    } catch {
      hafs = null;
    }
    return !!hafs && hafs.s === cur.s && hafs.a === cur.a;
  }

  /** He has just read this ayah to its end and stands at the first word of the next, and the stretch last cut, its
   *  words already back, holds the ayah's words: the teacher's open_mushaf for it is only late (the app placed him
   *  first, readsAtOne). Not when that stretch's words are not in yet, or are other words: he may have asked to go back
   *  («عد إلى الموضع من سورة الشعراء», written after the call). */
  private justRead(x: Ayah): boolean {
    const t = this.tracker, h = t.hits;
    if ((t.position()?.word ?? 1) !== 0 || t.lastDone()?.id !== x.id || !h.length || t.ayahAt(h[h.length - 1])?.id !== x.id) return false;
    const own = h.slice(-12).filter((k) => t.ayahAt(k)?.id === x.id).map((k) => t.plainAt(k));
    const said = new Set(normalizeTranscript(`${this.cuts.at(-1)?.said ?? ''}`).split(' '));
    return own.length >= 2 && own.filter((w) => said.has(w)).length >= Math.min(3, own.length);
  }

  /** Before any word of his was followed: the locator's vote is short (the best place must beat the next by half again
   *  and one, and a word the transcript writes otherwise than the mushaf's plain text, «لكن» for «لاكن», gives no vote),
   *  but his words read word for word at one place of the mushaf and at no other. 2026-12-05: «لكن الله يشهد بما أنزل
   *  إليك» (03:21, 03:54) and 47:1 whole, eight words (03:30), were refused, the placing left to the teacher's
   *  open_mushaf (Hafs's number, the mic held 2-4 s for it, an invitation over him) or to the next ayah (13 s with an
   *  empty screen), W6 §5. Each of the locator's best places is read by a tracker of its own: four words or more
   *  followed in order, all of them but one at most, and no other place within one word of that. */
  /** His words are a request, or just after one («شغّل ثلاث آيات من | وإذ ابتلى إبراهيم ربه»): an ayah's words in it are
   *  no recitation and place nothing. */
  private inRequest(): boolean {
    return isTalk(plain(`${Date.now() - this.lastAskedAt < ASKED_MS ? this.lastAsked : ''} ${this.you}`));
  }

  private readsAtOne(said = this.unplaced, guessed = false): { ayah: Ayah; from: number } | null {
    const m = this.deps.mushaf;
    if (this.praying || this.exam || (!guessed && (this.everFollowed || this.tracker.matched > 0)) || said.length < 4 || !this.locator) return null;
    // an ayah's words said in a request, or right after one, are no recitation («شغّل ثلاث آيات من | وإذ ابتلى إبراهيم ربه»)
    if (isTalk(plain(`${Date.now() - this.lastAskedAt < ASKED_MS ? this.lastAsked : ''} ${this.you}`))) return null;
    const read = (ayah: Ayah, from: number) => {
      const rest = said.slice(from);
      const t = new PositionTracker();
      // (three ayat: a place read from further back must not reach the best one itself and stand as its rival)
      t.setRange(rangeFrom(m.quran, ayah.s, ayah.a, 2, 3), false, m.diffs);
      t.feed(rest.join(' ') + ' ');
      const h = t.hits;
      // the words that read there one after the other (a place where they read apart, or out of order, is no reading)
      let run = h.length ? 1 : 0;
      for (let i = 1, n = 1; i < h.length; i++) run = Math.max(run, (n = h[i] === h[i - 1] + 1 ? n + 1 : 1));
      const whole = t.onTrack && t.jumps === 0 && h.every((k, i) => i === 0 || k > h[i - 1]);
      const hits = whole ? h.length : run;
      return { hits, reads: whole && hits >= 4 && hits >= rest.length - 1 && h[h.length - 1] - h[0] <= hits };
    };
    let best: { ayah: Ayah; from: number } | null = null, bestHits = 0, next = 0;
    for (const c of this.locator.candidates(said)) {
      // (the whole stretch from its first word, or from the first word the locator found there)
      const whole = read(c.head, 0), part = c.from > 0 ? read(c.ayah, c.from) : whole;
      let r = whole.reads || whole.hits >= part.hits ? { ...whole, ayah: c.head, from: 0 } : { ...part, ayah: c.ayah, from: c.from };
      // ...or the whole stretch from the first word of the ayah its first found word is in: the head is counted back
      // one transcript word for one of the mushaf's, and «يا أيها», two words written for one («يَٰٓأَيُّهَا»), put it
      // at the end of the ayah before (12-05 15:56: «يا أيها الذين آمنوا أطيعوا الله ورسوله», 8:20 and nowhere else,
      // read from 8:19 with a leap into 8:20: not placed)
      if (!r.reads && c.from > 0 && c.head.id !== c.ayah.id) {
        const own = read(c.ayah, 0);
        if (own.reads && own.hits >= r.hits) r = { ...own, ayah: c.ayah, from: 0 };
      }
      if (r.hits > bestHits) {
        next = bestHits;
        bestHits = r.hits;
        best = r.reads ? { ayah: r.ayah, from: r.from } : null;
      } else next = Math.max(next, r.hits);
    }
    if (!best || next > bestHits - 2) return null;
    if (!guessed) this.ev.onEvent(`his words read at ${best.ayah.s}:${best.ayah.a} and nowhere else (${bestHits} of ${said.length - best.from} in order; next best ${next})`);
    return best;
  }

  /** After a resume, or with a page shown before he read anything, his place is the app's guess until his own words
   *  decide it (X16 12-06). 11-26 23:51: resumed at Hud 11:85, he read al-ʿAnkabut 29:36 right; its opening «وإلى مدين
   *  أخاهم شعيبا» is Hud 11:83's too, the ayah two behind the resume place (in its range): followed there, then his
   *  «فقال يا قوم اعبدوا الله وارجوا اليوم الآخر» got «أعِد» back to Hud twice (J1 #44, #45). His first words followed in
   *  the guessed ayah itself confirm it: a mutashabih read on from there stays a slip (the resume note says so to the
   *  teacher). Begun elsewhere, the words he has said since are read word for word over the mushaf (readsAtOne): at one
   *  place only, outside the range, he is placed there; inside it, the tracker's place stands. An opening shared by
   *  several ayat reads at all of them and moves nothing. Three stretches on, the guess is over. No wait: this runs on
   *  the words as they come in, before the teacher's answer is judged. */
  private guessPlace(chunk: string, hitsBefore: number) {
    const g = this.guess, t = this.tracker, m = this.deps.mushaf;
    if (!g || this.praying || this.exam || !m) return;
    if (!g.stretches && t.ayahAt(t.hits[hitsBefore] ?? -1)?.id === g.at.id) return void (this.guess = null);
    // (a word said again over the cut, «شعيبا. | شعيبا فقال», once: a word read twice is no reading at any place)
    // (...and never fewer than this chunk's own words, as remember() keeps them: a long first chunk keeps its head, X14)
    const ws = normalizeTranscript(chunk).split(' ').filter((w) => w.length >= 2);
    g.words = notAyahWords([...g.words, ...ws]).filter((w, i, a) => w !== a[i - 1]).slice(-Math.max(24, ws.length));
    g.stretches++;
    // (a chunk followed whole in the range moves nothing: the search over the mushaf, 20-60 ms on the VM and several
    // times that on a phone, runs inside his transcript's handler only when words of it were not followed; R1 F1, X27)
    if (t.hits.length - hitsBefore >= ws.length) return void (g.stretches >= 3 && (this.guess = null));
    this.locator ??= new MushafLocator(m.quran);
    const found = this.readsAtOne(g.words, true);
    if (found && !t.ayat.includes(found.ayah)) {
      const was = t.current();
      if (this.tooFast()) return void (g.words = []);
      this.ev.onEvent(`guessed place ${was ? `${was.s}:${was.a}` : '?'} (from ${g.at.s}:${g.at.a}): his words read at ${found.ayah.s}:${found.ayah.a}, placed there`);
      this.placeAt(found.ayah, g.words.slice(found.from), true);
      return;
    }
    if (found || g.stretches >= 3) this.guess = null;
  }

  /** The first of his words that reads at the place found. The locator knows a word only as `c` writes it, one for one:
   *  «يا أيها» (two words written for «يَٰٓأَيُّهَا»), «آمنوا» (c «ءامنوا»), «هذا» (c «هاذا»), the opening letters said by
   *  their names are no words to it, so his place began at the first word it knew and the words before that were never
   *  written (X5's sweep of 12-06: «يا أيها الذين آمنوا استعينوا بالصبر والصلاة…» as his first words, placed at 2:152
   *  with «يَٰٓأَيُّهَا اَ۬لذِينَ ءَامَنُواْ» not read; 74 of the 83 ayat opening with «يا أيها» that are placed so; the owner
   *  12-05: «it still removes my first phrase»). The words before `from` are his too when the stretch from one of them
   *  reads from the first word of the ayah found, or of the ayah before it, word after word: every word of it followed
   *  but one at most, in order, one word of the mushaf passed over at most, and up to the ayah found. */
  private headFrom(found: { ayah: Ayah; from: number }): { ayah: Ayah; from: number } {
    const m = this.deps.mushaf;
    if (found.from <= 0) return found;
    const i0 = m.quran.indexOf(found.ayah);
    const before = m.quran[i0 - 1]?.s === found.ayah.s ? m.quran[i0 - 1] : undefined;
    // (each start was read whole by two trackers, ~1 ms each per start on the VM: 0.1-0.7 s before a place 24-100 words
    // into one long chunk, inside his transcript's handler; Codex #3, R1 F2, X27)
    const trial = (ayah: Ayah, words: string[]) => {
      const t = new PositionTracker();
      t.setRange(rangeFrom(m.quran, ayah.s, ayah.a, 2, 4), false, m.diffs);
      t.strict = this.praying;
      t.feed(words.join(' ') + ' ');
      return t;
    };
    // (…and only from a word that may be the ayah's first: one to four of his words from the first or the second, put
    // together, near it; an ayah that opens with letters is always tried)
    const firsts = new Map<Ayah, string[]>();
    const mayOpen = (ayah: Ayah, rest: string[]) => {
      if (!firsts.has(ayah)) {
        const ws = normalizeTranscript(ayah.c || ayah.t).split(' ').filter(Boolean);
        firsts.set(ayah, !ws[0] || ws[0].length <= 2 || OPENING_SAID.test(ws[0]) ? [] : [ws[0], ws[0] + (ws[1] ?? '')]);
      }
      const F = firsts.get(ayah)!;
      if (!F.length) return true;
      for (let s0 = 0; s0 < 2; s0++)
        for (let n = 1, j = ''; n <= 4 && s0 + n <= rest.length; n++) {
          j += rest[s0 + n - 1];
          if (F.some((f) => sim(j, f) >= 0.5)) return true;
        }
      return false;
    };
    for (let i = 0; i < found.from; i++) {
      const rest = this.unplaced.slice(i);
      for (const ayah of [found.ayah, ...(before ? [before] : [])]) {
        if (!mayOpen(ayah, rest)) continue;
        const t = trial(ayah, rest);
        const h = t.hits;
        let gaps = 0;
        for (let j = 1; j < h.length; j++) gaps += h[j] <= h[j - 1] || h[j] > h[j - 1] + 2 ? 9 : h[j] - h[j - 1] - 1;
        if (h.length < 4 || h[0] !== 0 || gaps > 1 || t.seen - t.matched > 1 || t.ayahAt(h[h.length - 1])!.id < found.ayah.id) continue;
        this.ev.onEvent(`his words read at ${ayah.s}:${ayah.a} from its first word (${found.from - i} before the first one found)`);
        return { ayah, from: i };
      }
    }
    return found;
  }

  /** His voice's time (ms, loudSpan) in the stretches whose words may still be on their way: the one last cut, the ones
   *  before it that got no word back yet (a transcript comes late after a held turn or a reconnect), and the one being
   *  said. null: more such stretches than are kept. */
  private unwritten(): number | null {
    let ms = loudSpan(this.sound, this.soundVoiced).ms;
    for (let i = this.cuts.length - 1; i >= 0; i--) {
      ms += this.cuts[i].loud?.ms ?? 0;
      if (i > 0 && this.cuts[i - 1].said.trim()) return ms;
    }
    return this.cuts.length >= 10 ? null : ms + this.loudCarry;
  }

  /** The words written since the last cut, and the seconds his voice had for them (unwritten). null: it cannot be
   *  told: no mic (tests), no cut yet, a quiet voice (LOUD.min: the segmenter misses most of it), under a second of
   *  voice at his level. */
  private writtenPace(): { words: number; sec: number } | null {
    const c = this.cuts.at(-1);
    if (!this.micFrames || !c?.loud || c.loud.top < LOUD.min) return null;
    const words = normalizeTranscript(`${c.said} ${this.chunkText}`).split(' ').filter(Boolean).length;
    const ms = this.unwritten();
    return ms !== null && ms >= 1000 ? { words, sec: ms / 1000 } : null;
  }

  /** More words were written than his voice had time for (FAST_PACE): the transcript's own (an ayah it knows, written
   *  whole for a few of its words, or for another's), not his. No place is taken from them, and they find none later:
   *  he is where he was, with no place if he had none. Only a first place is asked this (findPlace before his place is
   *  confirmed, guessPlace): nothing waits, and no «أعِد» or fath at a known place passes through here. */
  private tooFast(): boolean {
    const p = this.writtenPace();
    if (!p || p.words < FAST_WORDS || p.words <= p.sec * FAST_PACE) return false;
    this.ev.onEvent(`${p.words} words written for ${p.sec.toFixed(1)} s of his voice: not his, no place taken from them`);
    this.unplaced = [];
    return true;
  }

  /** `followed`: his words followed in the open range before this chunk. */
  private findPlace(chunk: string, followed = this.tracker.matched) {
    const m = this.deps.mushaf;
    if (!m) return; // (tests without a mushaf)
    this.remember(chunk);
    this.locator ??= new MushafLocator(m.quran);
    const open = new Set(this.tracker.ayat.map((x) => x.id));
    // (a vote too close to call is read word by word at the places it was split between: a whole ayah that opens as
    // others do is placed once a word of its own is heard, W6 §5)
    const found = this.locator.locate(this.unplaced, (x) => open.has(x.id)) ?? (this.inRequest() ? null : this.locator.locateRead(this.unplaced, (x) => open.has(x.id), m.diffs)) ?? this.readsAtOne(); // (W15: his first words at one place only)
    let at = found?.ayah;
    if (!found || !at) return;
    if (!this.praying && this.slipFromAnchor(at, false)) return; // a mutashabih of where he stopped: the teacher says «أعد»
    // ...or of the place he is followed at: his place stays, and the teacher judges by its text (no note: the words do
    // not read there, which is all it needs to know)
    const was = this.twin?.of === this.tracker.ayat ? this.twin : null;
    const twin = this.praying ? '' : this.twinOf(at, false, followed);
    if (twin) {
      if (this.twin !== was) this.ev.onEvent(`slip ${at.s}:${at.a} (${twin}): not placed`);
      // recitation, though not his place's: what he says next is cut at his breath, not as talk (not where findPlace
      // was not asked before 12-05, a confirmed place with no slip recorded: the stretches' timing stays as it was)
      if (!(this.tracker.ayat.length && this.tracker.matched >= 6 && !was)) this.reciting = true;
      return;
    }
    // (his place is confirmed: from here only the place he read on at after a slip there is followed; any other move
    // is the teacher's to open, as before)
    // ...and, since 12-05, a new place he went to from its first word (freshMove), which is not his slip
    const confirmed = !this.praying && !!this.tracker.ayat.length && this.tracker.matched >= 6 && !(was && !this.twin);
    // (his first place: from the first of his words that reads there, not the first one the locator knew)
    const head = confirmed ? found : this.headFrom(found);
    const start = confirmed ? this.freshMove(found) : head.from;
    if (start < 0) return;
    if (!confirmed && this.tooFast()) return;
    at = head.ayah;
    const left = this.tracker.current();
    if (confirmed) this.ev.onEvent(`moved ${left ? `${left.s}:${left.a}` : '?'}→${at.s}:${at.a} (a new place, from its first word: «${this.unplaced.slice(start).join(' ')}»)`);
    this.placeAt(at, this.unplaced.slice(start), confirmed || !!was, this.unplaced.slice(0, start));
  }

  /** His place is `at` now, read from `words` (findPlace, guessPlace); `fresh`: the stretches the next «أعِد» judges
   *  begin there (also when nothing of his was followed before). The teacher gets the place's text. `before`: his words
   *  said before `words` (findPlace only), judged at his first place as a slip at the ayah's head (wrongHead, X18). */
  private placeAt(at: Ayah, words: string[], fresh: boolean, before?: string[], back?: { word: number; note: string }) {
    const m = this.deps.mushaf;
    this.guess = null;
    const range = rangeFrom(m.quran, at.s, at.a, 3);
    this.exam = null;
    this.anchor = null;
    const none = !this.tracker.matched; // (no word of his followed before: his first place)
    this.tracker.setRange(range, false, m.diffs);
    this.tracker.strict = this.praying;
    if (back) this.tracker.startAt(at, back.word); // (back where he left the ayah: backPastLeft)
    const m0 = this.tracker.mark(), reached = this.tracker.reached;
    const h0 = this.tracker.hits.length;
    if (words.length) this.tracker.feed(words.join(' ') + ' ');
    // (his first words, said where the ayah's own were due, none of them: a slip, the teacher told so with the text)
    const slip = none && before ? this.headSlip(before, m0, h0) : null;
    // ...and so his first place, found from his words (W18 12-05: placed at 4:165 from «لكن الله يشهد بما أنزل إليك»,
    // the «أعِد» on his right «أنزله بعلمه والملائكة» found nothing of his stretch read: move_1205 §2)
    if (fresh || none) {
      // the stretches the next «أعِد» judges begin at the new place: the marks taken before it are of the range he left
      // (from them every guard found the words read here a leap, and the second ear judged them against his old place)
      this.stretchFrom = this.lastCut = m0;
      this.stretchMark = { ...m0, reached };
      this.judgedTo = null;
      const c = this.cuts.at(-1);
      if (c && c.of !== this.tracker.ayat) [c.m, c.of] = [m0, this.tracker.ayat];
    }
    this.reveal(true);
    this.unplaced = [];
    this.lastRecitedAt = Date.now();
    this.reciting = true;
    this.current = { s: at.s, a: at.a };
    const name = m.surahs.find((x) => x.no === at.s)?.name_ar ?? '';
    this.ev.onPosition(`سورة ${name} · من الآية ${at.a}`);
    this.lineS = at.s;
    this.ev.onReciting(this.current);
    this.ev.onEvent(`placed ${at.s}:${at.a}`);
    this.prefetchFath();
    const ref = formatReference(range, m.surahs, m.diffs, riwayaOf(m.key).short);
    this.refUntil = range.length - 1;
    const who = this.praying ? 'المصلي' : 'القارئ';
    this.send({ realtimeInput: { text: `${back ? back.note : `(ملاحظة آلية من التطبيق: ${who} يقرأ الآن من سورة ${name}، الآية ${at.a}. هذا نصّها المرجعي فاحكم به${slip ? `. ${slipNote(slip)})` : '، ولا تقل شيئاً الآن.)'}`}\n${ref}` } });
  }

  /** The tracker follows the expected answer, so a fath (asked, or after a long stop) comes from it and not from
   *  the place recited before the exam. No ayat (the question asks for a surah name): nothing to follow. */
  private openExam(want: { s: number; a: number }[]) {
    const m = this.deps.mushaf;
    const ayat = want.map((w) => m.quran.find((x) => x.s === w.s && x.a === w.a)).filter((x): x is Ayah => !!x);
    this.tracker.setRange(ayat, false, m.diffs);
    // the ayah just before or after is not «elsewhere» (starting a little early, going on after the answer)
    const near = new Set(ayat.flatMap((x) => [x.id - 1, x.id, x.id + 1]));
    this.exam = { ayat, near, told: new Set() };
    this.endLesson('exam');
    this.anchor = null;
    this.unplaced = [];
    this.reciting = false; // no fath before the answer starts
    this.lastRecitedAt = 0;
    this.lapseSent = false;
    if (ayat[0]) this.current = { s: ayat[0].s, a: ayat[0].a };
    this.ev.onEvent(`exam ${ayat.map((x) => `${x.s}:${x.a}`).join(',') || 'name'}`);
  }

  /** The answer does not follow the expected ayat: find where in the mushaf it is from, and tell the teacher. */
  private examElsewhere(chunk: string) {
    const m = this.deps.mushaf;
    const exam = this.exam;
    if (!exam?.ayat.length) return;
    this.remember(chunk);
    this.locator ??= new MushafLocator(m.quran);
    // the whole mushaf, the expected ayat included: a clear place elsewhere (mutashabihat that fit both stay unknown)
    const at = this.locator.locate(this.unplaced)?.ayah;
    if (!at || exam.near.has(at.id) || exam.told.has(at.id)) return;
    exam.told.add(at.id);
    this.unplaced = [];
    this.tracker.setRange(exam.ayat, false, m.diffs); // a fath now is the beginning of the expected answer
    this.reciting = false; // and only when asked: the teacher says «أعد» first
    const name = m.surahs.find((x) => x.no === at.s)?.name_ar ?? '';
    const want = exam.ayat;
    const wantName = m.surahs.find((x) => x.no === want[0]?.s)?.name_ar ?? '';
    this.ev.onEvent(`exam elsewhere ${at.s}:${at.a}`);
    this.send({ realtimeInput: { text: `(ملاحظة آلية من التطبيق: ما يقرؤه الآن ليس الجواب المطلوب: هو من سورة ${name}، الآية ${at.a} بعدّ ${riwayaOf(m.key).short}، والجواب المطلوب من سورة ${wantName}، الآية ${want[0]?.a}. احكم بهذا لا بحفظك: «أعِد»، وإن سألك عمّا قرأه فأخبره بموضعه هذا، ولا تكشف الجواب إلا إذا طلب الفتح.)` } });
  }

  /** The model misses skipped ayat (a jump to a similar ayah); the client's alignment tells it plainly. */
  /** The session so far, for the model: how long, what was read, every «أعد» with what was heard and the mushaf there. */
  private sessionReview(): string {
    const m = this.deps.mushaf;
    const name = (s: number) => m.surahs.find((x) => x.no === s)?.name_ar ?? String(s);
    const min = Math.round((Date.now() - (this.startedAt || Date.now())) / 60000);
    const read = this.runs.map((r) => `سورة ${name(r.s)} من الآية ${r.from}${r.to > r.from ? ` إلى ${r.to}` : ''}`).join('، ') || 'لم تُقرأ آية بعد';
    const cur = this.tracker.current();
    const now = cur ? `الموضع الآن: سورة ${name(cur.s)}، الآية ${cur.a}.` : '';
    const redos = this.redos.length
      ? `التنبيهات (${this.redos.length}):\n` + this.redos.map((r, i) => `${i + 1}) ${r.where} — سُمع: «${r.heard.slice(0, 80)}»؛ المصحف: «${r.printed.slice(0, 120)}»`).join('\n')
      : 'لا تنبيه («أعِد») حتى الآن.';
    // (a new session, after «إنهاء» or a reload, knows nothing of the one before it: today's earlier ones are told too.
    // 12-08 11:27: «ماذا قرأت في هذه الحصة؟» 5 s after a 64-minute session → «لم تقرأ شيئاً بعد»)
    const before = this.deps.today?.() ?? '';
    const today = before ? `\nوقبل هذه الجلسة اليوم، على هذا الجهاز (جلسات منفصلة):\n${before}\n(إن سأل عمّا قرأ اليوم أو في هذه الحصة فاذكر هذه أيضاً.)` : '';
    return `الجلسة منذ ${min} دقيقة. ما قُرئ: ${read}. ${now}\n${redos}${today}\n(هذه وقائع التطبيق: اذكرها كما هي، باختصار؛ وما لم تسمعه أنت بوضوح فلا تزد عليه حكماً.)`;
  }

  /** A generation is done. The tool answer or the note it replied to is answered now, so a later reply on nothing is no
   *  answer to them (11-09 22:51: «تم الانتقال…» answered set_option, then «كيف يمكنني مساعدتك الآن؟» 7 s later on nothing
   *  played as «asked»). A question the app holds the data for, muted because the model answered it from memory, gets the
   *  data now: the model answers that note. */
  private answeredAsk(said: string): boolean {
    const at = this.genAt;
    this.genAt = 0;
    if (said && !this.muted && at) {
      // a reply that began after the tool's answer is that answer; one after a note, only when nothing of his came since
      // (else it is the reply to his words, and the note's may still follow a generation later)
      if (this.toolAt && this.toolAt <= at) this.toolAt = 0;
      if (this.noteAt && this.noteAt <= at && this.heardWords === 0) this.noteAt = 0;
    }
    const ask = this.dataAsk;
    if (ask && !ask.called && this.muted && this.mutedWhy.startsWith('no data')) {
      this.dataAsk = null;
      this.sendAskData(ask.tool, ask.s, ask.a);
      return true;
    }
    return false;
  }

  private sendAskData(tool: DataTool, s?: number, a?: number) {
    this.ev.onEvent(`data note: ${tool}`);
    const m = this.deps.mushaf;
    if (tool === 'play_recitation') {
      const name = m.surahs.find((y) => y.no === s)?.name_ar ?? String(s);
      this.nudgedAt = Date.now(); // (the play_recitation this note brings answers his question: askedToPlay)
      this.send({ realtimeInput: { text: `(ملاحظة آلية من التطبيق: سأل عن الآية التي قبل موضعه، وهي الآية ${a} من سورة ${name} بعدّ ${riwayaOf(m.key).short}. استدعِ play_recitation الآن بـ surah=${s} و from_ayah=${a} و to_ayah=${a} ليسمعها بصوت القارئ المسجّل، ولا تتلُها أنت، واسكت حتى تنتهي.)` } });
      return;
    }
    const x = tool === 'ayah_count' ? m.surahs.find((y) => y.no === s) : undefined;
    const text =
      tool === 'ayah_count'
        ? `(ملاحظة آلية من التطبيق: سأل عن عدد آيات سورة ${x?.name_ar}: هي ${x?.ayah_count} آية في مصحف ${riwayaOf(m.key).short} (${riwayaOf(m.key).count}). أجبه بهذا العدد في جملة قصيرة، لا بما تحفظه من عدّ آخر.)`
        : tool === 'past_sessions'
        ? `(ملاحظة آلية من التطبيق: سأل عن موضعه أو أخطائه في الجلسات السابقة، وهذا سجلّها على هذا الجهاز، الأحدث أولاً: ${this.deps.pastSessions() || 'لا توجد جلسات سابقة على هذا الجهاز.'} أجبه منه وحده في جملة قصيرة، ولا تذكر موضعاً ليس فيه؛ وإن سأل أين وقف فاذكر الكلمات التي وقف عندها كما هي مضبوطة فيه، ثم السورة ورقم الآية.)`
        : `(ملاحظة آلية من التطبيق: طلب مراجعة الجلسة، وهذه وقائعها من سجلّ التطبيق: ${this.sessionReview()} أجبه منها وحدها باختصار.)`;
    this.send({ realtimeInput: { text } });
  }

  /** His talk asks what only a tool knows («أين بقيت آخر مرة؟», «راجع الجلسة»): a reply before that tool is called is muted
   *  (whyMute «no data») and the app sends the data instead. */
  private askedData(heard: string, words: number, talk: boolean) {
    if (!talk || words > 10) return;
    const said = heard.replace(/[؟?!.،,:]/g, ' ').replace(/\s+/g, ' ').trim();
    const ask = DATA_ASKS.find((d) => d.rx.test(said)) ??
      // «أين بقيت؟» before anything was read in this session is about the last one
      (!this.everFollowed && /(^| )(اين|فين|وين) ?(بقيت|وقفت|وصلت)( |$)/.test(said) ? { tool: 'past_sessions' as const } : undefined);
    if (ask && !(this.dataAsk?.tool === ask.tool && Date.now() - this.dataAsk.at < DATA_ASK_MS)) {
      this.dataAsk = { tool: ask.tool, at: Date.now(), called: false };
      this.ev.onEvent(`asks ${ask.tool}: «${said.slice(0, 40)}»`);
    }
    // how many ayat a surah has: the one he names, else the one he is in
    // (not «كم آية قرأتُ / حفظتُ / بقي من سورة البقرة؟»: that count is his own, not the surah's)
    if (!ask && AYAH_COUNT_ASK.test(said) && !/(^| )(قرات|قراتها|قرانا|حفظت|حفظنا|راجعت|تلوت|اخطات|بقي|بقيت|باقي|الباقيه|اقرا|ساقرا|احفظ|ساحفظ|نقرا)( |$)/.test(said) && !(this.dataAsk?.tool === 'ayah_count' && Date.now() - this.dataAsk.at < DATA_ASK_MS)) {
      const s = this.surahNamed(said) ?? (/(^| )(هذه|هاته|هاذي|هاد) السوره( |$)|(^| )(فيها|اياتها)( |$)/.test(said) ? this.current?.s : undefined);
      if (s) {
        this.dataAsk = { tool: 'ayah_count', at: Date.now(), called: false, s };
        this.ev.onEvent(`asks ayah_count ${s}: «${said.slice(0, 40)}»`);
      }
    }
    // the ayah before his place (S2 bug 9: 12-08 12:15:07 26 s, «أسألك ما الآية التي قبلها؟» at 39:9 answered with 39:8
    // recited in the model's own voice, Hafs spelling, against the prompt): a reply before play_recitation is called is
    // muted and the model told to call it for that ayah, so that the recording is heard
    // («it» is the ayah of the last word he read; with nothing read since his place was set, a resume or a page opened at
    // an ayah's head, the ayah he stands at: L1 12-15, resumed at Warsh 39:9 w0, 39:7 was asked for)
    const here = (this.tracker.matched > 0 ? this.tracker.ayahAt(this.tracker.at() - 1) : undefined) ?? this.current;
    if (!ask && PREV_ASK.test(said) && !this.praying && !this.exam && !this.lesson && here && here.a > 1 && !(this.dataAsk?.tool === 'play_recitation' && Date.now() - this.dataAsk.at < DATA_ASK_MS)) {
      this.dataAsk = { tool: 'play_recitation', at: Date.now(), called: false, s: here.s, a: here.a - 1 };
      this.ev.onEvent(`asks play_recitation ${here.s}:${here.a - 1}: «${said.slice(0, 40)}»`);
    }
  }

  /** The surah his words name («سورة الملك», «يس»): the longest name of this mushaf's surahs they hold, after «سورة»
   *  when the name is a short one. */
  private surahNamed(said: string): number | undefined {
    const text = ` ${said} `;
    let best: { no: number; len: number } | undefined;
    for (const x of this.deps.mushaf.surahs) {
      const name = normalizeTranscript(x.name_ar);
      if (!name || (best && name.length <= best.len)) continue;
      if (text.includes(` سوره ${name} `) || text.includes(` ايات ${name} `) || (name.length >= 4 && text.includes(` ${name} `))) best = { no: x.no, len: name.length };
    }
    return best?.no;
  }

  /** He asks why the last «أعد»: the model answers from what was written and the mushaf, or admits it may have misheard. */
  private explainRedo() {
    const f = this.redoFacts;
    if (!f) return;
    this.ev.onEvent(`why «أعد»: heard «${f.heard.slice(0, 60)}» at ${f.where}`);
    this.send({
      realtimeInput: {
        text:
          `(ملاحظة آلية من التطبيق: يسأل القارئ عن سبب آخر «أعِد». الحقائق: ما كُتب من قوله في ذلك المقطع: «${f.heard}»؛ وكلمات المصحف في موضعه (${f.where}): «${f.printed}». ` +
          (f.missed ? `وأول ما لم يُتابَع من كلمات المصحف في قوله: «${f.missed}». ` : '') +
          'إن كان بينهما فرق واضح يغيّر الكلمة فاذكره بكلمات قليلة. وإن لم تجد فرقاً، أو كان الفرق مما تخطئ فيه الكتابة (حرف أول ساقط، همزة، لام، «ال»، آخر كلمة خافت، أو عددٌ كُتب أرقاماً: «7 أيام» لا يعني أنه قال «سبعة») فقل إنك لعلك أخطأت السمع وإنه يكمل، ولا تخترع سبباً من حفظك. وله أن يقول «شغّل ما قلت» ليسمع تسجيل ما قال.)',
      },
    });
  }

  /** Seconds he could have spent on the words left out (what his followed words do not explain), and the seconds those
   *  words would need at his pace. With the mic: his voice in the stretches that matched nothing since the last followed
   *  chunk, and in the jump's own stretch beyond its words. Without (tests): the clock since the last followed chunk,
   *  less the chunk's own words. */
  private spareTime(leftWords: number): { spare: number; need: number } {
    const p = this.paced; // the stretch of this chunk is not in it yet
    const words = p.reduce((n, x) => n + x.words, 0);
    if (this.micFrames > 0) {
      const voiced = p.reduce((n, x) => n + x.voiced, 0);
      const per = words >= 6 ? Math.min(2.5, Math.max(0.25, voiced / 1000 / words)) : VOICED_PACE_S;
      const spare = (this.voiceUnmatched + Math.max(0, this.cutVoiced - this.cutWords * per * 1000)) / 1000;
      return { spare, need: leftWords * per * SKIP_SHARE };
    }
    const span = p.length >= 2 ? words - p[0].words : 0;
    const per = span >= 6 ? Math.min(3, Math.max(0.3, (p[p.length - 1].at - p[0].at) / 1000 / span)) : PACE_S;
    return { spare: Math.max(0, this.skipGapMs / 1000 - this.skipWords * per), need: leftWords * per * SKIP_SHARE };
  }

  /** The chunk is only the prayer's own words (takbir, tasmi', tahmid), and they are not the mushaf's next words (29:45
   *  «…ولذكر / الله أكبر…» cut between the two). */
  private salatWords(t: string): boolean {
    const n = normalizeTranscript(t);
    return SALAT_WORDS.test(n) && !this.tracker.nextWords(2).startsWith(n.split(' ').slice(0, 2).join(' '));
  }

  /** The isti'adha and the basmala heading a chunk: what follows them is the recitation. Not when they are the mushaf's
   *  next words (al-Fatiha's first ayah in the counts that hold it, 27:30). */
  private opening(t: string): { rest: string; text: string } | null {
    const n = normalizeTranscript(t);
    // the basmala's tail, its head just before («Bismillah» in Latin, then «الرحمن الرحیم»: 11-08 23:00, his own audio)
    if (Date.now() - this.openedAt < 8000 && /^الرحمن الرحيم( |$)/.test(n) && this.tracker.nextWords(2) !== 'الرحمن الرحيم') {
      this.openedAt = Date.now();
      return { rest: n.slice('الرحمن الرحيم'.length).trim(), text: 'الرحمن الرحيم' };
    }
    const m = n.match(OPENING);
    if (!m) return null;
    if (m[0].includes('بسم') && this.tracker.nextWords(2) === 'بسم الله') return null;
    this.openedAt = Date.now();
    return { rest: n.slice(m[0].length).trim(), text: m[0].trim() };
  }

  /** His line's head when he opened with the isti'adha or the basmala: the basmala as this riwaya's mushaf prints it
   *  (the end of 27:30), never located in the mushaf as an ayah (11-08 23:02: written as 27:30, all in doubt). */
  private openingWords(): YouWord[] {
    const o = this.youOpening;
    if (!o) return [];
    const out: YouWord[] = [];
    if (o.includes('اعوذ')) out.push({ t: ISTIADHA, ok: true });
    if (o.includes('بسم') || o.includes('الرحمن الرحيم')) {
      const x = this.deps.mushaf?.quran.find((y) => y.s === 27 && normalizeTranscript(y.c || y.t).endsWith('بسم الله الرحمن الرحيم'));
      const toks = x ? x.t.split(/\s+/).filter((w) => /[ء-يٱ-ۓ]/.test(w)) : [];
      const all = toks.length >= 4 ? toks.slice(-4) : 'بسم الله الرحمن الرحيم'.split(' ');
      out.push({ t: (o.includes('بسم') ? all : all.slice(2)).join(' '), ok: true }); // the tail alone: its two words
    }
    return out;
  }

  /** His words, not followed at the place opened for another surah's ayah he recited in the middle of one of his own
   *  (leftFor), read on in order in the surah he left, after the ayah he left unfinished: he came back and left out its
   *  rest (12-07 01:08:45: «…وهديناه | قل أعوذ برب الفلق», 113:1 opened announced, then «فلا اقتحم العقبة», 90:11, and
   *  «النجدين» never said; the 11-21 build placed him at 90:11 in silence, the 12-16 code followed nothing: I1 #23). His
   *  place is the ayah he left again, at the word he left it, and the teacher is told to say «أعِد» (as reportSkip does).
   *  Back inside that ayah (its rest, or its head again), nothing is said and findPlace places him as before. It runs on
   *  his words as they come in, before the teacher's answer to them: no «أعِد» or fath waits for it. */
  private backPastLeft(chunk: string): boolean {
    const left = this.leftFor, m = this.deps.mushaf;
    if (!left || !m) return false;
    const c = this.tracker.ayahAt(this.tracker.reached - 1); // (the last word of his followed at the place opened)
    // (a minute on, his place moved since (another open, a page, a placing), or he read on in the surah opened past the
    // ayah opened: he went there)
    if (Date.now() - left.at > RETURN_MS || this.tracker.ayat !== left.of || this.praying || this.exam || (c && c.id > left.opened.id)) {
      this.leftFor = null;
      return false;
    }
    // (he recited the ayah opened: its head was in his words at the call, or words of it are followed since)
    if (!left.recited && !this.tracker.matched) return false;
    left.heard = notAyahWords([...left.heard, ...normalizeTranscript(chunk).split(' ').filter((w) => w.length >= 2)]).slice(-12);
    const t = new PositionTracker();
    t.setRange(rangeFrom(m.quran, left.ayah.s, left.ayah.a, 2, 6), false, m.diffs);
    t.startAt(left.ayah, left.word);
    const k0 = t.at();
    let k1 = k0;
    while (t.ayahAt(k1)?.id === left.ayah.id) k1++;
    t.feed(left.heard.join(' ') + ' ');
    const h = t.hits;
    // three of his words or more read there one after the other, in order (a word or two tell nothing)
    let run = h.length ? 1 : 0;
    for (let i = 1, n = 1; i < h.length; i++) run = Math.max(run, (n = h[i] === h[i - 1] + 1 ? n + 1 : 1));
    if (run < 3 || !t.onTrack || h.some((k, i) => i > 0 && k <= h[i - 1])) return false;
    this.leftFor = null;
    const to = t.ayahAt(h[0]);
    if (!to || to.id <= left.ayah.id) return false; // back in the ayah he left: no skip
    const rest = t.printed(k0, k1).replace(/\s*[٠-٩]+$/, '');
    const name = m.surahs.find((x) => x.no === left.ayah.s)?.name_ar ?? '';
    const other = m.surahs.find((x) => x.no === left.opened.s)?.name_ar ?? '';
    const more = to.id - left.ayah.id > 1 ? ` والآيات بعدها إلى الآية ${to.a - 1}` : '';
    this.ev.onEvent(`back in ${to.s}:${to.a} past the rest of ${left.ayah.s}:${left.ayah.a} («${rest}»), ${Math.round((Date.now() - left.at) / 1000)}s after he left it for ${left.opened.s}:${left.opened.a}: his place ${left.ayah.s}:${left.ayah.a} again, «أعِد» asked`);
    const note = `(ملاحظة آلية من التطبيق: خرج القارئ في وسط الآية ${left.ayah.a} من سورة ${name} إلى سورة ${other}، ثم رجع إلى سورة ${name} فقرأ من الآية ${to.a} وترك بقية الآية ${left.ayah.a} («${rest}»)${more}. قل له «أعِد» الآن كما تنبّهه على أي خطأ (دون أن تقرأ له شيئاً). موضعه الآية ${left.ayah.a} من سورة ${name}: هذا نصّها المرجعي فاحكم به.)`;
    this.placeAt(left.ayah, left.heard, true, undefined, { word: left.word, note }); // (his words followed past the rest: the «أعِد» names it)
    return true;
  }

  private reportSkip({ from, to, moved }: { from: Ayah; to: Ayah; moved: boolean }) {
    this.tracker.skipped = null;
    // he turned the page himself a moment ago and reads on from it: he went there (openAt kept his place meanwhile)
    const turned = this.turned;
    this.turned = null;
    if (turned && Date.now() - turned.at < TURNED_MS && to.p === turned.page && from.p !== turned.page) {
      this.ev.onEvent(`moved ${from.s}:${from.a}→${to.s}:${to.a} (he turned to page ${turned.page})`);
      return;
    }
    const left = this.deps.mushaf.quran.filter((x) => x.id > from.id && x.id < to.id);
    const leftWords = left.reduce((n, x) => n + normalizeTranscript(x.c || x.t).split(' ').filter(Boolean).length, 0);
    const { spare, need } = this.spareTime(leftWords);
    // The tracker takes one short ayah left out for a move (the transcription loses 2–4 words whole). His voice tells: if
    // none of it is unexplained, he did not say it (11-09 campaign: al-Kouchi skipping 18:3 «ماكثين فيه أبدا»).
    const lost = this.lostAt > 0 && Date.now() - this.lostAt < LOSS_DOUBT_MS;
    const short = moved && to.s === from.s && left.length === 1 && this.micFrames > 0 && spare < need && !lost;
    this.ev.onEvent(`${moved && !short ? 'moved' : 'skip'} ${from.s}:${from.a}→${to.s}:${to.a}${short ? ' (a short ayah, no voice for it)' : ''}`);
    if (moved && !short) return; // he went there on purpose: follow him
    const name = this.deps.mushaf.surahs.find((x) => x.no === to.s)?.name_ar ?? '';
    // Could he have read what was left out? Time his words do not explain, or heard words that matched nothing.
    // (heard words that matched nothing, in the last two stretches: counted since the model's last generation they went
    // back a minute when it stayed silent, and doubted a skip they had nothing to do with: the 11-10 replay of 23:16,
    // 26:66 left out, «5 heard words unmatched», no «أعد»)
    const c = this.cuts.at(-2) ?? this.cuts.at(-1);
    const unmatched = c && c.of === this.tracker.ayat ? Math.min(this.skipUnmatched, this.tracker.unfollowedSince(c.m)) : this.skipUnmatched;
    const timeEnough = leftWords > 0 && spare >= need;
    if (timeEnough || unmatched >= SKIP_UNMATCHED || lost) {
      this.ev.onEvent(`skip doubted: ${leftWords} words left out, ${spare.toFixed(1)}s unexplained (${need.toFixed(1)}s would hold them), ${unmatched} heard words unmatched${lost ? `, the connection lost ${Math.round((Date.now() - this.lostAt) / 1000)}s ago` : ''}`);
      this.send({
        realtimeInput: {
          text: `(ملاحظة آلية من التطبيق: وصل القارئ في سورة ${name} إلى نحو الآية ${to.a}، وما كُتب مما قبلها لا يطابق الآية ${from.a + 1}؛ لكنه قضى ${Math.max(1, Math.round(spare))} ثانية لم يُكتب فيها ما قال فلعله قرأها. لا تقل «أعِد» لهذا وحده: إن سمعتَ أنت أنه تركها فنبّهه، وإلا فاسكت واتبعه.)`,
        },
      });
      return;
    }
    const ask = this.praying
      ? 'قل له «أعِد» همساً الآن، ولا تقرأ له شيئاً.'
      : 'قل له «أعِد» الآن كما تنبّهه على أي خطأ (دون أن تقرأ له شيئاً)، إلا إذا كان قد أخبرك أنه يقصد الانتقال.';
    this.send({ realtimeInput: { text: `(ملاحظة آلية من التطبيق: يبدو أن القارئ انتقل في سورة ${name} من نحو الآية ${from.a} إلى نحو الآية ${to.a} وترك ما بينهما؛ تحقّق بالنص المرجعي. ${ask})` } });
  }

  /** His words ask to see an ayah (show_ayah). The call can come before his words, or before the end of them («من
   *  فضلك» written, «أرني الآية» 50 ms later): looked at again for a moment (1.2 s, as play_recitation waits) while
   *  his voice was heard since the last reply. A request shows one ayah: the words that let one through do not let a
   *  second through (the 12 s lastAsked window, W5/Codex 12-05); only what he says after them counts. */
  private async askedToSee(): Promise<boolean> {
    for (let i = 0; ; i++) {
      if (askedToSee(this.unspentSee())) {
        this.seeSpent = this.you.trim() ? { text: this.you, at: -1 } : { text: this.lastAsked, at: this.lastAskedAt };
        return true;
      }
      if (i >= 24 || this.voiceSinceGen === 0) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** His words ask to hear a recitation (play_recitation). As for show_ayah, the call may come before his words or
   *  before their end: looked at again for a moment (1.2 s) while his voice was heard since the last reply. A request
   *  typed or tapped, or the app's own note on a request left unanswered (unanswered()), is one. */
  private async askedToPlay(): Promise<boolean> {
    // (a request not answered yet, the teacher asking back first: «اقرأ لي» → «من أي سورة؟» → «الملك»)
    if (Date.now() - this.typedAt < ASKED_MS || Date.now() - this.nudgedAt < ASKED_MS || Date.now() - this.playAskAt < PLAY_ASK_MS) return true;
    for (let i = 0; ; i++) {
      const recent = Date.now() - this.lastAskedAt < ASKED_MS ? this.lastAsked : '';
      const said = [this.you, recent].filter((x) => askedToPlay(x));
      if (said.some((x) => !thinPlayRequest(x))) return true;
      if (said.length) return !(await this.playMidRecitation(said.includes(this.you) ? this.you : recent));
      if (i >= 24 || this.voiceSinceGen === 0) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** He was reciting when the stretch that asks to hear came, and it is only a request verb or two («اقرأ», «شغّل»,
   *  «زيد»: thinPlayRequest): his words followed in the mushaf less than RECITING_MS before, or he recited again after
   *  that stretch ended. A transcription makes such a word up from his recitation (e-kou-067-wrongw, W17's live run
   *  c.1 at 26 s: «طباقا» written «اقرأ», play_recitation(last_read), 42 s of the recorded mushaf over him). It plays
   *  only when his words are, or grow into while the second ear's reading is not in yet (up to 0.8 s), a fuller request
   *  («اقرأ لي», «اقرأ الآية», «شغّل سورة…»), or the second ear heard a request in its last stretch. After a pause (he stopped reciting > ~2 s before) it plays as
   *  before. Returns true when the call is not to be run. */
  private async playMidRecitation(said: string): Promise<boolean> {
    const after = said !== this.you && said === this.lastAsked && this.tracker.matched > this.youMatched; // recited since
    if (!after && !(this.lastRecitedAt && Date.now() - this.lastRecitedAt < RECITING_MS)) return false;
    for (let i = 0; i < 16; i++) {
      if (askedToPlay(this.you) && !thinPlayRequest(this.you)) return false;
      const ear = this.cuts.at(-1)?.ear?.heard;
      if (ear && askedToPlay(ear.text)) return false;
      if (ear !== undefined) break; // (the ear is in: refused at once, as madeUp does; a later wait cost a cut in mine-a3 naml)
      await new Promise((r) => setTimeout(r, 50));
    }
    const heard = this.cuts.at(-1)?.ear?.heard?.text ?? '';
    this.playThin = true;
    this.ev.onEvent(`play_recitation on «${said.trim().slice(-30)}» while he recites${heard ? ` (the second ear: «${heard.slice(-50)}»)` : ''}: not run`);
    return true;
  }

  /** His words a play_recitation would answer (for the log). */
  private playWords(): string {
    return `${Date.now() - this.lastAskedAt < ASKED_MS ? this.lastAsked : ''} ${this.you}`.trim();
  }

  /** His words a show_ayah may answer: the stretch still open, else the last one (12 s), less what already let one
   *  through. */
  private unspentSee(): string {
    const open = !!this.you.trim();
    const said = open ? this.you : Date.now() - this.lastAskedAt < ASKED_MS ? this.lastAsked : '';
    const spent = this.seeSpent.at === (open ? -1 : this.lastAskedAt) && said.startsWith(this.seeSpent.text);
    return spent ? said.slice(this.seeSpent.text.length) : said;
  }

  private async onTools(calls: { id: string; name: string; args?: any }[]) {
    const epoch = this.connEpoch;
    const responses = [];
    for (const c of calls) {
      const args = c.args ?? {};
      let response: Record<string, unknown> = { result: 'ok' };
      if (this.dataAsk?.tool === c.name) this.dataAsk.called = true;
      // the same call again with nothing said since (11-09 22:51: set_option twice, 14 s apart, on silence): not run again
      const key = c.name + JSON.stringify(args);
      const repeat = key === this.lastCall.key && Date.now() - this.lastCall.at < DUP_TOOL_MS && this.heardWords === 0 &&
        this.voiceSinceGen < UNHEARD_VOICE_MS && ['set_option', 'set_riwaya', 'open_mushaf', 'show_ayah', 'prayer_mode'].includes(c.name);
      this.lastCall = { key, at: Date.now() };
      if (repeat) {
        this.ev.onEvent(`tool ${c.name} repeated on nothing: not run`);
        this.dupToolAt = Date.now();
        responses.push({ id: c.id, name: c.name, response: { result: 'تمّ هذا قبل لحظات، ولم يقل القارئ شيئاً بعده: لا تُعِده، ولا تقل شيئاً.' } });
        continue;
      }
      try {
        const m = this.deps.mushaf;
        // the talk screen's set_riwaya is still declared on the page until the handover's new context (a resumed one
        // keeps it); the tafsir is the page's too (owner 2026-12-07)
        if (this.onPage && c.name === 'set_riwaya') {
          response = { error: 'وضع المصحف بورش وحدها؛ الروايات الأخرى في شاشة الكلام («ارجع إلى الكلام»)' };
        } else if ((c.name === 'play_reciter' || c.name === 'play_recitation') && this.fathClip) {
          // The fath plays (his «افتح»): the mic goes nowhere meanwhile, so this call answers nothing he said over it, and
          // playing would cut the clip (stopMushaf). 11-21 23:26, s716–717: the right fath clip «ذلك بأنهم اتبعوا…»,
          // then play_reciter on his complaint of the minute before: the clip cut after 1 s, 30 s of his own voice held.
          this.ev.onEvent(`tool ${c.name} while the fath plays: not run`);
          response = { result: 'لم يُنفَّذ: يُسمعه التطبيق الآن الفتح الذي طلبه بصوت القارئ المسجّل، ولا يُقطع. اسكت واسمعه يكمل، ولا تستدعِ هذا إلا إذا طلبه بعد ذلك.' };
        } else if (c.name === 'session_review') {
          this.ev.onEvent(`session review: ${this.runs.length} runs, ${this.redos.length} «أعد»`);
          response = { result: this.sessionReview() };
        } else if (c.name === 'play_reciter') {
          const sec = this.playMyVoice('طلب الشيخ');
          response = sec
            ? { result: `يُشغَّل الآن للقارئ تسجيل ما قرأه (${Math.round(sec)} ثوانٍ). اسكت حتى ينتهي، ولا تحكم على ما تسمعه الآن: هو التسجيل لا تلاوة جديدة.` }
            : { result: this.praying ? 'لا يُشغَّل في الصلاة.' : 'لا تسجيل بعد لمقطع حكمتَ عليه.' };
        } else if (c.name === 'open_mushaf') {
          let at = { s: Number(args.surah), a: Number(args.ayah) || 1 };
          if (args.numbering === 'hafs') at = (await this.deps.fromHafs(at.s, at.a)) ?? at;
          else if (!(args.announced === true || String(args.announced) === 'true')) at = await this.heardNear(at);
          const range = rangeFrom(m.quran, at.s, at.a);
          const anchor = this.anchor;
          const announced = args.announced === true || String(args.announced) === 'true';
          // (`announced` is the model's word for it: the slip guards below go by his own words: announceBacked)
          const backed = announced && (!range.length || this.announceBacked(range[0]));
          const cur = this.tracker.current();
          const redoWord = this.lastSaid.word;
          const sinceRedo = Date.now() - this.lastSaid.at;
          let twin = '', ask = '', mid = false;
          // «كم عدد آيات سورة الملك؟»: the teacher opens the surah to look (11-21 live, the page: open_mushaf 67:1 half a
          // second after the question, his place in al-Naml gone). A question is no move: the count is the answer.
          const counted = this.dataAsk?.tool === 'ayah_count' && !this.dataAsk.called && Date.now() - this.dataAsk.at < DATA_ASK_MS && range[0]?.s === this.dataAsk.s ? m.surahs.find((x) => x.no === range[0].s) : undefined;
          if (counted && this.dataAsk) {
            this.dataAsk.called = true; // (its answer is this tool's: no note after it)
            this.ev.onEvent(`open ${range[0].s}:${range[0].a} on a question about its ayah count: not opened, the count given`);
            response = { result: `لم يُفتح: سأل عن عدد آيات سورة ${counted.name_ar} ولم يطلب الانتقال إليها. هي ${counted.ayah_count} آية في مصحف ${riwayaOf(m.key).short} (${riwayaOf(m.key).count}). أجبه بهذا العدد في جملة قصيرة، لا بما تحفظه من عدّ آخر.` };
          } else if (range.length && (await this.otherTongue(range[0]))) {
            this.lastCall = { key: '', at: 0 }; // (not run: the same call after he asks again is no repeat «on nothing», his words in that language count as none)
            response = { result: 'لم يُفتح: ما سُمع قبل استدعائك كلامٌ بلغة أخرى لا يسمّي سورة ولا آية ولا صفحة، فالأرجح أنه حديثه مع مَن في المجلس لا طلبٌ منك. موضعه كما هو، ولا تقل شيئاً. وإن طلب موضعاً فعلاً فاستدعِ open_mushaf مرة أخرى.' };
          } else if (range.length && announced && !backed && cur && !this.praying && this.slipRefused && this.slipRefused.s === range[0].s && this.slipRefused.from === cur.s && cur.s !== range[0].s && Date.now() - this.slipRefused.at < SLIP_REFUSED_MS) {
            // The place just refused as his slip, asked for again (with announced=true, as the refusal itself offers) and
            // he has named no surah, no ayah, no page since: the slip still (11-26 23:30, 1118 s: Hud 11:86 opened so 25 s
            // after the «أعِد» on «بقية الله خير لكم», the place saved, the next session judged 29:36 against Hud 83).
            const name = m.surahs.find((x) => x.no === cur.s)?.name_ar ?? '';
            const other = m.surahs.find((x) => x.no === range[0].s)?.name_ar ?? '';
            this.slipRefused.at = Date.now();
            this.ev.onEvent(`slip ${range[0].s}:${range[0].a} again (announced, but he named no place): not opened`);
            response = { result: `لم يُفتح: لم يُسمع منه طلبٌ يسمّي سورة ${other} ولا آية ولا صفحة، وما قرأه منها زلة إلى المتشابه وهو في سورة ${name}، الآية ${cur.a}. موضعه كما هو: احكم بنص سورة ${name} الذي معك ولا تقل شيئاً. لا تستدعِ open_mushaf لسورة ${other} إلا إذا سمّاها هو بلفظه.` };
          } else if (range.length && !backed && cur && redoWord && sinceRedo < REDO_HOLD_MS && Math.abs(range[0].id - cur.id) > 3) {
            this.slipRefused = { s: range[0].s, from: cur.s, at: Date.now() };
            // He repeats after «أعد»: the place the model now hears is the slip itself (2026-11-02 19:52: six open_mushaf
            // to 16:79 after a right «أعد» at 24:40, then a fath from 16:79 and the next sessions resumed there).
            const name = m.surahs.find((x) => x.no === cur.s)?.name_ar ?? '';
            const other = m.surahs.find((x) => x.no === range[0].s)?.name_ar ?? '';
            this.ev.onEvent(`slip ${range[0].s}:${range[0].a} (${Math.round(sinceRedo / 1000)}s after «${WORDS[redoWord].text}» at ${cur.s}:${cur.a}): not opened`);
            response = {
              result: `لم يُفتح: قيل له «${WORDS[redoWord].text}» قبل ${Math.round(sinceRedo / 1000)} ثوانٍ وهو يعيد من موضعه في سورة ${name}، الآية ${cur.a}؛ وما سمعتَه يشبه سورة ${other}، الآية ${range[0].a} (متشابه) فهو الزلة نفسها. احكم بنص سورة ${name} الذي معك ولا تقل شيئاً. وإن قال صراحة إنه يريد سورة ${other} فاستدعِ open_mushaf مرة أخرى مع announced=true.`,
            };
          } else if (range.length && anchor && this.slipFromAnchor(range[0], backed)) {
            if (cur) this.slipRefused = { s: range[0].s, from: cur.s, at: Date.now() };
            const name = m.surahs.find((x) => x.no === anchor.s)?.name_ar ?? '';
            const other = m.surahs.find((x) => x.no === range[0].s)?.name_ar ?? '';
            this.ev.onEvent(`slip ${range[0].s}:${range[0].a} (stopped in ${anchor.s}:${anchor.a}): not opened`);
            response = {
              result: `لم يُفتح. أنهى الجلسة السابقة قبل قليل في سورة ${name}، الآية ${anchor.a}، وما قرأه الآن يشبه سورة ${other}، الآية ${range[0].a} (متشابه): فهي زلة. قل «أعِد» فقط، واحكم بنص سورة ${name} الذي معك. وإن قال صراحة إنه يريد سورة ${other} فاستدعِ open_mushaf مرة أخرى مع announced=true.`,
            };
          } else if (range.length && !backed && cur && !this.praying && (twin = this.twinOf(range[0], true)) && !(await this.askedInTalk())) {
            this.slipRefused = { s: range[0].s, from: cur.s, at: Date.now() };
            // He is followed at his place and what the model now hears stands, in a passage that reads like it, where
            // memory slides to (2026-11-10 12:41: «إذ جاء ربه بقلب سليم» after 26:69): the slip itself, not a move.
            // (Not when he asked for the place in words: the model often leaves `announced` out.)
            const name = m.surahs.find((x) => x.no === cur.s)?.name_ar ?? '';
            const other = m.surahs.find((x) => x.no === range[0].s)?.name_ar ?? '';
            this.ev.onEvent(`slip ${range[0].s}:${range[0].a} (${twin}): not opened`);
            response = {
              result: `لم يُفتح. هو يقرأ في سورة ${name}، الآية ${cur.a}، وما قرأه الآن من سورة ${other}، نحو الآية ${range[0].a}، وهو موضع يشبه موضعه (متشابه): فهي زلة إلى المتشابه لا انتقال. قل «أعِد» فقط، واحكم بنص سورة ${name} الذي معك. وإن قال صراحة إنه يريد سورة ${other} فاستدعِ open_mushaf مرة أخرى مع announced=true.`,
            };
          } else if (range.length && announced && (ask = await this.askBeforeOpening(range[0]))) {
            this.lastCall = { key: '', at: 0 }; // (not run: the same call after his «yes» or «oui», which count as no word heard, is no repeat «on nothing»)
            response = { result: ask };
          } else if (range.length && !announced && cur && this.tracker.ayat.includes(cur) && ((cur.id === range[0].id && (this.tracker.position()?.word ?? 0) > 0) || this.justRead(range[0]) || (mid = await this.midBefore(cur, range[0])))) {
            // The ayah he is being followed in, opened again by the teacher with nothing announced: his place stays.
            // Opened anew, its words already read were forgotten: the 11-21 live run of his 11-19 21:08 audio, «طس» read
            // (27:1, one word followed), open_mushaf 27:1, then «تلك آيات القرآن وكتاب مبين» read right, and the «أعد» on
            // it was played, «طس» «not read».
            // ...or the ayah he has just read to its end, the app having placed him in it before the teacher's call came
            // (readsAtOne: opened anew, the range forgot the whole ayah and his line went back to «in doubt»)
            // ...or the ayah after the one he is in the middle of (midBefore): the number is Hafs's for his own ayah, or the
            // teacher is a step ahead; his place stays and the text sent begins at his ayah
            const before = mid;
            this.ev.onEvent(cur.id === range[0].id ? `open ${cur.s}:${cur.a}: he is in it (word ${this.tracker.position()?.word}), his place kept`
              : before ? `open ${range[0].s}:${range[0].a}: he is in the middle of ${cur.s}:${cur.a}, the ayah before it (word ${this.tracker.position()?.word}): his place kept, the text from his ayah`
              : `open ${range[0].s}:${range[0].a}: he has just read it (now at ${cur.s}:${cur.a}), his place kept`);
            this.reciting = true;
            response = { result: formatReference(before ? rangeFrom(m.quran, cur.s, cur.a) : range, m.surahs, m.diffs, riwayaOf(m.key).short) };
          } else if (range.length) {
            if (announced) this.endLesson('he recites');
            // He leaves an ayah unfinished for another surah's ayah, recited, and the teacher opens it (12-07 01:08:45:
            // «…وهديناه | قل أعوذ برب الفلق», 113:1 opened announced on his words; in a 12-17 live run of that audio the
            // call came with no `announced`, his words before it read there): where he left is kept, so that a
            // return past its rest is caught as the skip it is (backPastLeft). Not in salat, nor in an exam, nor on his
            // words asking for it. (`recited`: its head is in his words already; the call often comes on his voice before
            // Google writes them, 12-17 live runs: then words of it followed at the place opened tell it, backPastLeft.)
            const pos = this.tracker.position();
            const leaving = !this.praying && !this.exam && cur && pos?.ayah === cur && pos.word > 0 && this.tracker.ayahAt(this.tracker.at())?.id === cur.id && range[0].s !== cur.s && !isTalk(plain(`${this.you} ${this.heardText}`)) ? { ayah: cur, word: pos.word, recited: this.saidHeadOf(range[0]) } : null;
            this.anchor = null;
            this.twin = null;
            // (his words before it are a slip to name only at his first place, never in an exam: X28, Codex #2)
            const noSlip = !!this.exam || !!this.tracker.matched;
            this.exam = null;
            // the ayat just behind the place are in the range too, as after a resume: he often takes the passage up an
            // ayah or two before it (12:41: 26:70 opened again, he went back to 26:69, outside the range: not followed,
            // and the «أعِد» and the fath after it came from 26:72)
            const back = this.behind(range[0]);
            const i = m.quran.indexOf(range[0]);
            this.tracker.setRange(back ? [...m.quran.slice(i - back, i), ...range] : range, false, m.diffs);
            this.leftFor = leaving ? { ...leaving, at: Date.now(), opened: range[0], of: this.tracker.ayat, heard: [] } : null;
            this.readSinceOpen = false; // (nothing read at the new place yet: stopPlace)
            if (back) this.tracker.startAt(range[0], 0);
            this.guess = null;
            const opened = { m: this.tracker.mark(), hits: this.tracker.hits.length };
            this.openSlip = null;
            if (!announced) this.heardBeforeOpen(range[0], noSlip);
            if (this.tracker.hits.length > opened.hits) this.firstWordsRead(opened.m, opened.hits); // (the screen and the guards know it)
            this.expectedDone();
            this.refUntil = back + range.length - 1;
            this.reciting = true;
            this.deps.ear?.warm?.();
            this.current = { s: range[0].s, a: range[0].a };
            const name = m.surahs.find((x) => x.no === range[0].s)?.name_ar ?? '';
            this.ev.onPosition(`سورة ${name} · من الآية ${range[0].a}`);
            this.lineS = range[0].s;
            this.ev.onReciting(this.current);
            // on the page, a place he asked for is shown at once (2026-11-19 21:07–21:09: «خذني إلى سورة الشعراء عند قصة
            // نوح» three times, «تفضّل، أنا معك» and the page where it was; it only ever followed words recited there)
            if (this.onPage && announced && !this.mushafAudio) this.ev.onPlace?.({ id: range[0].id, k: 0 });
            this.prefetchFath();
            setTimeout(() => warmTwins(m.quran), 300); // (the similar-passage check's word counts: not at his first slip)
            response = { result: formatReference(range, m.surahs, m.diffs, riwayaOf(m.key).short) + (this.openSlip ? `\n(ملاحظة آلية من التطبيق: ${slipNote(this.openSlip)})` : '') };
            this.openSlip = null;
          } else response = { error: `لا توجد هذه الآية في مصحف ${riwayaOf(m.key).short}` };
        } else if (c.name === 'show_ayah' && !(await this.askedToSee())) {
          this.ev.onEvent('show_ayah not asked for: not run');
          this.lastCall = { key: '', at: 0 }; // (not run: the same call when he then asks is no repeat «on nothing»)
          response = { result: 'لم يطلب القارئ رؤية الآية، بل هو يتلو: لم يُعرض شيء. لا تستدعها إلا إذا طلبها، ولا تقل شيئاً.' };
        } else if (c.name === 'show_ayah') {
          const s = Number(args.surah) || this.current?.s;
          const a = Number(args.ayah) || this.current?.a;
          const ayah = m.quran.find((x) => x.s === s && x.a === a);
          if (ayah && this.ev.onShow && this.onPage) {
            this.ev.onShow(ayah.id, false);
            response = { result: 'فُتحت صفحتها وظهرت الكتابة على الشاشة.' };
          } else if (ayah) {
            const name = m.surahs.find((x) => x.no === ayah.s)?.name_ar ?? '';
            this.ev.onCard({ title: `سورة ${name} · الآية ${ayah.a}`, text: ayah.t, id: ayah.id });
          }
        } else if (c.name === 'exam_question') {
          const q = await this.deps.nextExamQuestion({ surah: args.surah, juz: args.juz });
          this.ev.onCard({ title: `السؤال ${q.n} · ${q.title}`, text: q.cue });
          this.ev.onPosition(`الاختبار · السؤال ${q.n}`); // not the place recited before the exam
          this.lineS = 0;
          this.openExam(q.ayat);
          if (this.exam) this.exam.asked = `السؤال ${q.n}: ${q.question} (على الشاشة: «${q.cue}»)، والجواب المتوقَّع (EXPECTED، لا تكشفه): «${q.expected}»`;
          response = { number: q.n, say_exactly: q.question, cue_shown_on_screen: q.cue, EXPECTED: q.expected };
        } else if (c.name === 'tafsir') {
          const key = `${Number(args.surah) || this.current?.s || 1}:${Number(args.ayah) || this.current?.a || 1}`;
          const hafsId = m.toHafs[key];
          response = hafsId ? await this.deps.tafsir(hafsId, args.book) : { error: 'لا توجد هذه الآية' };
        } else if (c.name === 'library_search') {
          response = await this.deps.library(String(args.book), String(args.query ?? ''));
          const pages = ((response.results ?? []) as { page?: number }[]).map((r) => r.page).join(',');
          if (pages) response = { ...response, ...libraryNote(String(args.book)) };
          this.ev.onEvent(`library ${args.book} «${args.query}» → ${pages || 'none'}`);
        } else if (c.name === 'set_riwaya' && riwayaOf(args.riwaya).key === m.key) {
          response = { result: `رواية ${riwayaOf(m.key).short} هي المختارة الآن.` };
        } else if (c.name === 'set_riwaya') {
          // no confirmation asked (user 2026-11-04): a misheard name is undone with the badge
          const next = await this.applyRiwaya(args.riwaya);
          response = { result: `صارت الرواية المختارة: ${riwayaOf(next.key).name}. احكم بها من الآن، واستدعِ open_mushaf للموضع.\n${riwayaBrief(riwayaOf(next.key))}` };
        } else if (c.name === 'prayer_mode' && (args.on === true || String(args.on) === 'true') && !this.praying && !PRAYER_SAID.test(plain(`${this.you} ${Date.now() - this.lastAskedAt < ASKED_MS ? this.lastAsked : ''}`))) {
          // On by the model alone, from a word of the prayer in his talk or in an ayah («صلاة الفجر», «أقم الصلاة»: on twice
          // on 11-27, owner: «I didn't ask for it»). The takbir puts it on by itself (TAKBIR); his saying he will pray does here.
          this.ev.onEvent('tool prayer_mode on: not asked, not run');
          response = { result: 'لم يُنفَّذ: لم يكبّر ولم يقل إنه سيصلّي. لا تقل شيئاً وتابع الاستماع.' };
        } else if (c.name === 'prayer_mode') {
          this.setPraying(Boolean(args.on));
        } else if (c.name === 'play_recitation' && this.continuing && (await this.continueChecked()) && this.mushafAudio) {
          // his «أكمل» after a recording: the app went on with it (continueIfAsked); the model's own pick is not played
          this.ev.onEvent('tool play_recitation on «أكمل»: the app went on with the recording, not run');
          response = { result: 'لم يُنفَّذ: طلب القارئ أن يكمل التسجيل، فأكمله التطبيق من حيث وقف. اسكت حتى ينتهي.' };
        } else if (c.name === 'play_recitation' && this.mushafAudio) {
          // A recording is playing: nothing he says reaches the teacher meanwhile (the mic goes to the stop word alone,
          // a typed request stops the recording first), so this call answers no request of his. The model chaining by
          // itself: the 11-21 live run (a2) of his 11-08 23:04 audio, one «اقرأ», then 19 calls in 8 s, an ayah each,
          // every one cutting the recording before it.
          this.ev.onEvent('tool play_recitation while a recording plays: not run');
          response = { result: 'لم يُنفَّذ: التلاوة ما زالت تُتلى، ولا يصلك من القارئ شيء حتى تنتهي. اسكت، ولا تستدعِ play_recitation مرة أخرى حتى يطلب بعد انتهائها.' };
        } else if (c.name === 'play_recitation' && this.myVoice) {
          // his own recording plays («شغّل ما قلت», PLAY_ME): the same words read as a request for the recorded reciter
          // («شغّل ما قرأت») must not cut it (stopMushaf stops his voice too)
          this.ev.onEvent('tool play_recitation while his own recording plays: not run');
          response = { result: 'لم يُنفَّذ: طلب القارئ سماع صوته هو، والتطبيق يُسمعه الآن تسجيل ما قرأ. اسكت، ولا تستدعِ play_recitation إلا إذا طلب القارئ المسجّل بعد ذلك.' };
        } else if (c.name === 'play_recitation' && !(this.playThin = false) && !(await this.askedToPlay())) {
          if (!this.playThin) this.ev.onEvent(`play_recitation not asked for: not run («${this.playWords().slice(-60)}»)`);
          this.lastCall = { key: '', at: 0 }; // (not run: the same call when he then asks is no repeat «on nothing»)
          response = this.playThin ? { result: MADE_UP_ANSWER } : { result: 'لم يُنفَّذ: لم يطلب القارئ سماع شيء، بل هو يتلو أو يتكلّم. لا تشغّل التلاوة إلا إذا طلبها بكلامه («اقرأ»، «شغّل»، «أسمعني»، «حفّظني»...)، ولا تقل شيئاً وتابع الاستماع.' };
        } else if ((c.name === 'play_recitation' || (c.name === 'set_option' && String(args.name) === 'screen')) && (await this.madeUp(c.name))) {
          response = { result: MADE_UP_ANSWER };
        } else if (c.name === 'play_recitation') {
          const run = args.last_read === true || String(args.last_read) === 'true' ? this.lastRead : null;
          // the call can come before the words of his request (requests test 11-09: «اقرأ لي من أول الصفحة» played one
          // ayah): his voice went out and no word came back yet → wait a moment for them
          for (let i = 0; i < 24 && !this.you.trim() && this.voiceSinceGen > 0 && this.heardWords === 0; i++) await new Promise((r) => setTimeout(r, 50));
          // the count and the range he said, not the model's: «ثلاث آيات», «التالية», «خمس مرات» (requests.ts)
          const said = this.you || (Date.now() - this.lastAskedAt < ASKED_MS ? this.lastAsked : '');
          const want = asked(said);
          // «الآية التي تشبهها في سورة طه»: the counterpart of the ayah he is at, from the mushaf's words (similar.ts),
          // whatever ayah the model named (11-09 23:09: Taha 72, 73, 71 in Hafs's count, three sessions in a row)
          let twin = !run && (want.similar || args.similar === true || String(args.similar) === 'true') ? this.counterpart(args) : null;
          // «الآية في سورة طه التي فيها قالوا لا ضير»: words of another surah quoted for the surah he names (they are not
          // in it): its counterpart there too (23:10: the app played 26:50 itself, «ليست حيث قيل»)
          if (!twin && !run && this.quotedFromElsewhere(args)) {
            const c = this.counterpart(args);
            if (c.at) twin = c;
          }
          if (twin?.at) {
            for (const k of ['to_ayah', 'from_words', 'to_words', 'from_word', 'start_at']) delete args[k];
            args.surah = twin.at.s;
            args.from_ayah = twin.at.a;
          }
          // «من أول الصفحة»: the page he has open, else the page he is on; from its first ayah to its last (one surah)
          const page = want.page && !run && !String(args.from_words ?? '').trim() ? this.shownPage || this.tracker.current()?.p || 0 : 0;
          const onPage = page ? m.quran.filter((x) => x.p === page) : [];
          if (onPage.length) {
            const same = onPage.filter((x) => x.s === onPage[0].s);
            this.ev.onEvent(`asked the page ${page}: ${same[0].s}:${same[0].a}–${same[same.length - 1].a}`);
            args.surah = same[0].s;
            args.from_ayah = same[0].a;
            args.to_ayah = same[same.length - 1].a;
          }
          // «شغّل الآية التي فيها «إنما يخشى»», «… من بدايتها»: that ayah wherever it is, from its head (12-08 12:15; V1 #13).
          // The words he said are looked for when the model passed none (it named 39:28, the ayah number in the surah
          // open: the words are 35:28's); a surah or ayah it guessed is only where they are looked for first.
          const within = !run && !twin?.at && !onPage.length ? ayahWith(said) : null;
          if (within?.phrase && !String(args.from_words ?? '').trim()) {
            this.ev.onEvent(`asked the ayah with «${within.phrase.slice(0, 40)}»: looked for in the mushaf (the model passed ${JSON.stringify({ surah: args.surah, from_ayah: args.from_ayah })})`);
            args.from_words = within.phrase;
            if (!/(^| )(ال)?سوره( |$)/.test(plain(said))) args.anywhere = true;
          }
          if (within && String(args.from_words ?? '').trim()) {
            args.whole_ayah = true;
            delete args.start_at;
          }
          const ayahCount = (s: number) => m.surahs.find((x) => x.no === s)?.ayah_count ?? 0;
          // «حفظني ربع الحزب», «اقرأ الحزب 5», «الثمن التالي»: the mushaf's own division (user 2026-11-09), from his place
          const part = !run && !onPage.length && want.part && !String(args.from_words ?? '').trim() ? this.partAsked(want, args, ayahCount) : null;
          const partNote = part ? this.partNote(part, want) : '';
          // the ayah after his place: the one he is in the middle of goes on to the next, at an ayah's head it is that one
          // (the tracker); with no place followed, the one after the last he read in
          const cur = this.tracker.current();
          const here = cur ? { s: cur.s, a: cur.a + (this.tracker.midAyah() ? 1 : 0) } : this.lastRead ? { s: this.lastRead.s, a: this.lastRead.to + 1 } : undefined;
          const fit = askedRange(args, part ? { times: want.times } : want, this.lastPlayed, ayahCount, this.current?.s, here);
          if (fit.fixed.length) this.ev.onEvent(`asked «${said.trim().slice(0, 50)}»: ${fit.fixed.join(', ')}`);
          // an ayah number past the surah's end in this riwaya's count is Hafs's (Kufi) count, the model's memory: 12-14
          // 23:21 at 414 s and 484 s, Luqman 34 (Warsh has 33) refused three times as «missing from the recording» (S3 7a).
          // It is mapped to this riwaya's ayah; a number within the count stays as it is (it may be this riwaya's own).
          let countNote = '';
          const sNow = Number(fit.args.surah) || this.current?.s || 0;
          const cnt = !run && !part && m.key !== 'hafs' ? ayahCount(sNow) : 0;
          for (const k of ['from_ayah', 'to_ayah'] as const) {
            const v = Number(fit.args[k]) || 0;
            if (!cnt || v <= cnt) continue;
            const at = await this.deps.fromHafs(sNow, v).catch(() => null);
            const a = at && at.s === sNow ? at.a : cnt;
            this.ev.onEvent(`play_recitation ${k} ${v} past ${sNow}'s ${cnt} ayat in ${m.key}: Hafs's count → ${a}`);
            fit.args[k] = a;
            const name = m.surahs.find((x) => x.no === sNow)?.name_ar ?? '';
            countNote = `عدد آيات سورة ${name} برواية ${riwayaOf(m.key).short} ${cnt}؛ فالرقم ${v} من عدّ حفص، وهو هنا الآية ${a}. `;
          }
          if (Number(fit.args.to_ayah) && Number(fit.args.from_ayah) > Number(fit.args.to_ayah)) fit.args.to_ayah = fit.args.from_ayah;
          const counted = !!part || fit.fixed.some((f) => f.startsWith('ayat'));
          const talqin = !run && (!!want.talqin || args.talqin === true || String(args.talqin) === 'true');
          // from_words: found by the client (audio.ts)
          // «what he just read», and he has read nothing yet: nothing to play. Without this the call fell through to the
          // surah on the screen from its first ayah (2026-11-19 21:07: «شغّل» at 2 s on page 440 played Fatir 1)
          let nothingRead = !run && (args.last_read === true || String(args.last_read) === 'true') && !args.surah && !args.from_ayah && !String(args.from_words ?? '').trim() && !onPage.length && !part;
          // …unless he asks to go on after what played in this session, or a place was saved by a session before (and
          // none opened in this one): 12-10 01:56 «اقرأ الآية التالية», 12-14 23:21 «أكمل أكمل أكمل التلاوة» (R7)
          const saved = this.deps.saved?.riwaya === m.key && !this.current ? this.deps.saved : null;
          const instead = nothingRead ? unreadPlay(said, this.lastPlayed, saved, ayahCount) : null;
          let insteadNote = '';
          if (instead) {
            nothingRead = false;
            this.ev.onEvent(`play_recitation last_read: nothing read yet, ${instead.why === 'played' ? 'after the last played' : `the saved place (${saved!.ago} min ago)`}: ${instead.s}:${instead.from}–${instead.to}`);
            insteadNote = instead.why === 'played'
              ? 'لم يقرأ شيئاً بعدُ في هذه الجلسة، فهذا ما بعد آخر ما شُغّل له. '
              : `لم يقرأ شيئاً بعدُ في هذه الجلسة، فهذا من آخر موضع وقف عنده في جلسة سابقة (قبل ${minutesAr(saved!.ago * 60000)}). `;
          }
          if (nothingRead) this.ev.onEvent('play_recitation last_read: nothing read yet, not played');
          const r = instead
            ? await recitationSpan(m, { reciter: args.reciter || this.prefReciter || undefined, surah: instead.s, from_ayah: instead.from, to_ayah: instead.to }, instead.s)
            : nothingRead
            ? { error: 'لم يقرأ القارئ شيئاً بعد في هذه الجلسة، فلا شيء يُعاد سماعه. قل له ذلك في جملة قصيرة، وإن أراد سماع موضع فليسمّه.' }
            : twin?.error
            ? { error: twin.error }
            : run
            ? await recitationSpan(m, { reciter: args.reciter || this.prefReciter || undefined, surah: run.s, from_ayah: run.from, to_ayah: run.to }, run.s)
            : await recitationSpan(m, { ...fit.args, reciter: args.reciter || this.prefReciter || undefined }, this.current?.s, counted ? undefined : `${this.standing} ${said}`);
          if ('error' in r) response = { error: r.error };
          else {
            const played = r.ayat.length ? { s: r.ayat[0].s, from: r.ayat[0].a, to: r.ayat[r.ayat.length - 1].a } : null;
            if (played) [this.lastPlayed, this.heardLast] = [played, { kind: 'ayat', ...played, at: Date.now() }];
            const step = this.lessonFor(played, talqin, want.chunk, fit.times, args.reciter, part?.to_ayah);
            this.playMushaf(r.span.url, r.span.start, r.span.end, r.label, !holdsStopWord(r.heard ?? r.ayat), r.ayat, r.span.reciter, fit.times);
            this.playAskAt = 0; // (his request is answered, not on an error: a play the teacher chains by itself later is no request)
            const missing = r.span.missing ? `ليس في التطبيق تسجيل لـ«${args.reciter}» برواية ${riwayaOf(m.key).short}، فأخبره بذلك. ` : '';
            const what = played ? `الآيات ${played.from}${played.to > played.from ? '–' + played.to : ''} ` : '';
            const times = fit.times > 1 ? ` ${fit.times} مرات متتالية في هذا الاستدعاء الواحد (لا تستدعِه مرة أخرى للتكرار)` : '';
            response = { result: `${insteadNote}${twin?.note ?? ''}${missing}${partNote}${countNote}${r.note}يُتلى الآن ${what}بصوت ${r.span.reciter} برواية ${riwayaOf(m.key).short}${times}. اسكت حتى ينتهي.${step}` };
          }
        } else if (c.name === 'play_translation') {
          response = await playTranslationTool({ mushaf: m, praying: this.praying, current: this.current, reciter: this.prefReciter || undefined, said: this.you || (Date.now() - this.lastAskedAt < ASKED_MS ? this.lastAsked : ''), play: (clips) => this.playClips(clips), onEvent: (e) => this.ev.onEvent(e) }, args);
        } else if (c.name === 'set_option' && (PAGE_OPTIONS as string[]).includes(String(args.name)) && !(await this.optionAsked(String(args.name) as PageOption))) {
          this.ev.onEvent(`set_option ${args.name} not asked for: not run («${this.playWords().slice(-60)}»)`);
          response = { result: 'لم يُنفَّذ: لم يطلب القارئ هذا الإعداد بكلامه، بل هو يتلو أو يتكلّم في غيره. لا تغيّر إعداداً إلا إذا سمّاه بكلامه، ولا تقل شيئاً وتابع الاستماع.' };
        } else if (c.name === 'set_option') {
          response = await this.setOption(String(args.name), String(args.value ?? ''), args.save === true || String(args.save) === 'true');
        } else if (c.name === 'translation') {
          response = await translationTool(args, { riwaya: m.key, toHafs: m.toHafs, diffs: m.diffs, surahs: m.surahs, current: this.current, praying: this.praying, said: this.you || (Date.now() - this.lastAskedAt < ASKED_MS ? this.lastAsked : '') });
        } else if (c.name === 'past_sessions') {
          response = { result: this.deps.pastSessions() || 'لا توجد جلسات سابقة على هذا الجهاز.' };
        }
      } catch (err) {
        response = { error: String(err) };
      }
      // refused: nothing changed, and the model is told so in words it cannot read as done
      if (response.error) {
        this.toolFailed = { name: c.name, error: String(response.error), at: Date.now() };
        this.ev.onEvent(`tool ${c.name} refused: ${String(response.error).slice(0, 80)}`);
        response = { ...response, result: `لم يتمّ شيء ولم يتغيّر شيء: ${String(response.error)}. لا تقل إنه تمّ.` };
      }
      responses.push({ id: c.id, name: c.name, response });
    }
    if (epoch !== this.connEpoch) {
      // Asked on a connection that dropped meanwhile: the new one never made this call (its ids mean nothing there)
      // and its turn is not waiting for it. The result goes over as a note.
      const names = calls.map((c) => c.name).join('، ');
      this.ev.onEvent('tool answered after the drop: ' + names);
      const note = `(ملاحظة آلية من التطبيق: انقطع الاتصال قبل أن تصلك نتيجة ${names}، وهذه هي: ${JSON.stringify(responses.map((r) => r.response))})`;
      if (this.ready) this.send({ realtimeInput: { text: note } });
      else this.afterDrop.push(note);
      return;
    }
    this.send({ toolResponse: { functionResponses: responses } });
    this.toolAt = Date.now();
    this.toolPending = false;
    if (this.praying) {
      // in salat the teacher does not answer a lookup: give the turn back now, or the recitation is held
      this.afterTool = false;
      this.reopen();
      return;
    }
    // now wait for the spoken answer (generation with audio), or give the turn back after 8 s
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.afterTool = false;
      this.reopen();
    }, this.toolWaitMs);
  }

  /** The words passed are not in the surah named with them, and are in another. */
  private quotedFromElsewhere(args: any): boolean {
    const m = this.deps.mushaf;
    const phrase = String(args.from_words ?? '').trim();
    const target = Number(args.surah) || 0;
    if (!phrase || !target || Number(args.from_ayah)) return false;
    return !findPhrase(m.quran, m.diffs, phrase, { surah: target }).length && bestHits(findPhrase(m.quran, m.diffs, phrase)).some((h) => h.ayah.s !== target);
  }

  /** «الآية التي تشبهها في سورة طه»: the ayah of the surah he named (args.surah; none, or his own: anywhere else) that
   *  answers the ayah he is at: the one he is inside, or has just finished, or after a «أعد» the one he has to go back
   *  to; or the ayah of the words he quoted, when they are from elsewhere («التي فيها قالوا لا ضير» is not in Taha). */
  private counterpart(args: any): { at?: Ayah; note?: string; error?: string } {
    const m = this.deps.mushaf;
    const name = (s: number) => m.surahs.find((x) => x.no === s)?.name_ar ?? String(s);
    const target = Number(args.surah) || 0;
    let src: Ayah | undefined;
    const phrase = String(args.from_words ?? '').trim();
    if (phrase) src = bestHits(findPhrase(m.quran, m.diffs, phrase)).find((h) => h.ayah.s !== target)?.ayah;
    const p = src || this.exam ? undefined : this.tracker.resumeAt();
    if (p) {
      const before = m.quran[m.quran.indexOf(p.ayah) - 1];
      src = p.word > 0 || before?.s !== p.ayah.s ? p.ayah : before;
    }
    if (!src) return { error: 'لا يُعرف بعدُ أي آية يقصد: اسأله عنها، ثم مرّر كلمات من أولها في from_words.' };
    const hit = similarAyah(m.quran, src, target && target !== src.s ? target : undefined);
    const where = target && target !== src.s ? `سورة ${name(target)}` : 'موضع آخر من المصحف';
    this.ev.onEvent(`similar ${src.s}:${src.a} → ${hit ? `${hit.ayah.s}:${hit.ayah.a} (by ${hit.by})` : `none in ${target || 'the mushaf'}`}`);
    if (!hit) return { error: `لم يجد التطبيق في ${where} آية تشبه الآية ${src.a} من سورة ${name(src.s)}. قل له ذلك، واسأله عن كلمات من الآية التي يريدها ثم مرّرها في from_words؛ لا تختر رقم آية من حفظك.` };
    const head = hit.ayah.t.split(/\s+/).slice(0, 4).join(' ');
    return {
      at: hit.ayah,
      note: `نظيرة الآية ${src.a} من سورة ${name(src.s)} في سورة ${name(hit.ayah.s)} هي الآية ${hit.ayah.a} بعدّ ${riwayaOf(m.key).short}، وجدها التطبيق من نص المصحف («${head}…»). `,
    };
  }

  // ── settings (set_option) ──────────────────────────────────────────────
  /** A setting changed by voice: applied here, and handed to the app (the screen, and storage when saved). */
  private async setOption(name: string, value: string, save: boolean): Promise<Record<string, unknown>> {
    const m = this.deps.mushaf;
    const names: OptionName[] = ['reciter', 'text', 'voice', 'ayat_per_play', 'screen', ...PAGE_OPTIONS];
    if (!names.includes(name as OptionName)) return { error: `لم يتغيّر شيء: لا إعداد بهذا الاسم. الإعدادات: ${names.join('، ')}` };
    const n = name as OptionName;
    let set = value.trim();
    let switched: MushafData | null = null; // the page is Warsh only: another riwaya is switched first
    let note = ''; // the screen changed: what holds from now on
    if (n === 'reciter') {
      const r = reciterOf(m.key, set);
      if (!r) return { error: `لا تسجيل لهذا الاسم برواية ${riwayaOf(m.key).short}. المصاحف المسجّلة: ${recitersText(m.key)}` };
      set = r.name;
    } else if (n === 'text') {
      set = /hid|اخف|إخف|خف/.test(set) ? 'hidden' : /show|اظه|إظه|ظه/.test(set) ? 'shown' : '';
      if (!set) return { error: 'القيمة: hidden أو shown' };
      save = false; // this session only (user 2026-11-06)
    } else if (n === 'voice') {
      set = /low|منخفض|خافت|اخفض/.test(set) ? 'low' : /loud|high|مرتفع|عال|ارفع/.test(set) ? 'loud' : /normal|عادي|وسط/.test(set) ? 'normal' : '';
      if (!set) return { error: 'القيمة: low أو normal أو loud' };
    } else if (n === 'screen') {
      // «انتقل إلى الوضع العادي» (11-09 22:51, from the page: asked twice, «لم يتم شيء»): the conversation is the ordinary screen
      set = /mushaf|مصحف|صفح|page/.test(set) ? 'mushaf' : /talk|كلام|حوار|محادث|conversation|chat|normal|default|regular|عادي|الرئيسي|مسمع|تسميع/.test(set) ? 'talk' : '';
      if (!set) return { error: 'لم تتغيّر الشاشة. القيمة: mushaf أو talk (talk: شاشة الكلام، «الوضع العادي»)' };
      save = false; // this session: the address the app was opened or installed from decides the next time
      if (set === 'mushaf' && m.key !== 'warsh') switched = await this.applyRiwaya('warsh');
      note = this.setMode(set === 'mushaf' ? 'mushaf' : undefined, 'voice');
    } else if (n === 'tone') {
      const v = plain(set.toLowerCase());
      set = /night|ليل|داكن|مظلم/.test(v) ? 'night' : /paper|ورق|ابيض|فاتح|نهار|light/.test(v) ? 'paper' : /black|اسود|سوداء/.test(v) ? 'black' : '';
      if (!set) return { error: 'القيمة: night (ليلي) أو paper (ورقي) أو black (أسود)' };
      save = true; // kept on this phone, as the settings sheet keeps it
    } else if (n === 'zoom' || n === 'ear') {
      const v = plain(set.toLowerCase());
      // (the off words first: «ألغِ التكبير», «أطفئ السمع الثاني»)
      set = /off|false|الغ|الغي|اوقف|اطفئ|اطف|اغلق|عطل|بدون|بلا|ازل|صغر|اصغر|تصغير|عادي|العادي|لا /.test(` ${v} `) ? 'off' : /on|true|كبر|اكبر|تكبير|شغل|فعل|افتح|نعم|اعد|ارجع/.test(v) ? 'on' : '';
      if (!set) return { error: 'القيمة: on أو off' };
      save = true;
    } else if (n === 'repeat') {
      const k = Number(set.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))) || ({ مره: 1, واحده: 1, مرتين: 2, اثنتين: 2, ثلاث: 3, خمس: 5, عشر: 10 } as Record<string, number>)[plain(set).replace(/^(ال)/, '')] || 0;
      if (![1, 2, 3, 5, 10].includes(k)) return { error: 'لم يتغيّر شيء: مرات «استمع» واحدة من 1 أو 2 أو 3 أو 5 أو 10' };
      set = String(k);
      save = true;
    } else {
      const k = Number(set.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))));
      if (!(k >= 1 && k <= 10)) return { error: 'عدد من 1 إلى 10' };
      set = String(k);
    }
    this.applyOption(n, set);
    try {
      this.deps.setOption?.(n, set, save);
    } catch (e) {
      return { error: String(e) };
    }
    this.ev.onEvent(`option ${n}=${set}${save ? ' (saved)' : ''}`);
    const page = this.onPage ? '' : ' (على صفحة المصحف)';
    const pageSaid: Record<PageOption, string> = {
      tone: `لون الصفحة الآن: ${set === 'paper' ? 'ورقي' : set === 'black' ? 'أسود' : 'ليلي'}${page}`,
      zoom: `${set === 'on' ? 'كُبّرت الصفحة' : 'عادت الصفحة إلى حجمها'}${page}`,
      repeat: `«استمع» في قائمة الآية يتلو الآية ${set === '1' ? 'مرة واحدة' : set === '2' ? 'مرتين' : `${set} مرات`}`,
      ear: `السمع الثاني ${set === 'on' ? 'يعمل' : 'مطفأ'} من الجلسة القادمة (هذه الجلسة تبقى كما بدأت)`,
    };
    if ((PAGE_OPTIONS as string[]).includes(n)) return { result: `${pageSaid[n as PageOption]}، محفوظ على هذا الهاتف.` };
    const said = n === 'reciter' ? `القارئ الافتراضي الآن: ${set}` : n === 'text' ? (set === 'hidden' ? 'أُخفيت الكتابة' : 'أُظهرت الكتابة') : n === 'voice' ? `مستوى الصوت: ${set === 'low' ? 'منخفض' : set === 'loud' ? 'مرتفع' : 'عادي'}` : n === 'screen' ? (set === 'mushaf' ? 'صار المصحف على الشاشة' : 'عادت شاشة الكلام') : `في كل تشغيل ${set} آيات: مرّر to_ayah = from_ayah + ${Number(set) - 1} في كل play_recitation ما لم يذكر نهاية أخرى`;
    const warsh = switched ? ` وصارت الرواية ${riwayaOf(switched.key).name}: احكم بها من الآن، واستدعِ open_mushaf للموضع إذا قرأ.\n${riwayaBrief(riwayaOf(switched.key))}` : '';
    return { result: `${said}${save ? '، محفوظ للجلسات القادمة' : n === 'text' ? ' (لهذه الجلسة)' : n === 'screen' ? '' : '، لهذه الجلسة'}.${warsh}${note ? `\n${note}` : ''}` };
  }

  private applyOption(n: OptionName, v: string) {
    if (n === 'reciter') this.prefReciter = v;
    else if (n === 'voice') this.voiceScale = VOICE_SCALE[v] ?? 1;
    else if (n === 'ayat_per_play') this.standing = `في كل مرة ${v} آيات`;
  }

  // ── playback ───────────────────────────────────────────────────────────
  /** Called once per voiced turn, before its first chunk plays. Short remarks are played softer. */
  private startTurnAudio(firstWords: string) {
    const ctx = this.outCtx;
    if (!ctx) return;
    this.turnGain = ctx.createGain();
    this.turnGain.gain.value = (firstWords.split(/\s+/).length <= 2 && firstWords.length <= 14 ? SOFT_GAIN : VOICE_GAIN) * this.voiceScale;
    this.turnGain.connect(ctx.destination);
  }

  private mushafAudio: HTMLAudioElement | null = null;
  private stopListener: StopListener | null = null;

  /** The recorded mushaf, through the same output as the teacher's voice (so one volume controls both).
   *  It stops at `end` itself: the browser looks at a fragment's end (#t=a,b) and fires timeupdate only every 250 ms,
   *  so the element ran up to 250 ms past it, into the first sound of the next jumla, and stopped there (K1, 11-13: an
   *  end is in the reciter's pause, 0.1–0.4 s before his voice returns). A timer set at the last timeupdate before the
   *  end turns the gain down over its last 60 ms and stops the element at the end; the fragment and timeupdate stay
   *  as the net under it (a page whose timers are held). */
  /** `more`: clips that follow on the same element, one stop listener and one «playing» state for all (the recorded
   *  translation, translationAudio.ts); `cors` false: a host that sends no CORS header plays as a plain element, not
   *  through Web Audio (it would be silent there). */
  private playMushaf(url: string, start: number, end: number, label: string, listen: boolean, ayat: Ayah[] = [], reciter = '', times = 1, more: Clip[] = [], cors = true, list = false) {
    this.stopMushaf(false, 'another recording');
    const ctx = this.outCtx;
    if (!ctx) return;
    const el = new Audio();
    if (cors) el.crossOrigin = 'anonymous';
    el.src = url + (end < Infinity ? `#t=${start},${end}` : start ? `#t=${start}` : '');
    const out = ctx.createGain();
    if (cors) ctx.createMediaElementSource(el).connect(out).connect(ctx.destination);
    const queue = more.slice();
    this.mushafAudio = el;
    if (listen) this.stopListener = new StopListener(this.deps.getListenToken, (said) => this.stoppedByWord(said), (what) => this.ev.onEvent(what), hushIn([...ayat, ...more.map((x) => x.ayah).filter((x): x is Ayah => !!x)]));
    this.ev.onMushafAudio(label + (times > 1 ? ` (1/${times})` : ''));
    this.ev.onEvent('mushaf ' + label + (times > 1 ? ` ×${times}` : ''));
    // «خمس مرات»: played again from its start after a short gap, until a tap or «حسبك» (stopMushaf) ends it
    let left = times - 1;
    let gap = false;
    let endTimer: ReturnType<typeof setTimeout> | undefined;
    const done = (why: 'end' | 'pause' | 'error') => {
      if (this.mushafAudio !== el || gap) return;
      // the media fragment's end pauses it; a whole file's end pauses it too, before `ended`
      if (why === 'pause' && (el.ended || el.currentTime >= end - 0.25)) why = 'end';
      clearTimeout(endTimer);
      endTimer = undefined;
      if (why !== 'pause' && queue.length) {
        // the next clip (a file that failed is passed over)
        const c = queue.shift()!;
        if (why === 'error') this.ev.onEvent('mushaf clip failed: ' + el.src.slice(0, 80));
        gap = true;
        el.pause();
        setTimeout(() => {
          gap = false;
          if (this.mushafAudio !== el) return;
          start = c.start;
          end = c.end;
          out.gain.cancelScheduledValues?.(0);
          out.gain.value = 1;
          el.src = c.url + (end < Infinity ? `#t=${start},${end}` : start ? `#t=${start}` : '');
          this.ev.onMushafAudio(c.label);
          this.ev.onEvent('mushaf ' + c.label);
          this.ev.onShow?.(c.ayah.id, true);
          el.play().catch(() => done('error'));
        }, CLIP_GAP_MS);
        return;
      }
      if (why === 'end' && left > 0) {
        left--;
        gap = true;
        el.pause();
        setTimeout(() => {
          gap = false;
          if (this.mushafAudio !== el) return;
          const n = times - left;
          this.ev.onMushafAudio(`${label} (${n}/${times})`);
          this.ev.onEvent(`mushaf again ${n}/${times}`);
          out.gain.cancelScheduledValues?.(0);
          out.gain.value = 1;
          el.currentTime = start;
          el.play().catch(() => done('error'));
        }, REPEAT_GAP_MS);
        return;
      }
      // every clip of a translation failed (offline, the host down): the teacher said «يُشغَّل الآن» and he heard
      // nothing, so the teacher is told to say why (review N3)
      if (why === 'error' && list && !sounded) {
        this.ev.onEvent('translation: no clip could be played');
        const note = () => this.ready && !this.stopped && this.send({ realtimeInput: { text: '(ملاحظة آلية من التطبيق: تعذّر تشغيل تسجيل الترجمة (الشبكة أو موقع التسجيل)، فلم يسمع منه شيئاً. قل له ذلك في جملة واحدة.)' } });
        if (this.toolPending) setTimeout(note, 1500); // (failed before the tool's own answer went: after it)
        else note();
      }
      this.stopMushaf(false, why);
      // (a translation's playlist is no lesson step: its end hands him nothing to repeat, review N1)
      if (why === 'end' && !list) this.playedOut();
    };
    const nearEnd = () => {
      if (this.mushafAudio !== el || gap || end === Infinity) return;
      const ms = (end - el.currentTime) * 1000;
      if (ms <= 0) return done('end');
      if (ms > MUSHAF_END_WATCH_MS || endTimer !== undefined) return;
      endTimer = setTimeout(() => {
        endTimer = undefined;
        if (this.mushafAudio !== el || gap) return;
        const rest = (end - el.currentTime) * 1000;
        if (rest > MUSHAF_FADE_MS + 20) return nearEnd(); // the timer came early (the element stalled): once more
        out.gain.setTargetAtTime?.(0, ctx.currentTime, MUSHAF_FADE_MS / 4000);
        endTimer = setTimeout(() => ((endTimer = undefined), done('end')), Math.max(0, rest));
      }, Math.max(0, ms - MUSHAF_FADE_MS));
    };
    el.addEventListener('timeupdate', nearEnd);
    el.addEventListener('pause', () => done('pause'));
    el.addEventListener('ended', () => done('end'));
    el.addEventListener('error', () => done('error'));
    let sounded = false; // a clip of the list played
    el.addEventListener('playing', () => (sounded = true));
    el.play().catch(() => done('error'));
    if (ayat[0] && this.ev.onShow) {
      this.ev.onShow(ayat[0].id, true);
      if (!queue.length) this.followRecording(el, ayat, reciter); // (a playlist's element plays other files: the page marks each clip's ayah)
    }
  }

  /** A playlist (play_translation, translationAudio.ts): the clips one after the other through playMushaf, so a tap,
   *  «حسبك» and the echo guard hold for all of them; plain elements unless every clip's host sends CORS. Never in
   *  salat (the ayah menu calls it directly, without the tool's own refusal: review M1 2026-11-21). */
  playClips(clips: Clip[]): boolean {
    const [c, ...rest] = clips;
    if (!c || this.praying || this.stopped) return false;
    const listen = !holdsStopWord(clips.map((x) => x.ayah));
    this.playMushaf(c.url, c.start, c.end, c.label, listen, [c.ayah], c.reciter ?? '', 1, rest, clips.every((x) => x.cors), true);
    return true;
  }

  /** The word the recording is at, from its word timings (al-Kouchi), while it plays. */
  private async followRecording(el: HTMLAudioElement, ayat: Ayah[], reciter: string) {
    const key = this.deps.mushaf.key;
    const r = RECITERS[key].find((x) => x.name === reciter);
    const list: AyahWords[] | null = r ? await surahWords(key, r, ayat[0].s) : null;
    if (!list) return;
    const ids = new Map(this.deps.mushaf.quran.filter((x) => x.s === ayat[0].s).map((x) => [x.a, x.id]));
    let last = '';
    const tick = () => {
      if (this.mushafAudio !== el) return this.ev.onPlayWord?.(null);
      const t = el.currentTime * 1000;
      const x = list.find((y) => y.w[0] != null && y.w[0]! <= t && t < y.e);
      let k = -1;
      if (x) x.w.forEach((w, i) => w != null && w <= t && (k = i));
      const id = x && ids.get(x.a);
      const key = id && k >= 0 ? `${id}:${k}` : '';
      if (key !== last) {
        last = key;
        if (id && k >= 0) {
          this.ev.onPlayWord?.({ id, k });
          this.ev.onPlace?.({ id, k });
        }
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  private stoppedByWord(said = '') {
    this.ev.onEvent(`stopped by «${saysStop(said, ['حسبك']) || !said ? 'حسبك' : 'اسكت'}»`);
    this.stopMushaf(true, 'his word');
  }

  /** byHim: a tap or «حسبك»; in a lesson that is his turn to repeat the step (he has heard enough of it). `why`: what
   *  stopped it, logged with where the file was («playback stopped: end at 312.4 s»): a recording's stop was not logged,
   *  12-15 21:25 s4, the replay of 4:165 stopped somewhere between 32 and 41 s (T1-sessions-1215 FAULTS #8). */
  stopMushaf(byHim = false, why = byHim ? 'tap' : 'the app') {
    this.stopMyVoice();
    if (this.fathClip && this.fath.playing) {
      if (byHim) this.ev.onEvent('fath clip stopped by a tap');
      this.fath.stop(); // playFath goes on from its await: the turn reopens
    }
    const el = this.mushafAudio;
    if (!el) return;
    if (byHim && this.lesson && !this.lesson.waiting) queueMicrotask(() => this.playedOut());
    const at = Number(el.currentTime);
    this.ev.onEvent(`playback stopped: ${why}${Number.isFinite(at) ? ` at ${at.toFixed(1)} s` : ''}`);
    this.mushafAudio = null;
    this.mushafEndAt = Date.now();
    this.stopListener?.close();
    this.stopListener = null;
    el.pause();
    el.removeAttribute('src');
    this.ev.onMushafAudio(null);
    this.lastActiveAt = Date.now();
  }

  // ── a lesson: talqin in steps (requests.ts reads the steps from his words) ──
  /** A playback asked for (play_recitation): starts a lesson («حفّظني…»), moves it (a step heard again, or «التالية»),
   *  or ends it (another surah). Returns what the model is told about it. */
  /** The hizb part he asked for, put into play_recitation's place arguments: hizb N, else the part his place is in (the
   *  last played with «التالي»), else the place the model named. A lesson's first step is its size from the part's start. */
  private partAsked(want: ReturnType<typeof asked>, args: Record<string, any>, ayahCount: (s: number) => number) {
    const m = this.deps.mushaf;
    const lp = this.lastPlayed;
    const here = this.current ?? (Number(args.surah) ? { s: Number(args.surah), a: Number(args.from_ayah) || 1 } : undefined);
    const at = want.next && lp ? { s: lp.s, a: lp.to } : here;
    const p = partRange(m.athman ?? [], want.part!, { hizb: want.hizb, at, next: want.next }, ayahCount);
    if (!p) return null;
    const chunk = want.chunk && !p.from_word ? Math.min(p.to_ayah, p.from_ayah + want.chunk - 1) : 0;
    Object.assign(args, { surah: p.s, from_ayah: p.from_ayah, from_word: p.from_word, to_ayah: chunk || p.to_ayah, to_word: chunk && chunk < p.to_ayah ? undefined : p.to_word });
    this.ev.onEvent(`asked ${want.part}${want.hizb ? ' ' + want.hizb : ''} → hizb ${p.hizb} #${p.nth}: ${p.s}:${p.from_ayah}${p.from_word ? '@' + p.from_word : ''}–${p.to_ayah}${p.to_word ? '@' + p.to_word : ''}${p.rest ? ` +${p.rest.map((r) => r.s).join(',')}` : ''}`);
    return p;
  }

  /** What the teacher is told of the part: which it is, and the surahs it runs on into (played one at a time). */
  private partNote(p: NonNullable<ReturnType<RecitationSession['partAsked']>>, want: ReturnType<typeof asked>): string {
    const name = (s: number) => this.deps.mushaf.surahs.find((x) => x.no === s)?.name_ar ?? String(s);
    const which = want.part === 'hizb' ? `الحزب ${p.hizb}` : `${PART_NAME[want.part!].split(' ')[0]} ${p.nth} من الحزب ${p.hizb}`;
    const r = p.rest ?? [];
    const end = r.at(-1);
    const rest = !end
      ? ''
      : ` ويتمّ في ${r.length > 1 ? `السور من ${name(r[0].s)} إلى ${name(end.s)}` : `سورة ${name(end.s)}`}${end.to_ayah < (this.deps.mushaf.surahs.find((x) => x.no === end.s)?.ayah_count ?? 0) ? ` (إلى الآية ${end.to_ayah} منها)` : ''}: إذا انتهى هذا التشغيل وأراد البقية فاستدعِ play_recitation لكل سورة منها.`;
    return `هذا ${which} في مصحف الرواية (يبدأ من سورة ${name(p.s)} الآية ${p.from_ayah}).${rest} `;
  }

  private lessonFor(played: Played | null, talqin: boolean, chunk: number | undefined, times: number, reciter?: string, last?: number): string {
    const L = this.lesson;
    if (!played) return '';
    const name = this.deps.mushaf.surahs.find((x) => x.no === played.s)?.name_ar ?? '';
    if (talqin || (L && L.s === played.s)) {
      if (L) clearTimeout(L.timer);
      const size = chunk ?? (L && L.s === played.s && !talqin ? L.size : played.to - played.from + 1);
      const end = last ?? this.deps.mushaf.surahs.find((x) => x.no === played.s)?.ayah_count ?? played.to; // a part: its end
      this.lesson = { s: played.s, size, end, from: played.from, to: played.to, times, reciter: reciter || L?.reciter, waiting: false, hitsFrom: 0, redoAt: 0, redoPos: 0, heard: '' };
      if (!L || talqin) this.ev.onEvent(`lesson ${played.s}:${played.from}–${played.to}, steps of ${size}${times > 1 ? ` ×${times}` : ''}`);
      return `\nهذا درس تلقين في سورة ${name}، خطوةً خطوة (${size === 1 ? 'آية آية' : size + ' آيات في كل خطوة'}): بعد التشغيل يعيدها هو من حفظه فاحكم عليها كالتلاوة: «أعِد» على الخطأ، ولا كلمة إذا أصاب. إذا أعادها كلها صواباً شغّل التطبيق الخطوة التالية بنفسه وتصلك ملاحظة: لا تستدعِ play_recitation لها، ولا تَعِده بها. وإن طلب سماع الخطوة ثانية فاستدعِه لها نفسها.`;
    }
    if (L) this.endLesson('another passage');
    return '';
  }

  /** The step has played: he repeats it now. The tracker follows him from its first word, and the teacher gets its text
   *  (play_recitation sends none) to judge the repetition by. */
  private playedOut() {
    const L = this.lesson;
    if (!L || L.waiting) return;
    this.lessonListen(true);
  }

  private lessonListen(note: boolean) {
    const L = this.lesson;
    const m = this.deps.mushaf;
    if (!L) return;
    const range = rangeFrom(m.quran, L.s, L.from);
    if (!range.length) return;
    this.anchor = null;
    this.tracker.setRange(range, false, m.diffs);
    this.tracker.matched = 6; // the place is known: he repeats what was played
    this.reciting = true;
    this.current = { s: L.s, a: L.from };
    clearTimeout(L.timer);
    L.timer = undefined;
    L.waiting = true;
    L.hitsFrom = this.tracker.hits.length;
    L.turn = { ayat: this.tracker.ayat, hits: this.tracker.hits.length };
    L.holds = 0;
    L.held = undefined;
    L.heard = '';
    if (!note) return;
    const step = range.filter((x) => x.s === L.s && x.a <= L.to + 1);
    this.refUntil = step.length - 1;
    const name = m.surahs.find((x) => x.no === L.s)?.name_ar ?? '';
    this.ev.onEvent(`lesson: his turn ${L.s}:${L.from}–${L.to}`);
    const text =
      `(ملاحظة آلية من التطبيق: انتهى تشغيل الآيات ${L.from}${L.to > L.from ? '–' + L.to : ''} من سورة ${name}، وهو يعيدها الآن من حفظه. احكم على إعادته بهذا النص كما تحكم على التلاوة: «أعِد» على الخطأ، ولا كلمة إذا أصاب. ` +
      `إذا أعادها كلها صواباً شغّل التطبيق ما بعدها بنفسه، فلا تستدعِ play_recitation له. لا تقل شيئاً بسبب هذه الملاحظة.)\n${formatReference(step, m.surahs, m.diffs, riwayaOf(m.key).short)}`;
    if (this.ready && !this.closing) this.send({ realtimeInput: { text } });
    else this.noteOnReopen = text;
  }

  /** «أعد» on his repetition: he goes back (to the ayah's start, or a few words before the mistake; the tracker follows
   *  him there) and only reading on to the step's end again moves on. A tracker reset to the step's start lost him when
   *  he went on from where he was (requests test 11-09). */
  private lessonRedo() {
    const L = this.lesson;
    if (!L?.waiting) return;
    clearTimeout(L.timer);
    L.timer = undefined;
    L.redoAt = Date.now();
    L.redoPos = this.tracker.at();
    L.hitsFrom = this.tracker.hits.length;
    L.heard = '';
  }

  /** At each reopen (the stretch was judged, with or without words): has he read the step to its end, with no «أعد»
   *  since he began it? Then the next step plays a moment later, unless he speaks or the «أعد» comes meanwhile. */
  private lessonCheck() {
    const L = this.lesson;
    if (!L?.waiting || L.timer || this.mushafAudio || this.praying) return;
    const t = this.tracker;
    const last = t.lastDone();
    const cur = t.current();
    const ended = (last?.s === L.s && last.a >= L.to) || (cur?.s === L.s && cur.a === L.to && t.leftInAyah() <= 1);
    const words = this.deps.mushaf.quran.filter((x) => x.s === L.s && x.a >= L.from && x.a <= L.to).reduce((n, x) => n + normalizeTranscript(x.c || x.t).split(' ').length, 0);
    // what he read since his turn began (or since the last «أعد»): most of the step, or after a «أعد» on to its last ayah
    const since = t.hits.slice(L.hitsFrom);
    const lastHit = since.length ? t.ayahAt(since[since.length - 1]) : undefined;
    // after a «أعد» a short last ayah read again may not move the tracker back (a stretch under 4 words is not searched
    // behind): his words since then ending on the step's last word will do
    const lastAyah = this.deps.mushaf.quran.find((x) => x.s === L.s && x.a === L.to);
    const lastWord = lastAyah ? normalizeTranscript(lastAyah.c || lastAyah.t).split(' ').pop() ?? '' : '';
    const saidLast = !!lastWord && normalizeTranscript(L.heard).split(' ').slice(-3).some((w) => sim(w, lastWord) >= 0.8);
    // after a «أعد» he must have gone back over the place it fell on (a word followed before it), not only read on;
    // a short last ayah (≤ 4 words, under the tracker's search behind) read again whole counts as going back
    const wentBack = since.some((k) => k < L.redoPos);
    const lastWords = lastAyah ? normalizeTranscript(lastAyah.c || lastAyah.t).split(' ') : [];
    const heardWords = normalizeTranscript(L.heard).split(' ');
    const shortAgain = lastWords.length <= 4 && lastWords.every((w) => heardWords.some((h) => sim(h, w) >= 0.8)) && t.ayahAt(L.redoPos - 1)?.a === L.to;
    const enough = L.redoAt ? (wentBack && (saidLast || ended)) || (shortAgain && saidLast) : ended && since.length >= Math.max(2, words * 0.4);
    if (!enough || this.lessonHeld(L)) return;
    L.timer = setTimeout(() => {
      L.timer = undefined;
      if (this.lesson !== L || !L.waiting || this.mushafAudio) return;
      if (this.seg.speaking || this.voicedRunMs > 0) return; // he is still speaking: checked again at the next reopen
      void this.lessonNext();
    }, LESSON_NEXT_MS);
  }

  /** Read to its end, but words of the step not followed in all he read since his turn began: the step is held until he
   *  reads them (user 2026-11-09 on C's question 5: «يوقف»), his line showing them in doubt, the teacher told which (its
   *  «أعِد» if it did not hear them either). After LESSON_HOLDS readings so held the step goes on: the transcript may
   *  never write a word he says. */
  private lessonHeld(L: NonNullable<RecitationSession['lesson']>): boolean {
    const t = this.tracker;
    if (!L.turn || t.ayat !== L.turn.ayat || (L.holds ?? 0) >= LESSON_HOLDS) return false; // the range moved: no evidence
    const got = new Set(t.hits.slice(L.turn.hits));
    const missing: string[] = [];
    for (let k = 0, a = t.ayahAt(0); a; a = t.ayahAt(++k))
      if (a.s === L.s && a.a >= L.from && a.a <= L.to && !got.has(k) && !t.tooShort(k)) missing.push(t.wordAt(k)!.text);
    if (!missing.length) return false;
    if (L.held && t.hits.length === L.held.hits) return true; // nothing read since the last hold: still held
    L.holds = (L.holds ?? 0) + 1;
    L.held = { hits: t.hits.length, words: missing.join(' ') };
    this.ev.onEvent(`lesson: held ${L.s}:${L.from}–${L.to} (${L.holds}/${LESSON_HOLDS}), not followed: ${L.held.words.slice(0, 60)}`);
    const text = `(ملاحظة آلية من التطبيق: أعاد الخطوة إلى آخرها، لكن لم يُكتب مما أعاده: «${L.held.words}». لا يشغّل التطبيق ما بعدها حتى يقرأها. إن لم تسمعها أنت في صوته فقل «أعِد» وحدها، وإن سمعتَها فاسكت.)`;
    if (this.ready && !this.closing) this.send({ realtimeInput: { text } });
    else this.noteOnReopen = text;
    return true;
  }

  /** The step was repeated right: the next one plays, or the lesson is done at its end. */
  private async lessonNext() {
    const L = this.lesson;
    const m = this.deps.mushaf;
    if (!L) return;
    L.waiting = false;
    // his line for the step is written now, from the tracker on this step (at the next cut the range is the next step's,
    // and his right repetition was written «(تلاوة لم أتابعها)», requests test 11-09)
    this.finishYou();
    const name = m.surahs.find((x) => x.no === L.s)?.name_ar ?? '';
    const was = `${L.from}${L.to > L.from ? '–' + L.to : ''}`;
    const tell = (text: string) => (this.ready && !this.closing ? this.send({ realtimeInput: { text } }) : (this.noteOnReopen = text));
    if (L.to >= L.end) {
      this.ev.onEvent(`lesson done ${L.s}:${L.end}`);
      this.lesson = null;
      tell(`(ملاحظة آلية من التطبيق: أعاد الآيات ${was} صواباً، وبها تمّت سورة ${name}. بارك له بجملة واحدة.)`);
      return;
    }
    const from = L.to + 1;
    const to = Math.min(L.end, from + L.size - 1);
    const r = await recitationSpan(m, { surah: L.s, from_ayah: from, to_ayah: to, reciter: L.reciter || this.prefReciter || undefined }, L.s);
    if (this.lesson !== L) return;
    if ('error' in r) {
      this.ev.onEvent('lesson: ' + r.error);
      this.lesson = null;
      return;
    }
    L.from = from;
    L.to = to;
    this.lastPlayed = { s: L.s, from, to };
    this.heardLast = { kind: 'ayat', s: L.s, from, to, at: Date.now() };
    this.ev.onEvent(`lesson next ${L.s}:${from}–${to}`);
    tell(`(ملاحظة آلية من التطبيق: أعاد الآيات ${was} صواباً، فشغّل له التطبيق الخطوة التالية: الآيات ${from}${to > from ? '–' + to : ''}. اسكت حتى تنتهي ويعيدها، ولا تقل شيئاً بسبب هذه الملاحظة.)`);
    this.playMushaf(r.span.url, r.span.start, r.span.end, r.label, !holdsStopWord(r.heard ?? r.ayat), r.ayat, r.span.reciter, L.times);
  }

  /** A request for a passage the model let pass with an empty generation (requests test 11-09: «احفظ لي سورة الملك
   *  ثلاثة الآيات ثلاثة الآيات» got nothing, 2 of 6 runs): it is told once to do it now. */
  private unanswered(heard: string, recited: number) {
    const p = plain(heard).trim();
    const words = p.split(/\s+/).filter((w) => w.length >= 2).length;
    const want = asked(p);
    if (!p || p === this.nudged || this.praying || this.exam || recited * 2 >= words || !REQUEST.test(p)) return;
    if (!(want.talqin || want.ayat || want.times || want.next || want.prev || want.similar || want.page)) return;
    this.nudged = p;
    this.nudgedAt = Date.now();
    this.ev.onEvent(`unanswered request: «${p.slice(0, 50)}»`);
    const text = `(ملاحظة آلية من التطبيق: طلب القارئ «${heard.trim()}» ولم تُجبه بشيء. نفّذ طلبه الآن بـ play_recitation${want.talqin ? ' مع talqin=true' : ''}، دون كلام.)`;
    if (this.ready && !this.closing) this.send({ realtimeInput: { text } });
    else this.noteOnReopen = text;
  }

  private endLesson(why: string) {
    const L = this.lesson;
    if (!L) return;
    clearTimeout(L.timer);
    this.lesson = null;
    this.ev.onEvent(`lesson ended (${why})`);
  }

  private play(b64: string) {
    const ctx = this.outCtx;
    if (!ctx || this.mushafAudio || this.holding || this.wordPlayed) return; // the teacher keeps quiet while the mushaf plays, or the riwaya sheet is open; the recorded word replaces its voice
    const bin = atob(b64);
    const n = bin.length >> 1;
    const buf = ctx.createBuffer(1, n, 24000);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < n; i++) {
      const v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
      ch[i] = (v >= 0x8000 ? v - 0x10000 : v) / 32768;
    }
    this.genBufs.push(buf);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.turnGain ?? ctx.destination);
    const at = Math.max(ctx.currentTime, this.playEnd);
    src.start(at);
    this.playEnd = at + buf.duration;
    this.playing.push(src);
    this.ev.onSpeaking(true);
    src.onended = () => {
      this.playing = this.playing.filter((x) => x !== src);
      if (!this.playing.length) this.ev.onSpeaking(false);
    };
  }

  /** A long answer is audible (or just ended: its echo lingers a little). */
  private longAnswer(): boolean {
    const now = this.outCtx?.currentTime ?? 0;
    return !!this.spoken && this.playEnd - this.spoken.t0 > 1.5 && now < this.playEnd + 0.3;
  }

  /** What came in since the last generation is the teacher's last answer coming back through the mic: the model must
   *  not answer it as his words. Recitation that follows the mushaf is never this (he repeats a fath). */
  private ownEcho(): boolean {
    const ctx = this.outCtx;
    const s = this.spoken;
    if (!ctx || !s || ctx.currentTime > this.playEnd + LATE_ECHO_S || !isOwnEcho(this.heardText, s.text)) return false;
    if (ctx.currentTime > this.playEnd + ECHO_AFTER_S) {
      const heard = new Set(echoWords(this.heardText)), own = echoWords(s.text);
      if (heard.size < LATE_ECHO_WORDS || own.filter((w) => heard.has(w)).length < own.length * LATE_ECHO_COVER) return false;
    }
    return (this.tracker.matched - this.heardFrom) * 2 < echoWords(this.heardText).length;
  }

  /** Transcribed words of the reciter over the answer: not the teacher's own words coming back, not «طيب»/«نعم». */
  private spokeOver(chunk: string): boolean {
    // (and the answer before it, heard a moment ago: its echo comes back with the held frames, a stretch late)
    const lately = this.saidLately.filter((x) => Date.now() - x.at < SMALL_ECHO_MS).map((x) => x.text);
    const own = new Set(normalizeTranscript(cleanSpoken([this.spoken?.text ?? '', ...lately].join(' '))).split(' '));
    return normalizeTranscript(chunk)
      .split(' ')
      .some((w) => w.length >= 2 && !own.has(w) && !BACKCHANNEL.has(w));
  }

  /** The reciter spoke over a long answer: stop it, and tell the teacher how much of it was heard, so that «أكمل»
   *  goes on from there instead of starting the answer again. */
  private bargeIn() {
    const ctx = this.outCtx;
    const s = this.spoken;
    let heard = '';
    if (ctx && s) {
      const words = cleanSpoken(s.text).split(/\s+/).filter(Boolean);
      const part = Math.max(0, Math.min(1, (ctx.currentTime - s.t0) / Math.max(0.1, this.playEnd - s.t0)));
      heard = words.slice(0, Math.round(words.length * part)).join(' ');
    }
    const cutNorm = normalizeTranscript(cleanSpoken(s?.text ?? ''));
    this.stopPlayback();
    this.ev.onEvent(`stopped by voice${heard ? ' after «…' + heard.slice(-30) + '»' : ''}`);
    if (!heard) return;
    // He recites over it, or what was cut is an invitation or a greeting: nothing to go on with, and «answer what he says
    // now» makes the teacher answer his recitation (12-05 03:54: «وعليكم السلام» to «…أنزل إليك», written «سلام إليك»)
    if (isInvite(cutNorm) || GREETS_BACK.test(cutNorm) || this.overRecitation()) return;
    const note = `(ملاحظة آلية من التطبيق: قاطعك القارئ، فلم يسمع من جوابك إلا: «${heard}». أجبه عمّا يقوله الآن، وإن طلب أن تكمل فأكمل من بعد ذلك ولا تُعِد ما سمعه.)`;
    if (this.ready && !this.closing) this.send({ realtimeInput: { text: note } });
    else this.noteOnReopen = note;
  }

  private stopPlayback() {
    endReading(); // cut (his voice over it, the riwaya sheet, the stop): what follows is no reading
    for (const s of this.playing) {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    }
    this.playing = [];
    this.playEnd = 0;
    if (this.spoken?.text) this.saidLately = [...this.saidLately.slice(-2), { text: this.spoken.text, at: Date.now() }];
    this.spoken = null;
    this.ev.onSpeaking(false);
  }
}
