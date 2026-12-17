// Client-side turn segmentation for recitation.
// Gemini's automatic VAD does not treat melodic tartil as speech (it drops most of it), so the
// app keeps a manual activity open and closes it at the reciter's own pauses (waqf / breath),
// which makes the model judge each stretch right away. Pure (no DOM): 16 kHz Int16 frames in.

export interface PauseOptions {
  pauseMs: number; // silence that ends a stretch (waqf)
  maxStretchMs: number; // long continuous recitation: cut at the next short dip after this
  dipMs: number;
}

// Reciting: cut fast so «أعد» never comes late and his words are written soon after he says them (they only come back
// at a cut). Talking: people pause mid-sentence, so wait longer. Frames are 100 ms: a dip under 200 ms is one quiet
// frame, which can fall inside a word.
export const DEFAULT_PAUSES: PauseOptions = { pauseMs: 300, maxStretchMs: 1500, dipMs: 180 };
export const TALK_PAUSES: PauseOptions = { pauseMs: 1300, maxStretchMs: 20000, dipMs: 500 };

// The line between his voice and everything else, tied to his own measured level (owner 2026-12-05: «the app gets
// influenced with the surrounding noise too much»). Measured on his 47 recorded sessions of 11-22 → 12-05 against the
// speech really in each recording (Silero + two Whisper models; archive/campaign-2026-12-05/W2.md, and
// scripts/live-harness/noise_check.ts for the segmenter alone over a recording):
// - With the fixed lines (0.012, and 2.5 × a floor that every loud frame raises, his own too) a quarter of the cuts
//   fell inside his speech: a quiet voice (12-05, level 0.02–0.03) has its soft consonants under 0.012 («يشـ|ـهدون»
//   cut in two at 03:21, the model said «أعِد» on the half word), and after a loud passage the line stood at half his
//   level, so the soft end of a phrase read as silence and its cut waited for a noise in the room.
// - 79 of 1409 cuts closed a stretch with no speech in it at all (knocks, the phone handled, sounds and voices far
//   from the mic): each a turn of noise for the model to answer.
// `on: false` is the segmenter as it was (the same cuts on every recording, frame for frame).
// ON since 12-15 (P1, archive/campaign-2026-12-15/P1.md; X6.md): 104 clean live pairs on 19 of his clips (X6, 12-06),
// old (off) against new (on, with session.ts thinFath, which asks the second ear before a fath from a thin stretch):
// false «أعد» 40 → 24, the same slip caught no later (paired, slip end → «أعد»: median -0.01 s, later 3 / earlier 4),
// lost lines 80 → 52, cuts inside his speech 34 % → 25 %, no fath played wrongly in either arm. Earlier (W2, 20 runs on
// his four quiet clips of 12-05) twice a short quiet stretch cut on its own was written «افتح سورة» and the fath played
// over him: thinFath is what stops that. `on: false` is the way back.
// OFF again 12-15 before the deploy (L1, archive/campaign-2026-12-15/L1-live.md): his real «افتح» of 11-26 23:30 (p20/q20)
// has one loud 100 ms frame between quiet ones (0.07 0.30 0.03 0.50 0.05 1.97 0.12 of his level); the loud-frames-in-a-row
// rule took it for a knock, no cut came after 21.3 s and the fath was never asked (0 of 4 live runs, deployed 3 of 3).
// A lost «افتح» costs more than the false «أعد» it saves; to turn it on again, that rule must let such a word through.
// 12-16 (LINE16, archive/campaign-2026-12-16/W-LINE16.md): `onsetMs` below lets that word through (it was lost because
// its first loud frame, under `k` of his level, was no voice of his: 200 ms of voice left, 300 make a stretch). Over
// the 17 «افتح» the app obeyed in his 47 recorded sessions, each cut at 16 frame phases: off 267 of 272 cut, the rule
// of 12-15 234, now 263 (the 9 left are one request at 0.4 of his level, cut ≤ 0.6 s later in every build).
// 12-17 (NOISE17, archive/campaign-2026-12-17/W-NOISE17.md): still OFF. On against off, live, on the deployed build
// (NOISE by the harness env): it removed no false «أعِد» on his ordinary recitation (his 18 slip clips: 5 played with
// it on, 2 off; his session of 11-09 23:10: the same four) and caught 10 of his 17 slips against 14 on one pass. In
// salat it took away the false fath inside the Fatiha of his quiet Fajr of 12-07 (0 of 4 runs against 3 of 3) and
// gave one after the Fatiha's last words on 11-10 (4 of 5 runs against 0 of 4). His «افتح» of 11-27 20:57 came no
// later (the right words within 2 s in 16 of 20 runs against 12 of 20). What would turn it on is in that report.
export const NOISE = {
  on: false,
  // His own level: a slow log-average of the loud frames from the third in a row on (a knock teaches nothing), about
  // 5 s of voice; known after `warm` such frames (1.5 s). Until then every line is the old one.
  alpha: 0.02,
  warm: 15,
  // A quiet voice: the 0.012 line comes down to `kq` of his level, never under `lo` (his rooms' own level is under
  // 0.002 with the browser's noise suppression). A level of 0.048 or more: 0.012 as before.
  kq: 0.25,
  lo: 0.004,
  // In recitation, with a quiet voice (the line under 0.012), a stretch is cut at a full pause only, never at the
  // short dip: the 200 ms gaps the phone's noise suppression leaves between his quiet words are not pauses. Off: it
  // trades speed (in his 16 quiet sessions a word waits 2.31 s for its cut instead of 2.01 s) for whole words (104
  // cuts inside his speech instead of 156; 249 before this file's change). The owner's call, see W2.md.
  quietPause: false,
  // The room's line (2.5 × the floor) is not allowed over `kf` of his level, unless the room really is that loud now
  // (2.5 × the quietest frame of the last 3 s).
  kf: 0.25,
  // A far voice: a loud frame under `k` of his level (never asked for more than `cap`) still keeps a stretch open, as
  // any sound did, but is not «voice worth judging» unless his own voice was heard within `hangMs` before it (the
  // fading end of his phrase is his). So a far voice, a TV or a rustle in his silence closes no stretch of its own.
  k: 0.4,
  cap: 0.06,
  hangMs: 1500,
  // Lone loud frames this far apart (knocks) do not add up to «voice worth judging».
  sparseMs: 1000,
  // The soft start of his word: loud frames under `k` of his level, with no voice of his before them, are his when the
  // same sound (no more than `onsetMs` of them, and of quiet inside it) then rises over `k`. His «افتح» of 11-26 23:30, as the
  // phone's noise suppression left it, is three loud frames with a quiet one between each, at 0.30, 0.50 and 1.97 of
  // his level: the first was no voice of his, 200 ms were left where 300 make a stretch, no cut came and the fath was
  // never asked (L1, 12-15; the same for his «افتح» of 11-27 20:48 at 525 s and of 11-23 07:47 at 477 s). A far
  // voice or a rustle that never rises over `k` is still nothing. 0: such frames never count (the rule of 12-15).
  onsetMs: 300,
  // After a cut made at a short dip (a long stretch), voice that is back within `joinMs` of his last sound is the rest
  // of the same phrase: `tailMs` of it is enough to be cut at his pause (300 ms were asked, so a last syllable or two
  // stayed uncut until his next phrase, or until a noise in the room added the missing 100 ms).
  joinMs: 400,
  tailMs: 200,
};

