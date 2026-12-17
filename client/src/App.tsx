import React, { useEffect, useMemo, useRef, useState } from 'react';
import { quranFlow, wordSpan } from './flow';
import { RecitationSession, type MushafData, type OptionName, type Options, type Place, type SessionState, type ShownCard, type VoiceLink, type WordAt, type YouWord, type Verdict } from './live/session';
import { RIWAYAT, riwayaOf, type RiwayaKey } from './live/riwayat';
import { recordMic } from './live/recorder';
import { LiveEar } from './live/ear';
import { loadRiwaya, loadedQuran, setRiwaya, type RiwayaData, type SurahMeta } from './services/quranData';
import { generateTestExam, type TestQuestion } from './services/testGenerator';
import { earTokenWithOwnKey, listenTokenWithOwnKey, loadGeminiKey, saveGeminiKey, tokenWithOwnKey } from './services/geminiKey';
import { KeySheet } from './KeySheet';
import { BookOpen, Settings } from 'lucide-react';
import type { Mode } from './live/prompt';
import { isRedo, rewritten, withoutMistake } from './utils/writing';
import { deviceLine, envLine, unsupported, worthSaving } from './utils/device';
import { SessionSender } from './utils/saving';
import { pastSessionsText, readRuns, redoCount, todayText, type HistoryOpts } from './utils/history';
import { MushafScreen, loadGroups, type PageControls, type PageSet } from './mushaf/MushafScreen';
import { AyahMenu } from './mushaf/AyahMenu';
import { ayahCopy, ayahFacts, similarTo } from './mushaf/facts';
import { BOOKMARKS_KEY, REPEAT_KEY, TONE_KEY, ZOOM_KEY, nextRepeat, parseBookmarks, repeatOf, toggleBookmark, toneOf } from './mushaf/prefs';
import { SettingsSheet } from './mushaf/SettingsSheet';
import { Commands } from './mushaf/Commands';
import { IdleAudio, menuTranslationAudio } from './mushaf/idleAudio';
import { BUILD, reloadIfStale } from './update';
import { AutoStart, markUpdateReload, newBuild, pageLoad, startedBuild, takeUpdateReload } from './utils/autoStart';
import { cachedLoad, refreshEntryCopies } from './utils/entryCopies';
import { firstAyahOn, loadLayout, pageIndex, pageWords, wordKey, type MushafLayout } from './mushaf/layout';
import type { HafsMark, MushafMarks } from './mushaf/MushafView';
import type { CompactAyah } from './services/quranData';
import { TranslationLine, TranslationRoot, closeTranslation, followForTranslation, openTranslation, resetRecited, trState } from './translations';

// m: the stretch as printed in the mushaf (read right): shown instead of the transcript, which is still saved
// gone: taken off the screen, still saved
type Line = { id: number; who: 'you' | 'teacher'; text: string; live?: boolean; m?: string; words?: YouWord[]; gone?: boolean };
// at: when the session started (its id: every save of it goes under it); end: when this copy of it was taken
type Past = { at: number; end?: number; riwaya?: RiwayaKey; where?: { s: number; a: number }[]; lines: { who: 'you' | 'teacher'; text: string; m?: string; words?: YouWord[] }[]; events?: string[]; read?: [number, number][]; redos?: number };

const ACCESS_KEY = 'hifz_warsh_access_key';
const HISTORY_KEY = 'hifz_warsh_history';
const SYNCED_KEY = 'hifz_warsh_history_synced';
const RIWAYA_KEY = 'hifz_warsh_riwaya';
const PLACE_KEY = 'hifz_warsh_last_place'; // where the last session stopped
const RESUME_MS = 15 * 60 * 1000; // a session started this soon after goes on from there
const SHOWN_LINES = 60; // on screen; the whole session is kept and saved
const EMPTY_SET: Set<string> = new Set(); // (the page's dim words, none in the Quran-only writing)
const QURAN_ONLY_KEY = 'hifz_warsh_quran_only'; // 'off': the conversation's lines (talk and the teacher's) are written too
const MISTAKE_MS = 8000; // a mistake stays this long after «أعد», so that he sees what he said (user, 2026-10-30)
const KEPT_LINES = 120; // per session in this phone's history (localStorage is ~5 MB)
const SAVE_EVERY = 60_000; // a running session is saved this often (when something changed), so a killed app loses little
const PAGE_KEY = 'hifz_warsh_page';
const HIDDEN_KEY = 'hifz_warsh_hidden';
const OPTIONS_KEY = 'hifz_warsh_options'; // the settings saved by voice (set_option, save=true)
const TEXT_SIZE_KEY = 'hifz_warsh_text_size'; // the writing's size, 0.8–1.5
// The second ear (live/ear.ts) hears every stretch once more before a «أعِد» is played; it sends his voice to Google a
// second and third time (about 90 KB/s more while he recites). 'off' here turns it off on this phone.
const EAR_KEY = 'hifz_warsh_ear';
const TEXT_SIZES = [0.8, 0.9, 1, 1.15, 1.3, 1.5];
const OPEN_PAGE_MS = 1200; // a page he turned to and stayed on is where he will recite (not each page swiped past)
const MISS_MS = 4000;
const FRESH_MS = 1200; // a word just written keeps the ink colour this long
// The connection is lost and has not come back at once (session.ts `lost`): what the reciter must know is that the
// teacher does not hear him now. «لحظة، أستأنف الجلسة…» stood for ten minutes on 2026-11-10 12:41 while he recited.
const LOST_STATUS = 'انقطع الاتصال: شيخك لا يسمعك';
const LOST_NOTE = 'انقطع الاتصال وأحاول إعادته. شيخك لا يسمعك الآن.';
const REFUSED_NOTE = 'هذه الجلسة لا تُحفظ إلا على هذا الجهاز: الرابط الخاص المحفوظ فيه مرفوض. افتح رابطك الخاص من جديد.';
// with a Gemini key alone (no private link) nothing leaves the phone but the voice to Google: said where he starts
const LOCAL_ONLY = 'جلساتك تُحفظ على هذا الجهاز وحده، ولا يُسجَّل صوتك.';
// the first open of a new build waits for his tap (utils/autoStart.ts newBuild; owner's lean 2026-12-16, e-autostart)
const UPDATE_NOTE = 'وصل تحديث للتطبيق: اضغط الدائرة لتبدأ';
const TOAST_MS = 3800; // a word from the talk screen's ayah menu stays this long
const REFUSED_PLACE = 'لا يتغيّر موضعك الآن: في اختبار، أو والتلاوة المسجّلة تُتلى.'; // (the page's own words, MushafScreen)
const latinDigits = (t: string) => t.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).trim();

const store = {
  get(key: string) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key: string, value: string | null) {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {
      /* private mode */
    }
  },
};

// The mushaf mode (client/src/mushaf/): the page instead of the conversation. Opened at /mushaf (the same origin as
// the app, so the keys saved here serve it too), or switched to in the app by voice («افتح المصحف», set_option screen)
// or the mushaf button, and back; the address follows, so a reload or an installed app keeps the mode.
const PATH_MUSHAF = /^\/mushaf(\/|$)/.test(location.pathname);
const TITLE = document.title;
const PAGE_LOAD = pageLoad(takeUpdateReload()); // how this page was loaded, for the env line (+update: update.ts's reload)
const MUSHAF_TITLE = 'المُسَمِّع · وضع المصحف';

// Guests the owner lets try the app on his Gemini key: their key starts «g-» (worker GUEST_KEYS). Their audio is not kept.
const isGuest = (key: string | null) => !!key?.startsWith('g-');

// The private link (…/?k=KEY) is opened once; the key is kept and removed from the address bar.
function takeAccessKey(): string | null {
  const url = new URL(location.href);
  const k = url.searchParams.get('k');
  if (k) {
    store.set(ACCESS_KEY, k);
    url.searchParams.delete('k');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
  }
  // (?? k: a browser that refuses storage — private mode, «block all cookies» — still runs this visit as the owner's;
  // it used to fall to «أدخل مفتاحك», and a session then started with a Gemini key was saved nowhere but that phone)
  return store.get(ACCESS_KEY) ?? k;
}

// so that «Install app» bakes the key into the home-screen app, and the mushaf mode installs as an app of its own
// (see /manifest.json on the server)
function setManifest(key: string | null, mushaf: boolean) {
  const q = new URLSearchParams({ ...(key && { k: key }), ...(mushaf && { mode: 'mushaf' }) }).toString();
  document.querySelector('link[rel=manifest]')?.setAttribute('href', '/manifest.json' + (q ? '?' + q : ''));
}

/** What is on screen: mistakes gone, and all he says between two remarks of the teacher one running text, however
 *  many stretches it was cut into (user, 2026-11-01). */
function shownLines(lines: Line[]): (Line & { parts?: Line[] })[] {
  const out: (Line & { parts?: Line[] })[] = [];
  for (const l of lines) {
    if (l.gone) continue;
    const last = out[out.length - 1];
    if (l.who === 'you' && last?.parts) out[out.length - 1] = { ...last, live: l.live, parts: [...last.parts, l] };
    else out.push(l.who === 'you' ? { ...l, parts: [l] } : l);
  }
  return out;
}

/** A word of his line: in doubt (dim), or with the letters read the Hafs way marked in place (user 2026-11-09). */
/** The conversation as written: the main screen's captions, and the mushaf screen's «المحادثة» sheet. */
function captionRows(lines: Line[]) {
  return shownLines(lines).slice(-SHOWN_LINES).map((l) => (
    <p key={l.id} className={`line ${l.who} ${l.live ? 'live' : ''} ${!l.parts && l.m ? 'mtext' : ''} ${l.who === 'teacher' && isRedo(l.text) ? 'redo' : ''}`}>
      {l.parts
        ? l.parts.map((p) =>
            p.words
              ? p.words.map((w, i) => wordSpan(w, `${p.id}-${i}`))
              : <span key={p.id} className={p.m || p.live ? 'bright' : ''}>{(p.m ?? p.text).trim()} </span>,
          )
        : (l.m ?? l.text)}
    </p>
  ));
}

