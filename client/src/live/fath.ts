// The fath in the reciter's own recorded mushaf, never in the model's voice (user, 2026-11-06): the words he needs,
// cut from the default reciter's recording by its word timings (audio.ts), and played at once.
//
// Why byte ranges and not a copy of the clips: cdn.mp3quran.net serves every surah as a constant-bitrate file with
// Accept-Ranges and open CORS, so a second of audio is a fixed number of bytes after the ID3 tag and a Range request
// fetches exactly the jumla, ~80 KB for 5 s. The bitrate is read from each file's first frame: not all are 128 kbps
// MPEG-1 (2026-11-08 audit: Husary-Warsh 64 kbps MPEG-2.5, Hudhaifi-Shouba 96 kbps MPEG-2, Jazairi 96 kbps, single
// 160/192/320 kbps files in Minshawi, Husary-Doori, Kameny), and a fixed 16 000 bytes/s played other words or none.
// The bytes are decoded with Web Audio (the decoder syncs on the first whole frame; a second of lead covers the
// frame it drops and the bit reservoir) and played from the sample wanted. To start instantly when he stops, the
// ayah he is in and the next one are fetched as he advances (prefetch), so a fath is a slice of a buffer in memory.
import type { Span } from './audio';

const LEAD_S = 1.0;
const TAIL_S = 0.3;
const FADE_S = 0.04;
const KEEP = 4; // decoded ayat kept (a long ayah is ~3 MB of samples)

interface Piece {
  url: string;
  t0: number; // file time of the buffer's first sample
  buffer: AudioBuffer;
}