export class PauseSegmenter {
  private floor = 0.004; // adaptive noise floor (RMS, 0..1)
  silentMs = 0; // silence since the last voiced frame
  private voicedMs = 0; // voiced time inside the current stretch
  private stretchMs = 0;
  level = 0; // last frame RMS, for the UI meter
  speaking = false;
  talking = false; // set by the session: the current speech is conversation, not recitation
  talkMaxMs = 0; // set by the session: a shorter talk stretch while nothing has been heard yet (0: the talk options')
  talkVoiceMs = 0; // set by the session (SPEED.earlyCut): a talk stretch with this much voice is cut at a recitation pause (0: never)
  private own = 0; // his own level: the log of the slow average RMS of his voice (NOISE), over `ownN` frames
  private ownN = 0;
  private run = 0; // loud frames in a row
  private best = 0; // the longest such run among the frames counted in voicedMs
  private sinceOwn = 0; // ms since the last frame at his own level
  private soft = 0; // ms of loud frames under the gate, not counted: his word may be starting (NOISE.onsetMs)
  private need = 300; // ms of voice that make this stretch worth judging
  private dipped = false; // the last cut was made at a short dip, and no voice has come since
  private recent = new Float32Array(30).fill(1); // the RMS of the last 3 s of frames
  private at = 0;