/** A toggle's label, as wide as its longer one: both are laid in the same cell, the other one unseen, so that a tap does
 *  not change the button's width and move the bar's other buttons («القرآن وحده» ↔ «الحوار» shrank «إنهاء» by 38 px). */
function twoWay(on: boolean, whenOn: string, whenOff: string) {
  return (
    <span className="two-way">
      <span aria-hidden={!on}>{whenOn}</span>
      <span aria-hidden={on}>{whenOff}</span>
    </span>
  );
}

function loadOptions(): Options {
  try {
    return JSON.parse(store.get(OPTIONS_KEY) || '{}');
  } catch {
    return {};
  }
}

let surahNames: SurahMeta[] = [];
const nameOf = (s: number) => surahNames.find((x) => x.no === s)?.name_ar ?? String(s);

// Each riwaya's mushaf font (KFGQPC), loaded once when the riwaya is first used.
const fonts = new Map<RiwayaKey, Promise<void>>();
function useMushafFont(key: RiwayaKey) {
  if (!fonts.has(key)) {
    const face = new FontFace(`Mushaf-${key}`, `url(/riwayat/${key}/font.woff2)`, { display: 'swap' });
    fonts.set(key, face.load().then((f) => void document.fonts.add(f)).catch(() => {}));
  }
  document.documentElement.style.setProperty('--quran', `'Mushaf-${key}', 'Amiri', serif`);
  document.documentElement.style.setProperty('--ink', riwayaOf(key).color);
}

/** A request body gzipped (the Worker sees the gzip header bytes and inflates it); as is where the browser can't. */
async function gzipped(json: string): Promise<{ body: Blob; type: string }> {
  const plain = { body: new Blob([json]), type: 'application/json' };
  if (typeof CompressionStream === 'undefined') return plain;
  try {
    const body = await new Response(plain.body.stream().pipeThrough(new CompressionStream('gzip'))).blob();
    return { body, type: 'application/json+gzip' };
  } catch {
    return plain;
  }
}

const sender = new SessionSender({ fetch: (url, init) => fetch(url, init), store, gzip: gzipped });

/** What utils/history.ts needs to tell past sessions: the riwaya now (ayah ids are its own), its text, the surah names. */
const historyOpts = (m: MushafData): HistoryOpts => ({ key: m.key, quran: m.quran, name: (s) => m.surahs.find((x) => x.no === s)?.name_ar ?? nameOf(s), riwayaShort: (k) => riwayaOf(k as RiwayaKey).short });

function loadHistory(): Past[] {
  try {
    return JSON.parse(store.get(HISTORY_KEY) || '[]');
  } catch {
    return [];
  }
}