const KBPS = {
  1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

/** An MPEG layer III frame header at i (MPEG-1, 2 or 2.5): its bitrate and length in bytes, or null. */
export function frameAt(b: Uint8Array, i: number): { kbps: number; len: number } | null {
  if (i + 3 >= b.length || b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0 || ((b[i + 1] >> 1) & 3) !== 1) return null;
  const v = (b[i + 1] >> 3) & 3, br = b[i + 2] >> 4, sr = (b[i + 2] >> 2) & 3, pad = (b[i + 2] >> 1) & 1;
  if (v === 1 || br === 0 || br === 15 || sr === 3) return null;
  const kbps = KBPS[v === 3 ? 1 : 2][br];
  return { kbps, len: Math.floor(((v === 3 ? 144 : 72) * kbps * 1000) / RATES[v][sr]) + pad };
}

/** The first MPEG frame header in the bytes (a header followed by another a frame later), or -1. */
export function firstFrame(b: Uint8Array): number {
  for (let i = 0; i + 4 < b.length; i++) {
    const f = frameAt(b, i);
    if (!f) continue;
    const j = i + f.len;
    if (j + 1 >= b.length || frameAt(b, j)) return i;
  }
  return -1;
}

export class FathPlayer {
  private heads = new Map<string, Promise<{ id3: number; bps: number }>>();
  private pieces = new Map<string, Promise<Piece | null>>(); // url:from:to → the decoded range
  private order: string[] = [];
  private current: { src: AudioBufferSourceNode; done: () => void; buffer?: AudioBuffer; offset?: number; at?: number; duration?: number; gain?: number } | null = null;
  // Every stop() counts here, and a play() whose piece is still being fetched or decoded (`loading`) plays nothing when a
  // stop came meanwhile. Before, a stop in that time found no clip to stop and the clip started after it: a tap on the
  // orb, the riwaya sheet opened (hold), the switch to the mushaf page, while a fath not prefetched (28 times in the
  // saved sessions) was still on its way (FF, campaign 2026-12-15).
  private stops = 0;
  private loading = false;
  private cancel: (() => void) | null = null; // resolves the play() whose piece is on its way

  constructor(private ctx: () => AudioContext | null, private onEvent: (what: string) => void) {}

  /** A clip sounds, or is on its way to sound (its piece being fetched): a stop() ends either. */
  get playing(): boolean {
    return !!this.current || this.loading;
  }

  /** Where the audio bytes begin (after the ID3v2 tag) and the file's bytes per second, from its first frame. */
  private async headerOf(url: string): Promise<{ id3: number; bps: number }> {
    if (!this.heads.has(url)) {
      this.heads.set(url, (async () => {
        const r = await fetch(url, { headers: { Range: 'bytes=0-9' } });
        const b = new Uint8Array(await r.arrayBuffer());
        const id3 = b.length >= 10 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33 ? 10 + ((b[6] << 21) | (b[7] << 14) | (b[8] << 7) | b[9]) : 0;
        const h = new Uint8Array(await (await fetch(url, { headers: { Range: `bytes=${id3}-${id3 + 8191}` } })).arrayBuffer());
        const i = firstFrame(h);
        if (i < 0) throw new Error('no frame');
        return { id3, bps: frameAt(h, i)!.kbps * 125 };
      })().catch((e) => {
        this.heads.delete(url);
        throw e;
      }));
    }
    return this.heads.get(url)!;
  }

  /** Seconds `from`..`to` of the file, decoded (the ranges are whole seconds, so a span and its prefetch share one). */
  private piece(url: string, from: number, to: number): Promise<Piece | null> {
    const key = `${url}:${from}:${to}`;
    let p = this.pieces.get(key);
    if (p) return p;
    p = (async () => {
      const ctx = this.ctx();
      if (!ctx) return null;
      const { id3, bps } = await this.headerOf(url);
      const a = id3 + from * bps, b = id3 + to * bps - 1;
      const r = await fetch(url, { headers: { Range: `bytes=${a}-${b}` } });
      if (r.status !== 206) throw new Error(`range ${r.status}`);
      const bytes = new Uint8Array(await r.arrayBuffer());
      const sync = firstFrame(bytes);
      if (sync < 0) throw new Error('no frame');
      const buffer = await ctx.decodeAudioData(bytes.slice(sync).buffer);
      return { url, t0: (a + sync - id3) / bps, buffer };
    })();
    this.pieces.set(key, p);
    this.order.push(key);
    while (this.order.length > KEEP) this.pieces.delete(this.order.shift()!);
    p.catch((e) => {
      this.pieces.delete(key);
      this.onEvent(`fath fetch failed: ${String(e).slice(0, 80)}`);
    });
    return p;
  }

  private rangeOf(start: number, end: number): [number, number] {
    return [Math.max(0, Math.floor(start - LEAD_S)), Math.ceil(end + TAIL_S)];
  }

  /** Fetch and decode these seconds of the file now, so a fath inside them starts at once. */
  prefetch(url: string, start: number, end: number): void {
    const [a, b] = this.rangeOf(start, end);
    this.piece(url, a, b).catch(() => {});
  }

  /** The piece asked for (fetched, or on its way) that holds these seconds of the file: the prefetched ayah's range for a
   *  fath begun inside it, or a range of its own. The last one asked for that does, as play() takes it. */
  private holding(url: string, a: number, b: number): Promise<Piece | null> | null {
    let found: Promise<Piece | null> | null = null;
    for (const [key, p] of this.pieces) {
      if (!key.startsWith(url + ':')) continue;
      const [from, to] = key.slice(url.length + 1).split(':').map(Number);
      if (from <= a && to >= b) found = p;
    }
    return found;
  }

  /** Was this span asked for already (in memory, or on its way)? Any piece that holds it, as play() uses: a fath begun
   *  inside the prefetched ayah was logged «(not prefetched)» while it played from that ayah's piece (12-15 21:25, 6:20
   *  from its 18th word; only the exact range was looked up). */
  ready(span: Span): boolean {
    const [a, b] = this.rangeOf(span.start, span.end);
    return !!this.holding(span.url, a, b);
  }

  /** Play the span (a slice of the piece that holds it, fetched now if it is not there); resolves when it ended: true,
   *  or false when it was stopped before a sound of it played. A stop() while the piece is on its way resolves it at once
   *  (no fetch timeout: on a slow network the session held the turn and dropped his mic until the download ended, RV
   *  12-15 #2). */
  async play(span: Span, gain: number): Promise<boolean> {
    this.stop();
    const ctx = this.ctx();
    if (!ctx) throw new Error('no audio');
    const mine = this.stops;
    // the piece that holds the span: the prefetched ayah's range, or a range of its own
    const [a, b] = this.rangeOf(span.start, span.end);
    this.loading = true;
    const load = (async () => {
      let found: Piece | null = null;
      for (const [key, p] of this.pieces) {
        const [, from, to] = key.slice(span.url.length).split(':').map(Number);
        if (key.startsWith(span.url + ':') && from <= a && to >= b) found = (await p) ?? found;
      }
      return found ?? (await this.piece(span.url, a, b));
    })();
    load.catch(() => {}); // (a fetch that fails after a stop has no one waiting for it)
    const stopped = new Promise<'stopped'>((r) => (this.cancel = () => r('stopped')));
    let piece: Piece | null | 'stopped';
    try {
      piece = await Promise.race([load, stopped]);
    } finally {
      if (this.stops === mine) {
        this.loading = false;
        this.cancel = null;
      }
    }
    if (this.stops !== mine || piece === 'stopped') return false; // stopped while it was on its way: nothing plays
    if (!piece) throw new Error('no audio');
    const offset = span.start - piece.t0;
    const duration = span.end - span.start;
    if (offset < 0 || offset + duration > piece.buffer.duration + 0.05) throw new Error('span outside the piece');
    await new Promise<void>((resolve) => {
      const src = ctx.createBufferSource();
      src.buffer = piece!.buffer;
      const g = ctx.createGain();
      g.gain.value = gain;
      // the clip ends in the reciter's pause (audio.ts restAfter); its last 40 ms fade out, so that what is left of
      // the word's echo there does not end in a click
      const now = ctx.currentTime;
      g.gain.setValueAtTime?.(gain, now + Math.max(0, duration - FADE_S));
      g.gain.linearRampToValueAtTime?.(0, now + duration);
      src.connect(g).connect(ctx.destination);
      const done = () => {
        if (this.current?.src !== src) return;
        this.current = null;
        resolve();
      };
      src.onended = done;
      this.current = { src, done, buffer: piece!.buffer, offset, at: ctx.currentTime, duration, gain };
      src.start(0, offset, duration);
    });
    return true;
  }

  /** The clip's own level as it leaves for the speaker: the loudest and the quietest 100 ms (RMS × its gain) of its last
   *  `back` seconds played, read from its decoded samples; [0, 0] when nothing sounds (or the buffer has no samples to
   *  read). The session tells his voice from the clip's echo with it (FATH_OVER): the echo follows this level, his voice
   *  does not. */
  level(back = 0.3): [number, number] {
    const c = this.current, ctx = this.ctx();
    const sr = c?.buffer?.sampleRate;
    if (!c || !ctx || !c.buffer || !sr || typeof c.buffer.getChannelData !== 'function' || c.at === undefined) return [0, 0];
    const t = Math.min(ctx.currentTime - c.at, c.duration ?? 0);
    if (!(t > 0)) return [0, 0];
    const ch = c.buffer.getChannelData(0);
    let best = 0, least = Infinity;
    for (let w = Math.max(0, t - back); w < t; w += 0.1) {
      const a = Math.floor(((c.offset ?? 0) + w) * sr), b = Math.min(ch.length, Math.floor(((c.offset ?? 0) + Math.min(t, w + 0.1)) * sr));
      let sum = 0, n = 0;
      for (let i = Math.max(0, a); i < b; i += 4, n++) sum += ch[i] * ch[i]; // (every 4th sample: a level, not a measure)
      if (!n) continue;
      best = Math.max(best, Math.sqrt(sum / n));
      least = Math.min(least, Math.sqrt(sum / n));
    }
    const k = c.gain ?? 1;
    return [best * k, Number.isFinite(least) ? least * k : 0];
  }

  /** (done() is what resolves play(): it clears `current` itself. It used to be cleared first, so done() took the clip for
   *  an old one and play() never resolved: a fath stopped by a tap left the turn held and fathClip set for the rest of
   *  the session, every reply muted «fath played» and the orb still a «stop the clip» button: 12-08 12:31 «الآن أحاول
   *  إغلاق المايك ولا يغلق», 12-10 01:52 the same; archive/campaign-2026-12-15/I1.md #30) */
  stop(): void {
    this.stops++;
    this.loading = false;
    const cancel = this.cancel;
    this.cancel = null;
    cancel?.(); // a play() waiting for its piece resolves now
    const c = this.current;
    if (!c) return;
    try {
      c.src.stop();
    } catch {
      /* already stopped */
    }
    c.done();
  }
}