  constructor(private opts: PauseOptions = DEFAULT_PAUSES, private talkOpts: PauseOptions = TALK_PAUSES) {}

  /** Feed one chunk; returns true when the current stretch should be closed (activityEnd → activityStart).
   *  `deaf`: the teacher's long answer is playing, so what the mic hears is its echo (not voice, not the floor). */
  feed(pcm: Int16Array, sampleRate = 16000, deaf = false): boolean {
    let sum = 0;
    for (let i = 0; i < pcm.length; i++) sum += (pcm[i] / 32768) ** 2;
    const rms = Math.sqrt(sum / Math.max(1, pcm.length));
    const ms = (pcm.length / sampleRate) * 1000;
    this.level = rms;

    // Noise floor: follows quiet frames quickly, loud frames very slowly.
    if (!deaf) {
      this.floor = rms < this.floor ? this.floor * 0.9 + rms * 0.1 : this.floor * 0.998 + rms * 0.002;
      this.recent[this.at++ % this.recent.length] = rms;
    }
    const voiced = !deaf && rms > Math.max(this.line, this.roomLine);
    this.speaking = voiced;

    this.stretchMs += ms;
    if (voiced) {
      // his voice goes on right after a cut made at a short dip: what is left of his phrase is worth judging even
      // when it is one syllable (it waited for his next phrase, or for a noise in the room)
      if (this.dipped) this.need = NOISE.on && this.silentMs <= NOISE.joinMs ? NOISE.tailMs : 300;
      this.dipped = false;
      if (++this.run >= 3) {
        const a = Math.max(NOISE.alpha, 1 / ++this.ownN);
        this.own = this.own * (1 - a) + Math.log(rms) * a;
      }
      if (rms > this.gate) this.sinceOwn = 0;
      else this.sinceOwn += ms;
      if (this.sinceOwn <= NOISE.hangMs) {
        this.voicedMs += ms;
        this.best = Math.max(this.best, this.run);
        // the sound has risen to his level: its soft start was his word's (a longer one under his level is a far voice
        // that his level, which follows any lasting sound, has come down to: counted from here on, as before)
        if (this.soft <= NOISE.onsetMs) this.voicedMs += this.soft;
        this.soft = 0;
      } else if (NOISE.onsetMs > 0) this.soft += ms;
      this.silentMs = 0;
      return false;
    }
    this.run = 0;
    this.sinceOwn += ms;
    this.silentMs += ms;
    if (this.silentMs > NOISE.onsetMs) this.soft = 0;
    if (this.voicedMs < this.need) {
      // nothing worth judging yet; and lone loud frames a second apart are knocks, not one voice
      if (NOISE.on && this.voicedMs && this.best < 2 && this.silentMs >= NOISE.sparseMs) this.voicedMs = 0;
      return false;
    }
    const o = this.talking ? (this.talkMaxMs ? { ...this.talkOpts, maxStretchMs: this.talkMaxMs } : this.talkOpts) : this.opts;
    let limit = this.stretchMs > o.maxStretchMs && !(NOISE.quietPause && !this.talking && this.line < 0.012) ? o.dipMs : o.pauseMs;
    // (talkVoiceMs: before he is placed, a stretch that already holds that much of his voice is recitation more likely
    // than a request: its first breath of a recitation pause ends it, as it would once placed)
    if (this.talking && this.talkVoiceMs && this.voicedMs >= this.talkVoiceMs) limit = Math.min(limit, this.opts.pauseMs);
    if (this.silentMs >= limit) {
      this.dipped = limit < o.pauseMs;
      this.need = 300;
      this.voicedMs = 0;
      this.best = 0;
      this.soft = 0;
      this.stretchMs = 0;
      return true;
    }
    return false;
  }