export const App: React.FC = () => {
  const [accessKey] = useState<string | null>(takeAccessKey);
  const [geminiKey, setGeminiKey] = useState<string | null>(loadGeminiKey); // the reciter's own key (not the owner)
  const [showKey, setShowKey] = useState(false);
  const [state, setState] = useState<SessionState | 'idle'>('idle');
  const [note, setNote] = useState('');
  const [lines, setLines] = useState<Line[]>([]);
  const [speaking, setSpeaking] = useState(false);
  const [link, setLink] = useState<VoiceLink>('quiet');
  const [verdict, setVerdict] = useState<Verdict | ''>(''); // the tracker's word on the last stretch: the orb's colour
  const verdictTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [heard, setHeard] = useState(0); // each new value is one ripple of the orb
  const [position, setPosition] = useState('');
  const [praying, setPraying] = useState(false);
  const [card, setCard] = useState<ShownCard | null>(null);
  const [history, setHistory] = useState<Past[]>(loadHistory);
  const [showHistory, setShowHistory] = useState(false);
  const [hideText, setHideText] = useState(false); // the writing hidden, this session only (user 2026-11-06)
  const [quranOnly, setQuranOnly] = useState(() => store.get(QURAN_ONLY_KEY) !== 'off'); // (owner 2026-11-28: the default)
  const [textSize, setTextSize] = useState(() => (TEXT_SIZES.includes(Number(store.get(TEXT_SIZE_KEY))) ? Number(store.get(TEXT_SIZE_KEY)) : 1));
  const [riwaya, setRiwayaState] = useState<RiwayaKey>(() => (PATH_MUSHAF ? 'warsh' : riwayaOf(store.get(RIWAYA_KEY)).key));
  const [showRiwayat, setShowRiwayat] = useState(false);
  const [mushaf, setMushaf] = useState<string | null>(null); // the recorded mushaf is playing
  const playingNow = useRef(false); // the same, for the session's callbacks (its words move the place: not his)
  const [veil, setVeil] = useState(true); // in salat the screen goes dark (it must stay on); a tap lifts it
  // mushaf mode: the page instead of the conversation; then the page shown, the writing hidden, the words written,
  // where a «أعد» fell, the recording's word. The page's state is kept in both modes, so a switch shows it as it is.
  const [mushafMode, setMushafMode] = useState(PATH_MUSHAF);
  const modeRef = useRef<Mode>(PATH_MUSHAF ? 'mushaf' : undefined); // what the session's closures read
  const [layout, setLayout] = useState<MushafLayout | null>(null);
  const [book, setBook] = useState<{ quran: Map<number, CompactAyah>; surahs: SurahMeta[]; athman: [number, number, number][] } | null>(null);
  // ?p=50 opens that page (a link to a page); else the page he left the mushaf on
  const [page, setPage] = useState(() => Math.min(604, Math.max(1, Number(new URLSearchParams(location.search).get('p')) || Number(store.get(PAGE_KEY)) || 1)));
  const [hidden, setHidden] = useState(() => store.get(HIDDEN_KEY) === '1');
  const [written, setWritten] = useState<Set<string>>(() => new Set());
  const [miss, setMiss] = useState<string | null>(null);
  const [expect, setExpect] = useState<string | null>(null); // the word a «أعد» sent him back to, until read (onExpected)
  const [missed, setMissed] = useState<Set<string>>(() => new Set());
  const [fresh, setFresh] = useState<Set<string>>(() => new Set());
  // words of the page read the Hafs way (the letters that differ), as the conversation marks them; a repeat rewrites
  const [hafsWords, setHafsWords] = useState<Map<string, HafsMark>>(() => new Map());
  // words his stretch reached that were not followed: written dim in their place on a hidden page (M1 question 4)
  const [doubtWords, setDoubtWords] = useState<Set<string>>(() => new Set());
  // the page's controls (mushaf/MushafScreen.tsx PageControls): the voice settings as they stand, the second ear, the
  // ayah a session will start from («أقرأ من هنا» with none running), the recorded mushaf played with no session
  const [opts, setOpts] = useState<Options>(loadOptions);
  const [earOn, setEarOn] = useState(() => store.get(EAR_KEY) !== 'off');
  const [startFrom, setStartFrom] = useState<{ ayah: CompactAyah; page: number } | null>(null);
  const idle = useRef<IdleAudio | null>(null); // what the page plays with no session: a recitation, a recorded translation
  const [notice, setNotice] = useState<{ id: number; text: string } | null>(null); // a word for the page's toast
  const [pageSet, setPageSet] = useState<PageSet | null>(null); // a page setting changed by voice (set_option tone/zoom/repeat)
  const [showSay, setShowSay] = useState(false); // «ماذا أستطيع أن أقول؟» on the conversation screen
  const [showSettings, setShowSettings] = useState(false); // the settings sheet from the conversation screen's gear
  // the ayah menu of a number tapped in the conversation screen's writing (owner's lean 2026-12-16, d-ayah-menu): the
  // ayah in the riwaya on the screen, and that riwaya's data
  const [ayahMenu, setAyahMenu] = useState<{ x: CompactAyah; rect: DOMRect; d: RiwayaData } | null>(null);
  const [talkToast, setTalkToast] = useState<{ id: number; text: string } | null>(null);
  const [pointAt, setPointAt] = useState<{ id: number; n: number } | null>(null); // a similar ayah the page opens on
  const landing = useRef<number | null>(null); // the page the talk screen's menu sends him to (not the session's place)
  const freshTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [playWord, setPlayWord] = useState<string | null>(null);
  const [teacherNow, setTeacherNow] = useState<{ id: number; text: string } | null>(null);
  const hiddenBefore = useRef<boolean | null>(null); // a recording shows the page; its end hides it again
  const openTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const missTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const session = useRef<RecitationSession | null>(null);
  const orb = useRef<HTMLButtonElement>(null);
  const captions = useRef<HTMLDivElement>(null);
  const lineId = useRef(0);
  const exam = useRef<{ key: string; queue: TestQuestion[]; n: number }>({ key: '', queue: [], n: 0 });
  const where = useRef<{ s: number; a: number }[]>([]);
  const startedAt = useRef(0);
  const events = useRef<string[]>([]);
  const riwayaRef = useRef(riwaya);
  riwayaRef.current = riwaya;
  const linesNow = useRef(lines);
  linesNow.current = lines;
  const device = useRef(''); // the phone's model and the browser's full version, where the browser gives them
  const errors = useRef(0); // page errors kept with the running session (20 at most)
  const refused = useRef(false); // the server refused a save: said once
  const savedSig = useRef(''); // what the last save held, so an unchanged session is not sent again
  const latest = useRef({ start: (_auto?: boolean) => {}, stop: () => {} }); // this render's start/stop, for listeners made once
  // the installed app's start without a tap, and its end when the page is put away before a word (utils/autoStart.ts)
  const autoRun = useRef<AutoStart | null>(null) as { current: AutoStart };
  autoRun.current ??= new AutoStart({
    start: () => latest.current.start(true),
    stop: (event) => {
      events.current.push(`${Math.round((Date.now() - startedAt.current) / 1000)}s ${event}`);
      latest.current.stop();
    },
    session: () => session.current,
    hidden: () => document.visibilityState === 'hidden',
  });
  const heldForUpdate = useRef(false); // this open of a new build did not start by itself: said in the next session's log
  const autosave = useRef(() => {});
  autosave.current = () => {
    if (startedAt.current) save(running(), linesNow.current);
  };

  useEffect(() => {
    captions.current?.scrollTo({ top: captions.current.scrollHeight, behavior: 'smooth' });
  }, [lines]);

  useEffect(
    () => () => {
      session.current?.stop();
      idle.current?.stop();
    },
    [],
  );

  // Chrome on Android says «Android 10; K» for every phone: the model and the full version are asked for (saved with
  // the owner's sessions only), so that a session can be told from another phone's.
  useEffect(() => {
    type UAData = { getHighEntropyValues?: (h: string[]) => Promise<{ model?: string; platform?: string; platformVersion?: string; fullVersionList?: { brand: string; version: string }[] }> };
    (navigator as Navigator & { userAgentData?: UAData }).userAgentData
      ?.getHighEntropyValues?.(['model', 'platformVersion', 'fullVersionList'])
      .then((v) => {
        device.current = deviceLine(v);
      })
      .catch(() => {});
  }, []);

  // An error anywhere in the page while a session runs is kept with it: a session can break inside a handler with
  // nothing on the screen (on a browser older than the app expects, for one), and the saved events were silent on it.
  useEffect(() => {
    const keep = (what: string) => {
      if (!startedAt.current || ++errors.current > 20) return;
      events.current.push(`${Math.round((Date.now() - startedAt.current) / 1000)}s error: ${what.slice(0, 300)}`);
    };
    const onError = (e: ErrorEvent) => void (e.message && keep(`${e.message} (${(e.filename || '').split('/').pop()}:${e.lineno})`));
    const onReject = (e: PromiseRejectionEvent) => keep('rejection: ' + String((e.reason as Error)?.message ?? e.reason));
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onReject);
    return () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onReject);
    };
  }, []);

  // a page left open across a deploy runs old code (update.ts): shown again with no session, it reloads onto a newer
  // build (checked once a minute at most; it was only after 5 min away, and a page he came back to sooner, or never
  // left, kept its old code against the server's new prompt: the two 11-09 sessions before 22:52)
  // (and at once on a load Chrome may have served from its cache, Back/Forward or a discarded app restored, and on a
  // page restored from the back-forward cache: 12-07 01:00, Back from «دليل البدء» ran the 11-21 build for 7 sessions;
  // utils/entryCopies.ts. A session already started by then is never cut: the check reloads only when idle)
  useEffect(() => {
    let checkedAt = Date.now();
    // (not while a start is still connecting: session.current is set only once the session is built)
    const check = () => void reloadIfStale(() => !session.current && !startedAt.current, () => markUpdateReload());
    const onVis = () => {
      if (document.hidden || session.current || Date.now() - checkedAt < 60_000) return;
      checkedAt = Date.now();
      check();
    };
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      checkedAt = Date.now();
      check();
    };
    if (cachedLoad(PAGE_LOAD)) check();
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('pageshow', onShow);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pageshow', onShow);
    };
  }, []);

  // a Back onto the app loads the copy Chrome cached, unasked (12-07 01:00: the 11-21 build): 3 s after load, ask the
  // server for the addresses a Back can land on, so an old copy is replaced (utils/entryCopies.ts)
  useEffect(() => {
    const t = setTimeout(() => void refreshEntryCopies(location.pathname, location.search), 3000);
    return () => clearTimeout(t);
  }, []);

  // the mode on the screen: its title, address and manifest (what «Install app» installs); the mushaf's data, once
  useEffect(() => {
    modeRef.current = mushafMode ? 'mushaf' : undefined;
    setManifest(accessKey, mushafMode);
    const path = mushafMode ? '/mushaf' : '/';
    if (location.pathname !== path) window.history.replaceState(null, '', path + location.search + location.hash);
    if (!mushafMode || layout) return;
    loadLayout().then(setLayout).catch((e) => setNote(String(e.message || e)));
    loadRiwaya('warsh')
      .then((d) => setBook({ quran: new Map(d.quran.map((x) => [x.id, x])), surahs: d.surahs, athman: d.athman }))
      .catch(() => setNote('تعذّر تحميل بيانات المصحف'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mushafMode]);
  // The tab's title: the mode, and «انقطع الاتصال» while the teacher does not hear him. A tab in the background shows
  // nothing else, and he may be reciting with it there (11-10 12:41: ten minutes, the laptop's tab hidden).
  useEffect(() => {
    document.title = (state === 'lost' ? 'انقطع الاتصال · ' : '') + (mushafMode ? MUSHAF_TITLE : TITLE);
  }, [state, mushafMode]);
  const pageOf = useMemo(() => (layout ? pageIndex(layout) : null), [layout]);
  const wordsOn = useMemo(() => (layout ? pageWords(layout) : null), [layout]);
  // switched to the page mid-session: it opens where he is (or where the talk screen's ayah menu sent him)
  useEffect(() => {
    if (!mushafMode || !pageOf || !book) return;
    if (landing.current !== null) {
      setPage(landing.current);
      landing.current = null;
      return;
    }
    const at = session.current?.place();
    const id = at && [...book.quran.values()].find((x) => x.s === at.s && x.a === at.a)?.id;
    const p = id && pageOf.get(wordKey(id, 0));
    if (p) setPage(p);
  }, [mushafMode, pageOf, book]);
  // what the session's handlers read: they were made when it started
  const now = useRef({ pageOf, wordsOn, hidden });
  now.current = { pageOf, wordsOn, hidden };
  useEffect(() => store.set(PAGE_KEY, String(page)), [page]);
  useEffect(() => {
    store.set(TEXT_SIZE_KEY, String(textSize));
    document.documentElement.style.setProperty('--text-scale', String(textSize));
  }, [textSize]);
  useEffect(() => store.set(HIDDEN_KEY, hidden ? '1' : null), [hidden]);
  useEffect(() => {
    if (!talkToast) return;
    const t = setTimeout(() => setTalkToast(null), TOAST_MS);
    return () => clearTimeout(t);
  }, [talkToast]);

  // The phone may kill the app (swiped away, screen off, out of memory) without «إنهاء»: save as it goes,
  // every minute and whenever the app is hidden (the last moment a page is sure to run).
  useEffect(() => {
    const hidden = () => document.visibilityState === 'hidden' && autosave.current();
    const leaving = () => autosave.current();
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', leaving);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('pagehide', leaving);
    };
  }, []);

  useEffect(() => {
    useMushafFont(riwaya);
    store.set(RIWAYA_KEY, riwaya);
    setRiwaya(riwaya).then((d) => (surahNames = d.surahs)).catch(() => {});
  }, [riwaya]);

  // Opened as the installed app («Hey Google, open حفظ ورش») or with ?start: start listening without a tap.
  // Chrome allows audio without a gesture for home-screen apps; elsewhere start() asks for the tap.
  // Only on a page he can see; put away before a word, it ends and starts again when shown (utils/autoStart.ts).
  useEffect(() => {
    const auto = autoRun.current;
    const onVis = () => auto.visibility();
    const onTouch = () => auto.touched();
    document.addEventListener('visibilitychange', onVis);
    document.addEventListener('pointerdown', onTouch, true);
    document.addEventListener('keydown', onTouch, true);
    const standalone = matchMedia('(display-mode: standalone)').matches;
    if ((accessKey || geminiKey) && (standalone || new URLSearchParams(location.search).has('start')) && auto.launched(newBuild(BUILD)) === 'update') {
      heldForUpdate.current = true;
      setNote(UPDATE_NOTE);
    }
    return () => {
      auto.dispose();
      document.removeEventListener('visibilitychange', onVis);
      document.removeEventListener('pointerdown', onTouch, true);
      document.removeEventListener('keydown', onTouch, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A session whose last save never reached the server (the app was killed, or the network was gone): sent now.
  useEffect(() => {
    if (accessKey) void sender.resend(accessKey);
  }, [accessKey]);

  // Sessions saved on this phone before the laptop kept them: send them once.
  useEffect(() => {
    if (!accessKey || store.get(SYNCED_KEY)) return;
    const items = loadHistory();
    Promise.all(
      items.map((p) =>
        fetch('/api/sessions', {
          method: 'POST',
          headers: { 'X-Access-Key': accessKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...p, synced: true }),
        }).then((r) => r.ok),
      ),
    )
      .then((oks) => oks.every(Boolean) && store.set(SYNCED_KEY, '1'))
      .catch(() => {});
  }, [accessKey]);

  const active = state === 'connecting' || state === 'listening' || state === 'reconnecting' || state === 'lost';

  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => autosave.current(), SAVE_EVERY);
    return () => clearInterval(id);
  }, [active]);

  const authed = () => ({ 'X-Access-Key': accessKey ?? '' });

  async function getToken(handle: string | null, key: RiwayaKey) {
    if (geminiKey) return tokenWithOwnKey(geminiKey, handle, key, modeRef.current); // minted here: the key goes only to Google
    const res = await fetch('/api/live/token', {
      method: 'POST',
      headers: { ...authed(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ handle, riwaya: key, mode: modeRef.current }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'تعذّر بدء الجلسة');
    return { token: data.token as string, model: data.model as string };
  }

  async function getListenToken() {
    if (geminiKey) return listenTokenWithOwnKey(geminiKey);
    const res = await fetch('/api/live/token', {
      method: 'POST',
      headers: { ...authed(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ listen: true }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'تعذّر الاستماع');
    return { token: data.token as string, model: data.model as string };
  }

  async function getEarToken() {
    if (geminiKey) return earTokenWithOwnKey(geminiKey);
    const res = await fetch('/api/live/token', {
      method: 'POST',
      headers: { ...authed(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ear: true }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'تعذّر الاستماع');
    return { token: data.token as string, model: data.model as string };
  }

  async function tafsir(hafsId: number, book?: string) {
    const q = new URLSearchParams({ hafs: String(hafsId), book: book ?? 'ibn_juzay' });
    const res = await fetch('/api/tafsir?' + q, { headers: authed(), signal: AbortSignal.timeout(15000) });
    return res.json();
  }

  async function library(book: string, query: string) {
    const res = await fetch('/api/library?' + new URLSearchParams({ book, q: query }), { headers: authed(), signal: AbortSignal.timeout(15000) });
    return res.json();
  }

  async function switchRiwaya(key: RiwayaKey): Promise<MushafData> {
    const d = await setRiwaya(riwayaOf(key).key);
    surahNames = d.surahs;
    setRiwayaState(d.key);
    setAyahMenu(null); // a menu opened on the other riwaya's text (RV16 F2)
    exam.current = { key: '', queue: [], n: 0 };
    resetRecited(); // the line under the recitation: nothing of this riwaya finished yet
    return d;
  }

  // A Kufi (Hafs mushaf) number → the same ayah in the current riwaya's counting.
  async function fromHafs(s: number, a: number) {
    const hafsId = (await loadRiwaya('hafs')).toHafs[`${s}:${a}`];
    const cur = session.current ? await loadRiwaya(riwaya) : null;
    if (!hafsId || !cur) return null;
    let best: string | null = null;
    for (const [k, id] of Object.entries(cur.toHafs)) if (id <= hafsId && (!best || id > cur.toHafs[best])) best = k;
    if (!best) return null;
    const [bs, ba] = best.split(':').map(Number);
    return { s: bs, a: ba };
  }

  async function nextExamQuestion(args: { surah?: unknown; juz?: unknown }) {
    const n = (v: unknown, max: number) => (Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= max ? Number(v) : undefined);
    const opts = { surah: n(args.surah, 114), juz: n(args.juz, 30) };
    const key = `${opts.surah ?? ''}|${opts.juz ?? ''}`;
    if (exam.current.key !== key || !exam.current.queue.length) {
      const queue = await generateTestExam({
        questionCount: 10,
        scopeType: opts.surah ? 'surahs' : opts.juz ? 'juz' : 'all',
        selectedSurahs: opts.surah ? [opts.surah] : undefined,
        selectedJuz: opts.juz ? [opts.juz] : undefined,
      });
      exam.current = { key, queue, n: 0 };
    }
    const q = exam.current.queue.shift()!;
    return {
      n: ++exam.current.n,
      title: q.typeName,
      cue: q.cueText,
      question: q.ask, // «typeName — surah, ayah» gave where_is_this its own answer, and juz_start no words
      expected: q.expectedText,
      ayat: q.type === 'where_is_this' ? [] : q.expectedAyatList.map((x) => ({ s: x.s, a: x.a })), // a name is asked: nothing to recite
    };
  }

  function upsertYou(text: string, done: boolean, m?: string, words?: YouWord[]) {
    const ws = words?.length ? words : undefined;
    if (done && ws) markHafs(ws);
    setLines((prev) => {
      const last = prev[prev.length - 1];
      if (last?.who === 'you' && last.live) {
        // a stretch that reads words already written again rewrites them (the word in doubt, the marked letters)
        const rest = done ? rewritten(prev.slice(0, -1), ws) : prev.slice(0, -1);
        const before = rest[rest.length - 1];
        // a stretch read right after another one read right: one running text, as in the mushaf
        if (done && m && before?.who === 'you' && before.m && !before.gone)
          return [...rest.slice(0, -1), { ...before, text: before.text + ' ' + text, m: before.m + ' ' + m, words: before.words && ws ? [...before.words, ...ws] : undefined }];
        return [...rest, { ...last, text, live: !done, m, words: ws }];
      }
      // the stretch's final text arrives after the teacher's reply already closed its line
      // (…or its place was opened after it was written, and it is read there now: the line takes its words, session.firstWordsRead)
      if (done && prev.slice(-3).some((l) => l.who === 'you' && (l.text === text || l.text.endsWith(' ' + text))))
        return ws ? prev.map((l, i) => (i >= prev.length - 3 && l.who === 'you' && l.text === text && !l.words ? { ...l, m, words: ws } : l)) : prev;
      return [...(done ? rewritten(prev, ws) : prev), { id: ++lineId.current, who: 'you' as const, text, live: !done, m, words: ws }];
    });
  }

  /** The page marks the letters read the Hafs way as the conversation does (user 2026-11-09); each word the stretch
   *  reached is rewritten, so a repeat in the riwaya's own form clears its mark. */
  function markHafs(ws: YouWord[]) {
    setHafsWords((prev) => {
      let next: Map<string, HafsMark> | null = null;
      for (const w of ws) {
        if (w.at === undefined || w.at % 1000 === 999) continue; // no place, or the ayah's number
        const key = wordKey(Math.floor(w.at / 1000), w.at % 1000);
        const mark = w.ok && w.d?.length ? { t: w.t, d: w.d } : undefined;
        if (!mark && !prev.has(key)) continue;
        next ??= new Map(prev);
        if (mark) next.set(key, mark);
        else next.delete(key);
      }
      return next ?? prev;
    });
    // ...and a word the stretch reached without following it is written dim in its place, as the conversation writes
    // it, until a repeat follows it (M1 question 4: it left a gap on the hidden page)
    setDoubtWords((prev) => {
      let next: Set<string> | null = null;
      for (const w of ws) {
        if (w.at === undefined || w.at % 1000 === 999) continue;
        const key = wordKey(Math.floor(w.at / 1000), w.at % 1000);
        if (w.ok !== prev.has(key)) continue;
        next ??= new Set(prev);
        if (w.ok) next.delete(key);
        else next.add(key);
      }
      return next ?? prev;
    });
  }

  /** The orb's colour: right and doubt hold until the next stretch, the «أعد» flashes and clears. */
  function onVerdict(v: Verdict) {
    clearTimeout(verdictTimer.current);
    // «doubt» is no verdict on his reading: a word the transcript lost or the tracker did not follow (32% of his lines
    // with mushaf words since 11-20, 187 of 591, a «أعد» after 14 of them; a mistake is the teacher's «أعد», which is 'redo'). Shown as
    // «كلمة لم أتابعها في المصحف» and a cooled ring, it told him of a mistake while he recited right (12-05 02:43, his
    // screen recording; W6 §6). The owner wants no mistake shown: it now shows as a right stretch, on both screens.
    setVerdict(v === 'doubt' ? 'right' : v);
    if (v === 'redo') verdictTimer.current = setTimeout(() => setVerdict(''), 1500);
  }

  function addTeacher(text: string, m?: string) {
    const id = ++lineId.current;
    if (modeRef.current === 'mushaf') setTeacherNow({ id, text: m ?? text });
    setLines((prev) => {
      // close any live line of mine before the teacher speaks
      const closed = prev.map((l) => (l.live ? { ...l, live: false } : l));
      return [...closed, { id, who: 'teacher' as const, text, m }];
    });
    if (isRedo(text)) setTimeout(() => setLines((prev) => withoutMistake(prev, id)), MISTAKE_MS);
  }

  // ── mushaf mode ──
  const keyOf = (w: WordAt) => wordKey(w.id, w.k);

  /** Words recited right are written. The first ones on a page he starts in the middle of bring the page before
   *  them with them: he is past it (the user's recording of the wanted behaviour, 2026-11-03). */
  function onWords(words: WordAt[], undo: boolean) {
    const keys = words.map(keyOf);
    setWritten((prev) => {
      const next = new Set(prev);
      for (const k of keys) undo ? next.delete(k) : next.add(k);
      const p = !undo && keys[0] ? now.current.pageOf?.get(keys[0]) : undefined;
      const list = p ? now.current.wordsOn?.[p - 1] : undefined;
      const at = list ? list.indexOf(keys[0]) : -1;
      if (list && at > 0 && !list.slice(0, at).some((k) => prev.has(k))) list.slice(0, at).forEach((k) => next.add(k));
      return next;
    });
    if (undo) return;
    clearTimeout(freshTimer.current);
    setFresh(new Set(keys));
    freshTimer.current = setTimeout(() => setFresh(new Set()), FRESH_MS);
  }

  function onMiss(at: WordAt | null) {
    clearTimeout(missTimer.current);
    setMiss(at && keyOf(at));
    if (!at) return;
    missTimer.current = setTimeout(() => setMiss(null), MISS_MS);
    setMissed((prev) => new Set(prev).add(keyOf(at)));
  }

  /** The recitation or a recording moved on: the page follows. (The line under the recitation follows his own only:
   *  a recording, or an ayah shown, moves the place too, review N5.) */
  function follow(at: WordAt, notHis = playingNow.current) {
    followForTranslation(at, riwayaRef.current, notHis); // T: the line under what he recites
    const p = now.current.pageOf?.get(keyOf(at));
    if (p) setPage(p);
  }

  function onShow(ayahId: number, recording: boolean) {
    follow({ id: ayahId, k: 0 }, true);
    if (modeRef.current !== 'mushaf') return; // the conversation has its card; the page keeps its state
    if (recording) hiddenBefore.current ??= now.current.hidden;
    setHidden(false);
  }

  function onMushafAudio(label: string | null) {
    playingNow.current = !!label;
    setMushaf(label);
    if (!label && hiddenBefore.current !== null) {
      setHidden(hiddenBefore.current);
      hiddenBefore.current = null;
    }
  }

  /** He turned the pages: once he stays on one, the session opens it (he will recite from there). */
  function onPage(p: number, byUser: boolean) {
    setPage(p);
    clearTimeout(openTimer.current);
    if (!byUser || !layout) return;
    setStartFrom(null); // he turned elsewhere: the ayah chosen before is no longer where he starts
    openTimer.current = setTimeout(() => {
      const id = firstAyahOn(layout, p);
      if (id) session.current?.openAt(id, p);
    }, OPEN_PAGE_MS);
  }

  // ── the page's controls (mushaf/AyahMenu, Commands, SettingsSheet): each goes the way its voice command goes ──
  /** «استمع» / «من هنا» in an ayah's menu. With a session it plays as play_recitation does (the mic and the teacher
   *  know); with none the page plays it itself (mushaf/player.ts: listening needs no key). */
  // (key: the riwaya of the ayah: the page's is Warsh; the talk screen's menu is in the riwaya on the screen, whose own
  // reciters play it: the saved reciter is a Warsh one)
  async function listenFrom(x: CompactAyah, onward: boolean, times: number, key: RiwayaKey = 'warsh'): Promise<string> {
    const d = await loadRiwaya(key);
    const to = onward ? (d.surahs.find((y) => y.no === x.s)?.ayah_count ?? x.a) : x.a;
    if (session.current) return session.current.playAyat(x.s, x.a, to, times);
    return idleAudio().listen(d, x.s, x.a, to, times, key === 'warsh' ? loadOptions().reciter : undefined);
  }

  /** The page's player with no session (mushaf/idleAudio.ts): its label is the screen's «playing», the orb stops it. */
  function idleAudio(): IdleAudio {
    return (idle.current ??= new IdleAudio({
      onError: (text) => setNotice({ id: Date.now(), text }), // a playlist whose every clip failed: said on the page
      onLabel: onMushafAudio,
      onShow: (id) => onShow(id, true),
      onWord: (w) => {
        setPlayWord(w && keyOf(w));
        if (w) follow(w);
      },
    }));
  }

  /** A voice setting changed on the settings sheet: through the session's own set_option path while one runs (which
   *  saves it and tells the teacher), else into the saved options the next session starts with. */
  function changeOption(name: 'reciter' | 'voice' | 'ayat_per_play', value: string) {
    setOpts((o) => ({ ...o, [name]: value }));
    if (session.current) return void session.current.option(name, value, true).catch(() => {});
    store.set(OPTIONS_KEY, JSON.stringify({ ...loadOptions(), [name]: value }));
  }

  /** Where the last session stopped, whenever that was (the index's «حيث وقفتَ»). */
  function lastStop(): { s: number; a: number } | undefined {
    try {
      const p = JSON.parse(store.get(PLACE_KEY) || 'null') as Place | null;
      return p && p.riwaya === 'warsh' && p.s && p.a ? { s: p.s, a: p.a } : undefined;
    } catch {
      return undefined;
    }
  }

  /** A page setting (tone / zoom / repeat) from the voice or the conversation screen's settings: kept on this phone as
   *  the page's own sheet keeps it; the page, when it is on the screen, takes it at once (MushafScreen pageSet). */
  function setPagePref(name: PageSet['name'], value: string) {
    if (name === 'tone') store.set(TONE_KEY, value === 'night' ? null : value);
    else if (name === 'zoom') store.set(ZOOM_KEY, value === 'on' ? '1' : null);
    else store.set(REPEAT_KEY, Number(value) > 1 ? value : null);
    setPageSet({ name, value, id: Date.now() });
  }

  /** «كتابة الحوار» in the settings (it was the talk bar's «الحوار» button until the owner's lean of 2026-12-16):
   *  saved under the same key, so nobody's choice changed. Display only: a running session is not touched. */
  const chooseTalkWriting = (on: boolean) => {
    store.set(QURAN_ONLY_KEY, on ? 'off' : 'on');
    setQuranOnly(!on);
  };

  const stopPlaying = () => (session.current ? session.current.stopMushaf(true) : idle.current?.stop());

  // ── the talk screen's ayah menu (owner's lean 2026-12-16, d-ayah-menu: «مع كل فاصلة يمكن الضغط عليها ويمكن اختيار نفس
  // الخيارات التي الموجودة في وضع المصحف»): every riwaya; outside Warsh the page's own entries are hidden («أقرأ من
  // هنا», «المتشابهات», «علامة», the page number); in Warsh «أقرأ من هنا» and «المتشابهات» go to the page ──
  /** A tap in the writing: one listener for all its numbers (flow.tsx wordSpan), so nothing is added per word. */
  function onWritingTap(e: React.MouseEvent) {
    const b = (e.target as HTMLElement).closest?.('button.ayah-num') as HTMLButtonElement | null;
    if (!b || (praying && active)) return;
    const id = Number(b.dataset.ayah);
    const rect = b.getBoundingClientRect();
    const shown = latinDigits(b.textContent ?? '');
    void loadRiwaya(riwayaRef.current).then((d) => {
      const x = d.quran.find((y) => y.id === id);
      // a number written before a riwaya switch (the conversation's lines keep the old riwaya's numbers): no menu
      // rather than another ayah's
      if (x && String(x.a) === shown) setAyahMenu({ x, rect, d });
    }, () => {});
  }
  const tellTalk = (text: string) => setTalkToast({ id: Date.now(), text });
  /** To the page at this page (Warsh): what the session's place says does not move it (the effect above). */
  function toPage(p: number) {
    setPage(p);
    landing.current = p;
    switchScreen(true, 'button');
  }
  /** «أقرأ من هنا» on the talk screen (Warsh): as on the page, then the page opens there. */
  function readFromTalk(x: CompactAyah, d: RiwayaData) {
    const name = d.surahs.find((y) => y.no === x.s)?.name_ar ?? String(x.s);
    if (session.current) {
      if (!session.current.openAt(x.id, x.p, 'chosen')) return tellTalk(REFUSED_PLACE);
      setNotice({ id: Date.now(), text: `يتابعك شيخك من سورة ${name}، الآية ${x.a}` });
    } else {
      setStartFrom({ ayah: x, page: x.p });
      setNotice({ id: Date.now(), text: `تبدأ جلستك من سورة ${name}، الآية ${x.a}: اضغط الدائرة واقرأ` });
    }
    clearTimeout(openTimer.current);
    toPage(x.p);
  }
  /** A similar ayah picked (Warsh): the page opens on it, pointed for a moment, as when picked on the page. */
  function goSimilar(id: number, d: RiwayaData) {
    const y = d.quran.find((z) => z.id === id);
    if (!y) return;
    setPointAt({ id, n: Date.now() });
    toPage(y.p);
  }
  function bookmarkTalk(x: CompactAyah) {
    const list = parseBookmarks(store.get(BOOKMARKS_KEY));
    const had = list.some((b) => b.id === x.id);
    const next = toggleBookmark(list, x.id, Date.now());
    store.set(BOOKMARKS_KEY, next.length ? JSON.stringify(next) : null); // the page's index reads it when it opens
    tellTalk(had ? 'أُزيلت العلامة' : 'وُضعت العلامة: تجدها في فهرس المصحف');
  }
  function talkAyahMenu() {
    if (!ayahMenu) return null;
    const { x, rect, d } = ayahMenu;
    const warsh = d.key === 'warsh';
    const repeat = repeatOf(store.get(REPEAT_KEY));
    return (
      <AyahMenu
        ayah={x}
        facts={ayahFacts(x, d.surahs, warsh ? d.athman : [], warsh ? x.p : null)}
        anchor={rect}
        bookmarked={warsh && parseBookmarks(store.get(BOOKMARKS_KEY)).some((b) => b.id === x.id)}
        repeat={repeat}
        active={active}
        onClose={() => setAyahMenu(null)}
        onListen={(onward) => void listenFrom(x, onward, onward ? 1 : repeat, d.key).then((why) => why && tellTalk(why), () => tellTalk('تعذّر تشغيل التسجيل.'))}
        onRepeat={() => setPagePref('repeat', String(nextRepeat(repeat)))}
        onReadFrom={warsh ? () => readFromTalk(x, d) : undefined}
        onBookmark={warsh ? () => bookmarkTalk(x) : undefined}
        copyText={ayahCopy(x, d.surahs, warsh ? undefined : riwayaOf(d.key).name)}
        loadSimilar={warsh ? () => loadGroups().then((g) => similarTo(x, d.quran, g)) : undefined}
        surahName={(s) => d.surahs.find((y) => y.no === s)?.name_ar ?? String(s)}
        onGo={(id) => goSimilar(id, d)}
        onTranslate={() => openTranslation(x.id)}
        onTranslationAudio={() =>
          void menuTranslationAudio({
            ayahId: x.id,
            riwaya: d.key,
            chosenKey: trState().lang,
            device: navigator.languages?.length ? navigator.languages : [navigator.language],
            mushaf: d,
            idle: idleAudio(),
            session: session.current,
            openSheet: (id) => openTranslation(id),
          }).then((why) => why && tellTalk(why), () => tellTalk('تعذّر تشغيل الترجمة المسموعة.'))
        }
        praying={praying && active}
      />
    );
  }
  const pageControls: PageControls = {
    options: opts,
    onOption: changeOption,
    ear: earOn,
    onEar: (on) => {
      store.set(EAR_KEY, on ? null : 'off'); // read when a session starts
      setEarOn(on);
    },
    talkWriting: !quranOnly,
    onTalkWriting: chooseTalkWriting,
    onListen: listenFrom,
    onReadFrom: (x, p) => {
      clearTimeout(openTimer.current); // the page he turned to a moment ago is not where he reads from
      if (session.current) return session.current.openAt(x.id, p, 'chosen');
      setStartFrom({ ayah: x, page: p });
      return true;
    },
    onSay: (text) => session.current?.say(text) ?? false,
    lastPlace: lastStop(),
    startFrom: startFrom?.ayah,
    onTranslate: (id) => openTranslation(id),
    // «الترجمة المسموعة»: the recording in the language of the translation he chose (else the device's); no recording
    // in that language, or none chosen: the written translation opens, where he picks one
    // (mushaf/idleAudio.ts: the language, the mushaf in hand, the session's playback or the page's; why it does not
    // play goes to the page's toast, review S6)
    // (with a session, no stopMushaf(true) first: in a lesson that is «he heard enough», review N1; playClips stops
    // what plays itself)
    onTranslationAudio: async (id) => {
      return menuTranslationAudio({
        ayahId: id,
        riwaya: 'warsh',
        chosenKey: trState().lang,
        device: navigator.languages?.length ? navigator.languages : [navigator.language],
        mushaf: await loadRiwaya('warsh'),
        idle: idleAudio(),
        session: session.current,
        openSheet: (x) => openTranslation(x),
      });
    },
    notice,
    pageSet,
  };

  /** The screen: the mushaf page or the conversation (set_option screen, or the buttons). The session is told: its
   *  rules change at once, its prompt at the next handover. The page is Warsh only, so another riwaya is switched
   *  first; by voice the session has done both already. */
  function switchScreen(mushaf: boolean, how: 'voice' | 'button') {
    modeRef.current = mushaf ? 'mushaf' : undefined;
    setMushafMode(mushaf);
    setShowSettings(false); // the talk screen's sheet and ayah menu do not wait for the next visit (RV16 F2)
    setAyahMenu(null);
    if (!mushaf) idle.current?.stop();
    if (how !== 'button') return;
    const s = session.current;
    if (mushaf && riwayaRef.current !== 'warsh') (s ? s.pickRiwaya('warsh') : switchRiwaya('warsh')).catch(() => {});
    s?.setMode(mushaf ? 'mushaf' : undefined, 'button');
  }

  async function start(auto = false) {
    if (!accessKey && !geminiKey) {
      if (!auto) setShowKey(true);
      return;
    }
    autoRun.current.started(auto);
    startedBuild(BUILD); // a session on this build: the next open starts by itself (utils/autoStart.ts)
    setNote('');
    setLines([]);
    setHideText(false);
    setCard(null);
    setPosition('');
    setWritten(new Set());
    setMiss(null);
    setExpect(null);
    setMissed(new Set());
    setFresh(new Set());
    setHafsWords(new Map());
    setDoubtWords(new Set());
    setTeacherNow(null);
    idle.current?.stop(); // a recitation or a translation played with no session: the session has the sound now
    const chosen = mushafMode ? startFrom : null; // «أقرأ من هنا» before the session: it starts there
    setStartFrom(null);
    let s: RecitationSession | null = null;
    // (the session's clock and events start before anything that can fail: a start that fails is kept with why)
    where.current = [];
    const log: string[] = (events.current = []);
    errors.current = 0;
    const at = (startedAt.current = Date.now());
    const onEvent = (what: string) => {
      log.push(`${Math.round((Date.now() - at) / 1000)}s ${what}`);
      if (log.length > 20000) log.splice(0, 1000);
    };
    if (BUILD) onEvent(`build ${BUILD}`);
    onEvent(`env ${envLine(accessKey, geminiKey, isGuest(accessKey), { load: PAGE_LOAD, age: performance.now() })}`);
    if (device.current) onEvent(`device ${device.current}`);
    if (heldForUpdate.current) {
      heldForUpdate.current = false;
      onEvent('auto-start: held (new build), started by his tap');
    }
    try {
      const lacks = unsupported();
      if (lacks) throw new Error(lacks);
      const mushaf = await switchRiwaya(riwaya);
      exam.current = { key: '', queue: [], n: 0 };
      const record = accessKey && !isGuest(accessKey) ? (stream: MediaStream) => recordMic(stream, at, accessKey, onEvent) : undefined;
      // mushaf mode: he recites from the page shown; the last session's place only if it is on it
      const back = lastPlace();
      const backId = back && book ? [...book.quran.values()].find((x) => x.s === back.s && x.a === back.a)?.id : undefined;
      const resume = chosen ? undefined : !mushafMode || (backId && pageOf?.get(wordKey(backId, 0)) === page) ? back : undefined;
      // a setting changed by voice: the screen follows, and a saved one is kept for the next sessions
      const setOption = (name: OptionName, value: string, save: boolean) => {
        // the page's own settings (by voice since V1 #7): kept on this phone as the settings sheet keeps them; the page,
        // when it is on the screen, takes them at once (MushafScreen pageSet)
        if (name === 'tone' || name === 'zoom' || name === 'repeat') return setPagePref(name, value);
        if (name === 'ear') {
          store.set(EAR_KEY, value === 'on' ? null : 'off'); // read when a session starts
          setEarOn(value === 'on');
          return;
        }
        if (name === 'text') (modeRef.current === 'mushaf' ? setHidden : setHideText)(value === 'hidden');
        if (name === 'screen') switchScreen(value === 'mushaf', 'voice');
        else if (name !== 'text') setOpts((o) => ({ ...o, [name]: value })); // the settings sheet shows what holds now
        if (save) store.set(OPTIONS_KEY, JSON.stringify({ ...loadOptions(), [name]: value }));
      };
      const ear = store.get(EAR_KEY) === 'off' ? undefined : new LiveEar(getEarToken, onEvent);
      s = new RecitationSession(
        { getToken, getListenToken, mushaf, switchRiwaya, fromHafs, pastSessions: () => pastSessionsText(loadHistory().filter((p) => p.at !== startedAt.current), historyOpts(mushaf), lastPlace(Infinity)), today: () => todayText(loadHistory().filter((p) => p.at !== startedAt.current), historyOpts(mushaf), Date.now()), tafsir, library, nextExamQuestion, resume, saved: lastPlace(Infinity), record, mode: modeRef.current, options: loadOptions(), setOption, ear },
        {
          onState: (st, detail) => {
            if (session.current !== s) return; // replaced by a newer start(), or already stopped
            if (st === 'closed' && detail) {
              // the session ended itself (idle, quota, connection): save it like «إنهاء», with why (11-10 12:41 ended
              // with no event saying so)
              onEvent('ended: ' + detail);
              setNote(detail);
              stop();
              return;
            }
            setState(st);
          },
          onYou: upsertYou,
          onTeacher: addTeacher,
          onSpeaking: setSpeaking,
          onLevel: (lvl) => orb.current?.style.setProperty('--level', String(Math.min(1, lvl * 12))),
          onLink: setLink,
          onVerdict,
          onHeard: () => setHeard((n) => n + 1),
          onPosition: setPosition,
          onCard: setCard,
          onPrayer: (on) => {
            setPraying(on);
            setVeil(true);
            if (on) {
              closeTranslation(); // nothing of the translations stays open under the veil (review M1)
              setShowSettings(false); // nor the settings (a modal sheet is drawn over the veil)
              setAyahMenu(null); // nor the talk screen's ayah menu
            }
          },
          onMushafAudio,
          onEvent,
          // a short line for the screen he is on (HIDDEN_LOST_LINE on his return to the app)
          onNotice: (text) => (modeRef.current === 'mushaf' ? setNotice({ id: Date.now(), text }) : tellTalk(text)),
          // the page (mushaf mode) is kept in both modes, so that a switch to it shows what was recited
          onWords,
          onMiss,
          onExpected: (w: WordAt | null) => setExpect(w && keyOf(w)),
          onPlace: follow,
          onShow,
          onPlayWord: (w: WordAt | null) => setPlayWord(w && keyOf(w)),
          onReciting: (w) => {
            where.current = [...where.current.filter((x) => x.s !== w.s), w];
          },
        },
      );
      session.current?.stop(); // two quick taps: only the newest session lives
      session.current = s;
      const first = chosen?.ayah.id ?? (mushafMode && !resume && layout ? firstAyahOn(layout, page) : undefined);
      if (first) s.openAt(first, chosen?.page ?? page, chosen ? 'chosen' : 'remembered');
      await s.start();
    } catch (err) {
      // only this call's session: a newer start() may own session.current, or «إنهاء» already ended this one
      const mine = session.current === s && startedAt.current === at;
      s?.stop();
      if (!mine) return;
      session.current = null;
      setState('idle');
      const msg = err instanceof Error ? err.message : String(err);
      // A start that failed is kept with what it logged, on the owner's server: a session on an old phone left no trace
      // at all on 2026-11-10, and whatever stopped it was only ever on that screen.
      onEvent(`start failed: ${msg.slice(0, 300)}`);
      save(running(), [], true);
      startedAt.current = 0;
      if (auto) setNote('');
      else setNote(/Permission|NotAllowed/i.test(msg) ? 'اسمح للتطبيق باستعمال الميكروفون ثم أعد المحاولة' : msg);
    }
  }

  function lastPlace(maxMs = RESUME_MS): (Place & { ago: number }) | undefined {
    try {
      const p = JSON.parse(store.get(PLACE_KEY) || 'null') as (Place & { at: number }) | null;
      const ago = p ? Date.now() - p.at : Infinity;
      return p && ago >= 0 && ago < maxMs ? { ...p, ago: Math.round(ago / 60000) } : undefined;
    } catch {
      return undefined;
    }
  }

  // end: when the session really ended, if not at the save (a session that ended itself on a page put away: endedAt)
  type Run = { at: number; riwaya: RiwayaKey; where: { s: number; a: number }[]; events: string[]; end?: number };
  const running = (): Run => ({ at: startedAt.current, riwaya: riwayaRef.current, where: where.current, events: events.current });

  /** Saves the session so far under its start time: each save replaces the one before, on this phone and the server. */
  function save(run: Run, rows: Line[], final = false) {
    const kept = rows.filter((l) => l.text.trim()).map(({ who, text, m, words }) => ({ who, text, ...(m && { m }), ...(words && { words }) }));
    if (!run.at || !worthSaving(kept.length, run.events, !!accessKey, Date.now() - run.at)) return;
    const sig = `${run.at}|${kept.length}|${kept.length ? kept[kept.length - 1].text.length : 0}|${run.events.length}|${run.where.length}|${run.riwaya}`;
    if (sig === savedSig.current && !final) return; // the last save is sent anyway: one before it may yet fail
    savedSig.current = sig;
    const session: Past = { at: run.at, end: run.end ?? Date.now(), riwaya: run.riwaya, where: run.where, lines: kept, events: run.events };
    if (kept.length) {
      // the phone keeps a short copy (no events) for past_sessions and the list; a session with no line is not in it
      // (with the runs of ayat read, from all its lines: «ماذا قرأتُ اليوم؟» after a long session, utils/history.ts)
      const next = [{ ...session, lines: kept.slice(-KEPT_LINES), events: undefined, read: readRuns(kept), redos: redoCount(kept) }, ...loadHistory().filter((p) => p.at !== run.at)].slice(0, 30);
      store.set(HISTORY_KEY, JSON.stringify(next));
      setHistory(next);
    }
    // the whole session to the server (owner only: a reciter with their own key keeps them on this device).
    // Gzipped (the transcript and events shrink several times over), so that even a long session fits a keepalive
    // request, the kind that outlives the page when the app is swiped away; a bigger one goes as a plain request, and
    // if the page dies first the save of a minute ago is what stays.
    if (!accessKey) return;
    const key = accessKey;
    const failed = () => {
      if (savedSig.current === sig) savedSig.current = ''; // try again at the next save
    };
    // (utils/saving.ts: the last save of a session, or one made as the app is hidden, is kept on the phone until the
    // server has it and tried again if it fails; a copy still there at the next launch is sent then)
    const json = JSON.stringify({ ...session, ua: navigator.userAgent, ...(device.current && { device: device.current }), ...(modeRef.current && { mode: modeRef.current }) });
    sender
      .send(run.at, session.end ?? Date.now(), json, key, {
        last: final || document.visibilityState === 'hidden',
        // the key kept on this device is not (or no longer) the server's: nothing of this session is saved there, and
        // nothing said so (such a session runs on a Gemini key kept beside it)
        onRefused: () => {
          if (refused.current) return;
          refused.current = true;
          setNote(REFUSED_NOTE);
        },
      })
      .then((ok) => ok || failed(), failed);
  }

  function stop() {
    if (startedAt.current) {
      const run = { ...running(), end: session.current?.endedAt() }; // taken now: a new start() replaces these
      setLines((prev) => (save(run, prev, true), prev));
    }
    // where he READ last (stopPlace): a session that only opened a page (a misheard phrase, a request) keeps the place
    // kept before it; an exam leaves nothing to go on from (S3 point 4: 12-10 23:02, 12-13 13:44)
    const place = session.current?.stopPlace();
    if (session.current && place !== undefined) store.set(PLACE_KEY, place ? JSON.stringify({ ...place, at: Date.now() }) : null);
    session.current?.stop();
    session.current = null;
    startedAt.current = 0;
    setState('idle');
    setSpeaking(false);
    setLink('quiet');
    setVerdict('');
    setPraying(false);
    onMushafAudio(null);
    setPlayWord(null);
    setLines((prev) => prev.map((l) => ({ ...l, live: false })));
  }
  latest.current = { start: (auto?: boolean) => void start(auto), stop };

  const r = riwayaOf(riwaya);
  // «صوتك يصلني» alone only once his place is known (a place opened, found or resumed: `position`): until then the app
  // hears him and follows nothing yet, and the line says so (12-05 03:54: «appears ready when not really ready»)
  const status =
    state === 'connecting' ? 'جارٍ الاتصال…'
    : state === 'reconnecting' ? 'لحظة، أستأنف الجلسة…'
    : state === 'lost' ? LOST_STATUS
    : state === 'listening' ? (mushaf ? `يُتلى: ${mushaf} — المس للإيقاف` : link === 'stalled' ? 'الشبكة بطيئة، صوتك لم يصل بعد' : speaking ? 'الشيخ يتكلّم' : praying ? 'معك في صلاتك' : link === 'unheard' ? 'لا تصلني كلماتك: قرّب الهاتف أو ارفع صوتك' : link === 'sending' ? (mushafMode || position ? 'صوتك يصلني' : 'صوتك يصلني · لم أحدّد موضعك بعد') : 'أستمع إليك')
    : 'اضغط وتكلّم';

  // while the connection is lost the screen says so in full (the status line is one short line, cut on the mushaf screen)
  const shownNote = state === 'lost' ? LOST_NOTE : note;
  const busy = state === 'connecting' || state === 'reconnecting' || state === 'lost';

  if (mushafMode) {
    const marks: MushafMarks = { on: written, fresh, missed, miss, expect, play: playWord, hafs: hafsWords, doubt: quranOnly ? EMPTY_SET : doubtWords };
    return (
      <>
      <TranslationRoot riwaya="warsh" praying={praying && active} noLine />
      <MushafScreen
        layout={layout}
        book={book}
        pageOf={pageOf}
        controls={pageControls}
        playing={mushaf}
        page={page}
        onPage={onPage}
        hidden={hidden}
        onHidden={setHidden}
        marks={marks}
        status={status}
        position={position}
        note={shownNote}
        active={active}
        busy={busy}
        lost={state === 'lost'}
        speaking={speaking || !!mushaf}
        link={state === 'listening' ? link : 'quiet'}
        heard={heard}
        praying={praying && active}
        veil={veil}
        onVeil={() => setVeil(false)}
        orbRef={orb}
        onOrb={mushaf ? stopPlaying : active ? stop : () => start()}
        orbLabel={mushaf ? 'إيقاف التلاوة' : active ? 'إنهاء الجلسة' : 'ابدأ'}
        onStop={stop}
        verdict={state === 'listening' ? verdict : ''}
        onTalk={() => switchScreen(false, 'button')}
        card={card}
        onCard={() => setCard(null)}
        teacher={teacherNow}
        needsKey={!accessKey && !geminiKey}
        history={history}
        geminiKey={geminiKey}
        localOnly={geminiKey && !accessKey ? LOCAL_ONLY : ''}
        onKey={() => setShowKey(true)}
        sheets={
          showKey && (
            <KeySheet
              current={geminiKey}
              onSave={(k) => {
                saveGeminiKey(k);
                setGeminiKey(k);
                setShowKey(false);
              }}
              onClose={() => setShowKey(false)}
            />
          )
        }
        renderHistory={(onClose) => <History items={history} onClose={onClose} />}
        renderTalk={(onClose) => <Talk lines={lines} position={position} onClose={onClose} />}
        pointAt={pointAt}
        onPointed={() => setPointAt(null)}
      />
      </>
    );
  }

  return (
    <div className="app">
      <header className="top">
        <h1 className="brand">المُسَمِّع</h1>
        <span className="top-tools">
          {/* the settings, as on the page («المزيد» → «الإعدادات»): «كتابة الحوار» lives there since the owner's lean of
              2026-12-16 (a-writing: out of the bar, out of reach of a stray thumb) */}
          <button className="mode-btn" onClick={() => setShowSettings(true)} aria-label="الإعدادات" title="الإعدادات">
            <Settings size={20} />
          </button>
          <button className="mode-btn" onClick={() => switchScreen(true, 'button')} aria-label="وضع المصحف: صفحة المصحف بدل الكلام" title="المصحف">
            <BookOpen size={20} />
          </button>
          <button
            className="riwaya"
            onClick={() => {
              session.current?.hold(true);
              setShowRiwayat(true);
            }}
            aria-label={`الرواية: ${r.name}، اضغط للتغيير`}
          >
            <span className="ink" aria-hidden="true" />
            <span className="riwaya-name">{r.short}</span>
          </button>
        </span>
      </header>

      <main className={`stage ${lines.length || card ? 'has-content' : ''}`}>
        <button
          ref={orb}
          className={`orb ${active ? 'on' : ''} ${speaking || mushaf ? 'speaking' : ''} ${busy ? 'busy' : ''} ${state === 'lost' ? 'lost' : ''} ${state === 'listening' && verdict ? verdict : ''} ${state === 'listening' && link !== 'quiet' ? link : ''}`}
          onClick={mushaf ? stopPlaying : active ? stop : () => start()}
          aria-label={mushaf ? 'إيقاف التلاوة' : active ? 'إنهاء الجلسة' : 'ابدأ'}
        >
          <span className="halo" aria-hidden="true" />
          {heard > 0 && <span key={heard} className="ripple" aria-hidden="true" />}
          <span className="dot" aria-hidden="true" />
        </button>
        <p className={`status ${state === 'lost' ? 'lost' : ''}`}>{status}</p>
        {(position || (praying && active)) && (
          <p className="where">
            {praying && active && <span className="prayer">في الصلاة</span>}
            {position}
          </p>
        )}
        {shownNote && <p className="note" role={state === 'lost' ? 'alert' : undefined}>{shownNote}</p>}

        {card && (
          <button className="card" onClick={() => setCard(null)} aria-label="إخفاء">
            <span className="card-title">{card.title}</span>
            <span className="quran">{card.text}</span>
          </button>
        )}
        {card?.id && <button className="link" onClick={() => openTranslation(card.id!)}>الترجمة</button>}

        {lines.length > 0 && hideText ? (
          <p className="faint hidden-note">الكتابة مخفية في هذه الجلسة</p>
        ) : lines.length > 0 ? (
          <div className="captions" ref={captions} aria-live="polite" onClick={onWritingTap}>
            {quranOnly ? quranFlow(lines, loadedQuran(riwaya)) : captionRows(lines)}
          </div>
        ) : (
          !active && (
            <div className="hints">
              {!accessKey && !geminiKey && (
                <>
                  <p>ليسمعك شيخك يحتاج المُسَمِّع مفتاح Gemini، وهو مجاني من Google.</p>
                  <button className="key-start" onClick={() => setShowKey(true)}>أدخل مفتاحك</button>
                </>
              )}
              <p>قل ما ستقرأ ثم اقرأ، واسأل شيخك عن الخطأ أو المعنى أو القراءات، أو قل «اختبرني».</p>
              <p className="faint">وللصلاة: اضغط ثم كبّر واقرأ؛ يعرف شيخك أنك تصلّي ويفتح عليك إذا نسيت. اترك الشاشة مفتوحة، فهي تُظلم وحدها.</p>
              <p className="faint">وصفحة المصحف بدل هذه الشاشة: قل «افتح المصحف» أو اضغط زرّ المصحف أعلاه.</p>
              <p className="faint">وفي الكتابة: اضغط رقم الآية لقائمتها (استمع، الترجمة، نسخ…).</p>
              <button className="link" onClick={() => openTranslation(1)}>ترجمة المعاني بلغات أخرى</button>
              <span className="hint-links">
                <button className="link" onClick={() => setShowSay(true)}>ماذا أستطيع أن أقول؟</button>
                <a className="link" href="/guide">دليل البدء</a>
              </span>
              {history.length > 0 && (
                <button className="link" onClick={() => setShowHistory(true)}>الجلسات السابقة ({history.length})</button>
              )}
              {geminiKey && <button className="link" onClick={() => setShowKey(true)}>مفتاح Gemini</button>}
              {geminiKey && !accessKey && <p className="faint">{LOCAL_ONLY}</p>}
            </div>
          )
        )}
        {active && !hideText && <TranslationLine riwaya={riwaya} praying={praying} />}
      </main>
      <TranslationRoot riwaya={riwaya} praying={praying && active} />

      {active && (
        <footer className="bottom">
          <button className="small" onClick={() => setTextSize((x) => TEXT_SIZES[Math.max(0, TEXT_SIZES.indexOf(x) - 1)])} aria-label="تصغير الخط" disabled={textSize === TEXT_SIZES[0]}>
            أ−
          </button>
          <button className="small" onClick={() => setHideText((h) => !h)}>{twoWay(hideText, 'إظهار الكتابة', 'إخفاء الكتابة')}</button>
          {/* («الحوار / القرآن وحده» left the bar for the settings' «كتابة الحوار», the header's gear: owner's lean
              2026-12-16, a-writing; the bar keeps fixed places, 12-05 03:31 recording) */}
          <button className="small" onClick={() => setTextSize((x) => TEXT_SIZES[Math.min(TEXT_SIZES.length - 1, TEXT_SIZES.indexOf(x) + 1)])} aria-label="تكبير الخط" disabled={textSize === TEXT_SIZES[TEXT_SIZES.length - 1]}>
            أ+
          </button>
          <button className="end" onClick={stop}>إنهاء</button>
        </footer>
      )}

      {praying && active && veil && (
        <button className={`veil ${state === 'lost' ? 'lost' : ''}`} onClick={() => setVeil(false)} aria-label="إظهار الشاشة">
          <span>{state === 'lost' ? 'في الصلاة · انقطع الاتصال' : 'في الصلاة'}</span>
        </button>
      )}

      {talkAyahMenu()}
      {talkToast && (
        <p key={talkToast.id} className="talk-toast" role="status">
          {talkToast.text}
        </p>
      )}
      {showHistory && <History items={history} onClose={() => setShowHistory(false)} />}
      {showSettings && (
        <SettingsSheet
          talk
          talkWriting={!quranOnly}
          onTalkWriting={chooseTalkWriting}
          options={opts}
          onOption={changeOption}
          ear={earOn}
          onEar={pageControls.onEar}
          repeat={repeatOf(store.get(REPEAT_KEY))}
          onRepeat={(n) => setPagePref('repeat', String(n))}
          zoom={store.get(ZOOM_KEY) === '1'}
          onZoom={(on) => setPagePref('zoom', on ? 'on' : 'off')}
          tone={toneOf(store.get(TONE_KEY))}
          onTone={(t) => setPagePref('tone', t)}
          hidden={hidden}
          onHidden={setHidden}
          active={active}
          onClose={() => setShowSettings(false)}
        />
      )}
      {showSay && <Commands mode={undefined} active={active && !praying} onSay={(text) => session.current?.say(text) ?? false} onClose={() => setShowSay(false)} />}
      {showKey && (
        <KeySheet
          current={geminiKey}
          onSave={(k) => {
            saveGeminiKey(k);
            setGeminiKey(k);
            setShowKey(false);
          }}
          onClose={() => setShowKey(false)}
        />
      )}
      {showRiwayat && (
        <RiwayaSheet
          current={riwaya}
          onPick={(k) => {
            const s = session.current;
            if (s && k !== riwaya) s.pickRiwaya(k).catch(() => {});
            else setRiwayaState(k);
            s?.hold(false);
            setShowRiwayat(false);
          }}
          onClose={() => {
            session.current?.hold(false);
            setShowRiwayat(false);
          }}
        />
      )}
    </div>
  );
};

const RiwayaSheet: React.FC<{ current: RiwayaKey; onPick: (k: RiwayaKey) => void; onClose: () => void }> = ({ current, onPick, onClose }) => {
  useEffect(() => {
    Object.keys(RIWAYAT).forEach((k) => useMushafFont(k as RiwayaKey));
    useMushafFont(current);
  }, [current]);
  return (
    <div className="sheet" role="dialog" aria-label="اختر الرواية">
      <div className="sheet-head">
        <span>الرواية</span>
        <button className="link" onClick={onClose}>إغلاق</button>
      </div>
      <div className="sheet-body riwayat">
        {Object.values(RIWAYAT).map((x) => (
          <button key={x.key} className={`riwaya-row ${x.key === current ? 'current' : ''}`} style={{ '--row-ink': x.color } as React.CSSProperties} onClick={() => onPick(x.key)}>
            <span className="ink" aria-hidden="true" />
            <span className="riwaya-row-text">
              <span className="riwaya-row-name">{x.name}</span>
              <span className="riwaya-row-count">{x.count}</span>
            </span>
            <span className="riwaya-row-sample" style={{ fontFamily: `'Mushaf-${x.key}', serif` }}>{x.sample}</span>
          </button>
        ))}
        <p className="faint">ويمكنك أن تطلبها من شيخك بصوتك في أثناء الجلسة: «سأقرأ برواية قالون»، فينتقل إليها دون أن يسألك.</p>
      </div>
    </div>
  );
};

/** The mushaf screen's «المحادثة»: this session written as the conversation screen writes it (the page shows only
 *  the teacher's last remark, for a while). */
const Talk: React.FC<{ lines: Line[]; position: string; onClose: () => void }> = ({ lines, position, onClose }) => {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.scrollTo({ top: box.current.scrollHeight });
  }, [lines]);
  return (
    <div className="sheet" role="dialog" aria-label="المحادثة">
      <div className="sheet-head">
        <span>المحادثة</span>
        <button className="link" onClick={onClose}>إغلاق</button>
      </div>
      {position && <p className="faint talk-where">{position}</p>}
      {lines.length ? (
        <div className="captions talk" ref={box} aria-live="polite">
          {captionRows(lines)}
        </div>
      ) : (
        <p className="faint">لم يُكتب شيء في هذه الجلسة بعد.</p>
      )}
    </div>
  );
};

const History: React.FC<{ items: Past[]; onClose: () => void }> = ({ items, onClose }) => (
  <div className="sheet" role="dialog" aria-label="الجلسات السابقة">
    <div className="sheet-head">
      <span>الجلسات السابقة</span>
      <button className="link" onClick={onClose}>إغلاق</button>
    </div>
    <div className="sheet-body">
      {items.map((p) => (
        <details key={p.at}>
          <summary>
            {new Date(p.at).toLocaleString('ar-MA-u-nu-latn', { dateStyle: 'medium', timeStyle: 'short' })}
            {p.riwaya && <span className="past-riwaya" style={{ color: riwayaOf(p.riwaya).color }}> · {riwayaOf(p.riwaya).short}</span>}
          </summary>
          {p.lines.map((l, i) => (
            <p key={i} className={`line ${l.who} ${l.m ? 'mtext' : ''}`}>{l.m ?? l.text}</p>
          ))}
        </details>
      ))}
    </div>
  </div>
);