  /** The adaptive noise floor (RMS), read-only: the session's salat lapse tells his murmur from the room's quiet by it. */
  get noiseFloor(): number {
    return this.floor;
  }

  /** His own level (RMS); 0 until it is known. Measured with NOISE off too (the session's «mic max» event names it). */
  get ownLevel(): number {
    return this.ownN >= NOISE.warm ? Math.exp(this.own) : 0;
  }

  /** The line between voice and silence: 0.012, lower for a quiet voice (NOISE.kq). */
  get line(): number {
    const own = NOISE.on && NOISE.kq > 0 ? this.ownLevel : 0;
    return own ? Math.min(0.012, Math.max(NOISE.lo, own * NOISE.kq)) : 0.012;
  }

  /** The room's line: 2.5 × the floor, held under a share of his own level (NOISE.kf). */
  get roomLine(): number {
    const room = this.floor * 2.5;
    const own = NOISE.on && NOISE.kf > 0 ? this.ownLevel : 0;
    if (!own) return room;
    let low = Infinity;
    for (const v of this.recent) if (v < low) low = v;
    return Math.min(room, Math.max(own * NOISE.kf, low * 2.5));
  }

  /** A loud frame under this is not at his own level (NOISE.k); 0: his level is not known yet. */
  get gate(): number {
    return NOISE.on && NOISE.k > 0 ? Math.min(NOISE.cap, this.ownLevel * NOISE.k) : 0;
  }

  /** The reciter barged in over the teacher: the voice heard while deaf counts for the stretch. */
  credit(ms: number) {
    this.voicedMs += ms;
    this.best = Math.max(this.best, 2);
    this.silentMs = 0;
    this.sinceOwn = 0;
  }
}

// ── the time his voice had in a stretch (the pace guard on a first place, session.ts tooFast) ──
// 12-15 21:25: he said «لكن الله يشهد بما أنزل إليك» (4:165), six words in 4.0 s; Google's live transcript wrote sixteen
// words of 6:20 for it, an ayah it knows by heart, and the app placed him there. The words written are measured against
// the time his voice had for them: from the first to the last frame at his own level. Not the segmenter's «voice»: the
// room before his first word (0.01–0.03 RMS, his voice 0.1–0.4) was voice to it, 6.4 s for the 4.0 s he spoke.
export const LOUD = {
  share: 0.25, // a frame under this share of his level in the stretch is not his voice at its level
  top: 0.75, // his level: this quantile of the stretch's frames the segmenter took for voice
  // His level under this (RMS): a quiet voice, of which the segmenter misses 13–87 % of the frames (quiet.ts): its time
  // is not known, nothing is measured (11-08 23:02, level 0.008: twelve words right, one frame of «voice»). His normal
  // voice: 0.035–0.19 (the median of its frames), the 12-15 stretch 0.25.
  min: 0.04,
  maxFrames: 3000, // frames kept of one stretch (5 min): a longer one is measured whole
};

/** The time his voice had in a stretch: the ms from its first to its last frame at his level in it, and that level
 *  (`top`). `levels`: one RMS per frame, from the stretch's first sound on; Infinity: a frame his voice cannot be told
 *  in (a long answer plays), counted as his; `voiced`: the frames the segmenter took for voice. No voice: 0 ms. */
export function loudSpan(levels: number[], voiced: boolean[], frameMs = 100): { ms: number; top: number } {
  const own = levels.filter((v, i) => voiced[i] && Number.isFinite(v)).sort((a, b) => a - b);
  const top = own.length ? own[Math.min(own.length - 1, Math.floor(own.length * LOUD.top))] : 0;
  const line = own.length ? top * LOUD.share : Infinity;
  let first = -1, last = -1;
  for (let i = 0; i < levels.length; i++)
    if (levels[i] >= line) {
      if (first < 0) first = i;
      last = i;
    }
  return { ms: first < 0 ? 0 : (last - first + 1) * frameMs, top };
}
