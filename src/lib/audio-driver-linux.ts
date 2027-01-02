/**
 * Native Linux `AudioDeckDriver` bridging `src/lib/audio.ts` to the Rust
 * GStreamer dual-deck engine (`src-tauri/src/linux_audio.rs`).
 *
 * Bypasses WebKitGTK's `AudioSourceProviderGStreamer` (which drops 89–128
 * sample zero-blocks under Web Audio EQ and introduces a 1 s appsink FIFO
 * clock lead), giving native 48 kHz PipeWire / PulseAudio output with a
 * 32-bit float 10-band graphic EQ (`equalizer-nbands`), auto-headroom,
 * per-deck software volume, pitch-preserving playback rate (`scaletempo`),
 * and exact hardware-compensated playback timing.
 */
import { invoke as rawInvoke } from "@tauri-apps/api/core";
import { listen as rawListen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  clampPlaybackPosition,
  createIosPlaybackClock,
  readDurationHint,
  sanitizePlaybackDuration,
  type IosPlaybackClock,
} from "./audio-duration";
import type { AudioDeckDriver, AudioDeckEvent, AudioDeckHandle, EqConfig } from "./audio-driver";

const DEFAULT_EQ_BANDS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const nowPerf = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());

export interface LinuxAudioBridge {
  invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  listen: <T>(event: string, handler: (ev: { payload: T }) => void) => Promise<UnlistenFn>;
}

const defaultBridge: LinuxAudioBridge = {
  invoke: (cmd, args) => rawInvoke(cmd, args),
  listen: (event, handler) => rawListen(event, handler),
};

/**
 * Pure-math RBJ biquad peak gain estimate (dB) matching `AudioContext` EQ
 * headroom calculation without ever instantiating a WebKitGTK `AudioContext`.
 */
export function computeGraphicEqPeakDb(
  bands: readonly number[],
  gains: readonly number[],
  sampleRate = 48000,
): number {
  if (!gains.some((g) => Number.isFinite(g) && g > 0)) return 0;
  const n = 64;
  const top = Math.min(20000, sampleRate / 2 - 1);
  const total = new Float64Array(n);
  const q = 1.41;

  for (let b = 0; b < bands.length; b++) {
    const gainDb = gains[b] ?? 0;
    if (!Number.isFinite(gainDb) || Math.abs(gainDb) < 1e-4) continue;
    const f0 = bands[b];
    const w0 = (2 * Math.PI * f0) / sampleRate;
    const cosW0 = Math.cos(w0);
    const sinW0 = Math.sin(w0);
    const a = Math.pow(10, gainDb / 40);

    let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
    if (b === 0) {
      // lowshelf (S = 1)
      const alpha = (sinW0 / 2) * Math.sqrt((a + 1 / a) * (1 / 1 - 1) + 2);
      const twoSqrtAAlpha = 2 * Math.sqrt(a) * alpha;
      b0 = a * (a + 1 - (a - 1) * cosW0 + twoSqrtAAlpha);
      b1 = 2 * a * (a - 1 - (a + 1) * cosW0);
      b2 = a * (a + 1 - (a - 1) * cosW0 - twoSqrtAAlpha);
      a0 = a + 1 + (a - 1) * cosW0 + twoSqrtAAlpha;
      a1 = -2 * (a - 1 + (a + 1) * cosW0);
      a2 = a + 1 + (a - 1) * cosW0 - twoSqrtAAlpha;
    } else if (b === bands.length - 1) {
      // highshelf (S = 1)
      const alpha = (sinW0 / 2) * Math.sqrt((a + 1 / a) * (1 / 1 - 1) + 2);
      const twoSqrtAAlpha = 2 * Math.sqrt(a) * alpha;
      b0 = a * (a + 1 + (a - 1) * cosW0 + twoSqrtAAlpha);
      b1 = -2 * a * (a - 1 + (a + 1) * cosW0);
      b2 = a * (a + 1 + (a - 1) * cosW0 - twoSqrtAAlpha);
      a0 = a + 1 - (a - 1) * cosW0 + twoSqrtAAlpha;
      a1 = 2 * (a - 1 - (a + 1) * cosW0);
      a2 = a + 1 - (a - 1) * cosW0 - twoSqrtAAlpha;
    } else {
      // peaking EQ
      const alpha = sinW0 / (2 * q);
      b0 = 1 + alpha * a;
      b1 = -2 * cosW0;
      b2 = 1 - alpha * a;
      a0 = 1 + alpha / a;
      a1 = -2 * cosW0;
      a2 = 1 - alpha / a;
    }

    for (let k = 0; k < n; k++) {
      const f = 20 * Math.pow(top / 20, k / (n - 1));
      const w = (2 * Math.PI * f) / sampleRate;
      const cw = Math.cos(w);
      const sw = Math.sin(w);
      const c2w = Math.cos(2 * w);
      const s2w = Math.sin(2 * w);
      const numRe = b0 + b1 * cw + b2 * c2w;
      const numIm = -b1 * sw - b2 * s2w;
      const denRe = a0 + a1 * cw + a2 * c2w;
      const denIm = -a1 * sw - a2 * s2w;
      const magSq = (numRe * numRe + numIm * numIm) / Math.max(1e-12, denRe * denRe + denIm * denIm);
      total[k] += 10 * Math.log10(Math.max(1e-12, magSq));
    }
  }

  let peak = 0;
  for (let k = 0; k < n; k++) {
    if (total[k] > peak) peak = total[k];
  }
  return Number.isFinite(peak) ? peak : 0;
}

interface DeckMirrorState {
  src: string;
  volume: number;
  currentTime: number;
  duration: number;
  expectedDuration: number;
  playbackRate: number;
  ended: boolean;
  readyState: number;
  errorCode: number | null;
  playedAccSec: number;
  lastReportedTime: number;
  bufferedFrac: number;
  metaFired: boolean;
  canPlayFired: boolean;
  clock: IosPlaybackClock;
  listeners: Map<AudioDeckEvent, Set<() => void>>;
}

export function createLinuxAudioDeckDriver(opts?: {
  eqBands?: readonly number[];
  bridge?: LinuxAudioBridge;
}): AudioDeckDriver {
  const eqBands = opts?.eqBands ?? DEFAULT_EQ_BANDS;
  const bridge = opts?.bridge ?? defaultBridge;

  // Serialize lifecycle commands per deck so play/seek never overtake load.
  const deckQueues: [Promise<unknown>, Promise<unknown>] = [Promise.resolve(), Promise.resolve()];
  const queueDeckCmd = <T = unknown>(deck: 0 | 1, cmd: string, args?: Record<string, unknown>): Promise<T> => {
    const next = deckQueues[deck].then(() => bridge.invoke<T>(cmd, args));
    deckQueues[deck] = next.catch(() => undefined);
    return next;
  };

  const createMirror = (id: 0 | 1) => {
    const state: DeckMirrorState = {
      src: "",
      volume: 1,
      currentTime: 0,
      duration: 0,
      expectedDuration: 0,
      playbackRate: 1,
      ended: false,
      readyState: 0,
      errorCode: null,
      playedAccSec: 0,
      lastReportedTime: 0,
      bufferedFrac: -1,
      metaFired: false,
      canPlayFired: false,
      clock: createIosPlaybackClock(),
      listeners: new Map(),
    };

    let pendingLoad: {
      url: string;
      autoplay: boolean;
      startPosition: number | null;
      promise: Promise<void>;
    } | null = null;

    const emit = (ev: AudioDeckEvent): void => {
      const set = state.listeners.get(ev);
      if (!set || set.size === 0) return;
      for (const cb of [...set]) cb();
    };

    const handle: AudioDeckHandle = {
      id,
      get src(): string {
        return state.src;
      },
      set src(url: string) {
        state.src = url;
        state.ended = false;
        state.errorCode = null;
        state.currentTime = 0;
        state.expectedDuration = readDurationHint(url);
        state.duration = state.expectedDuration;
        state.clock.reset(state.duration, nowPerf());
        state.playedAccSec = 0;
        state.lastReportedTime = 0;
        state.bufferedFrac = -1;
        state.readyState = 0;
        state.metaFired = false;
        state.canPlayFired = false;
        pendingLoad = null;
        if (!url) {
          void queueDeckCmd(id, "linux_audio_clear", { deck: id }).catch(() => undefined);
        } else {
          // Coalesce same-tick `src = url; currentTime = pos; play()` into one IPC call
          // so GStreamer transitions directly to PLAYING without an extra PAUSED round-trip.
          const entry = {
            url,
            autoplay: false,
            startPosition: null as number | null,
            promise: Promise.resolve(),
          };
          pendingLoad = entry;
          const deferred = deckQueues[id].then(() => {
            if (pendingLoad === entry) pendingLoad = null;
            if (state.src !== entry.url) return;
            const args: Record<string, unknown> = {
              deck: id,
              url: entry.url,
              autoplay: entry.autoplay,
            };
            if (entry.startPosition !== null) args.startPosition = entry.startPosition;
            return bridge.invoke<void>("linux_audio_load", args);
          });
          deckQueues[id] = deferred.catch(() => undefined);
          entry.promise = deferred.catch((err) => {
            state.errorCode = 2;
            console.warn(`[audio-driver-linux] load(${id}) failed:`, err);
            emit("error");
          });
        }
      },
      get volume(): number {
        return state.volume;
      },
      set volume(v: number) {
        const clamped = Math.min(1, Math.max(0, Number.isFinite(v) ? v : 1));
        if (Math.abs(clamped - state.volume) < 0.0005) return;
        state.volume = clamped;
        void bridge.invoke("linux_audio_set_volume", { deck: id, volume: clamped }).catch(() => undefined);
      },
      get currentTime(): number {
        return state.clock.positionAt(nowPerf());
      },
      set currentTime(t: number) {
        const pos = Math.max(0, Number.isFinite(t) ? t : 0);
        state.currentTime = pos;
        state.lastReportedTime = pos;
        state.ended = false;
        state.clock.seek(pos, nowPerf());
        if (pendingLoad) {
          pendingLoad.startPosition = pos;
          return;
        }
        void queueDeckCmd(id, "linux_audio_seek", { deck: id, position: pos }).catch(() => undefined);
      },
      get duration(): number {
        return state.duration;
      },
      get playbackRate(): number {
        return state.playbackRate;
      },
      set playbackRate(rate: number) {
        const clamped = Math.min(2, Math.max(0.5, Number.isFinite(rate) ? rate : 1));
        if (Math.abs(clamped - state.playbackRate) < 0.001) return;
        state.playbackRate = clamped;
        state.clock.setRate(clamped, nowPerf());
        void queueDeckCmd(id, "linux_audio_set_rate", { deck: id, rate: clamped }).catch(() => undefined);
      },
      get ended(): boolean {
        return state.ended;
      },
      get readyState(): number {
        return state.readyState;
      },
      get errorCode(): number | null {
        return state.errorCode;
      },
      playedSeconds(): number {
        return state.playedAccSec;
      },
      bufferedFraction(): number {
        return state.bufferedFrac;
      },
      async play(): Promise<void> {
        state.ended = false;
        if (pendingLoad) {
          pendingLoad.autoplay = true;
          await pendingLoad.promise;
          return;
        }
        await queueDeckCmd(id, "linux_audio_play", { deck: id });
      },
      pause(): void {
        if (pendingLoad) pendingLoad.autoplay = false;
        state.clock.setPlaying(false, nowPerf());
        state.currentTime = state.clock.positionAt(nowPerf());
        void queueDeckCmd(id, "linux_audio_pause", { deck: id }).catch(() => undefined);
      },
      clearSource(): void {
        pendingLoad = null;
        state.src = "";
        state.ended = false;
        state.errorCode = null;
        state.currentTime = 0;
        state.expectedDuration = 0;
        state.duration = 0;
        state.clock.reset(0, nowPerf());
        state.readyState = 0;
        state.playedAccSec = 0;
        state.lastReportedTime = 0;
        state.bufferedFrac = -1;
        state.metaFired = false;
        state.canPlayFired = false;
        void queueDeckCmd(id, "linux_audio_clear", { deck: id }).catch(() => undefined);
      },
      on(event: AudioDeckEvent, cb: () => void): () => void {
        let set = state.listeners.get(event);
        if (!set) {
          set = new Set();
          state.listeners.set(event, set);
        }
        set.add(cb);
        return () => {
          set?.delete(cb);
        };
      },
      once(event: AudioDeckEvent, cb: () => void): () => void {
        const off = handle.on(event, () => {
          off();
          cb();
        });
        return off;
      },
    };

    return { state, emit, handle };
  };

  const m0 = createMirror(0);
  const m1 = createMirror(1);
  const mirrors: [typeof m0, typeof m1] = [m0, m1];
  const unlisteners: UnlistenFn[] = [];
  let disposed = false;

  const trackUnlisten = (p: Promise<UnlistenFn>): void => {
    void p
      .then((fn) => {
        if (disposed) fn();
        else unlisteners.push(fn);
      })
      .catch(() => undefined);
  };

  const getMirror = (deck: number) => (deck === 1 ? mirrors[1] : mirrors[0]);

  trackUnlisten(
    bridge.listen<{ deck: number; currentTime: number; duration: number; bufferedFraction?: number }>(
      "ritmo-linux-audio://timeupdate",
      ({ payload }) => {
        if (!payload) return;
        const m = getMirror(payload.deck);
        const rawDur = Number.isFinite(payload.duration) && payload.duration > 0 ? payload.duration : 0;
        const sanitized = sanitizePlaybackDuration(
          rawDur > 0 ? rawDur : m.state.duration,
          m.state.expectedDuration,
        );
        const dur = sanitized.duration > 0 ? sanitized.duration : m.state.duration;
        const rawCt = Number.isFinite(payload.currentTime) ? Math.max(0, payload.currentTime) : m.state.currentTime;
        const ct = clampPlaybackPosition(rawCt, dur);
        const delta = ct - m.state.lastReportedTime;
        if (delta > 0 && delta < 2.5) {
          m.state.playedAccSec += delta;
        }
        m.state.lastReportedTime = ct;
        m.state.currentTime = ct;
        const durChanged = dur !== m.state.duration && dur > 0;
        m.state.duration = dur;
        m.state.clock.sync(ct, dur, nowPerf());
        if (typeof payload.bufferedFraction === "number" && Number.isFinite(payload.bufferedFraction)) {
          m.state.bufferedFrac = Math.min(1, Math.max(0, payload.bufferedFraction));
          m.emit("progress");
        }
        if (durChanged) {
          if (m.state.readyState < 1) m.state.readyState = 1;
          m.emit("durationchange");
          if (!m.state.metaFired) {
            m.state.metaFired = true;
            m.emit("loadedmetadata");
          }
        }
        if (!m.state.canPlayFired && m.state.readyState >= 3) {
          m.state.canPlayFired = true;
          m.emit("canplay");
        }
        m.emit("timeupdate");
      },
    ),
  );

  trackUnlisten(
    bridge.listen<{ deck: number; state: "playing" | "waiting" | "stalled" | "paused" | "ended" | "ready" }>(
      "ritmo-linux-audio://state",
      ({ payload }) => {
        if (!payload) return;
        const m = getMirror(payload.deck);
        switch (payload.state) {
          case "ready":
            m.state.readyState = 4;
            if (!m.state.metaFired && m.state.duration > 0) {
              m.state.metaFired = true;
              m.emit("loadedmetadata");
            }
            if (!m.state.canPlayFired) {
              m.state.canPlayFired = true;
              m.emit("canplay");
            }
            break;
          case "playing":
            m.state.readyState = 4;
            m.state.ended = false;
            m.state.clock.setPlaying(true, nowPerf());
            m.emit("playing");
            break;
          case "waiting":
            m.state.clock.setPlaying(false, nowPerf());
            m.state.currentTime = m.state.clock.positionAt(nowPerf());
            m.emit("waiting");
            break;
          case "stalled":
            m.state.clock.setPlaying(false, nowPerf());
            m.state.currentTime = m.state.clock.positionAt(nowPerf());
            m.emit("stalled");
            break;
          case "paused":
            m.state.clock.setPlaying(false, nowPerf());
            m.state.currentTime = m.state.clock.positionAt(nowPerf());
            m.emit("pause");
            break;
          case "ended":
            m.state.ended = true;
            m.state.clock.setPlaying(false, nowPerf());
            m.state.currentTime = m.state.clock.positionAt(nowPerf());
            m.emit("ended");
            break;
        }
      },
    ),
  );

  trackUnlisten(
    bridge.listen<{ deck: number; code?: number; message?: string }>(
      "ritmo-linux-audio://error",
      ({ payload }) => {
        if (!payload) return;
        console.warn(
          `[audio-driver-linux] deck ${payload.deck} error (code=${payload.code ?? 2}): ${payload.message ?? "unknown"}`,
        );
        const m = getMirror(payload.deck);
        m.state.clock.setPlaying(false, nowPerf());
        m.state.currentTime = m.state.clock.positionAt(nowPerf());
        m.state.errorCode = typeof payload.code === "number" ? payload.code : 2;
        m.emit("error");
      },
    ),
  );

  let lastHeadroomDb = -1;
  let lastSinkId = "";

  return {
    kind: "linux",
    decks: [m0.handle, m1.handle],

    applyEq(cfg: EqConfig): void {
      lastHeadroomDb = cfg.autoHeadroom ? cfg.headroomDb : 0;
      void bridge
        .invoke("linux_audio_set_eq", {
          enabled: cfg.enabled,
          gains: cfg.gains,
          autoHeadroom: cfg.autoHeadroom,
          headroomDb: cfg.headroomDb,
        })
        .catch(() => undefined);
    },

    computeEqPeakDb(gains: number[]): number {
      return computeGraphicEqPeakDb(eqBands, gains);
    },

    applyHeadroom(headroomDbValue: number): void {
      if (Math.abs(headroomDbValue - lastHeadroomDb) < 0.05) return;
      lastHeadroomDb = headroomDbValue;
      void bridge.invoke("linux_audio_set_headroom", { headroomDb: headroomDbValue }).catch(() => undefined);
    },

    async applySink(sinkId: string): Promise<void> {
      // Chromium deviceIds from enumerateDevices() are opaque hashes, not PulseAudio sink names;
      // pass empty string to follow the system default PipeWire/PulseAudio output cleanly.
      const normalized = sinkId && !/^[0-9a-f]{32,}$/i.test(sinkId) ? sinkId : "";
      if (normalized === lastSinkId) return;
      lastSinkId = normalized;
      await bridge.invoke("linux_audio_set_sink", { sinkId: normalized }).catch(() => undefined);
    },

    resumeContext(): void {
      // Native GStreamer pipelines stay active without a Web Audio context.
    },

    dispose(): void {
      disposed = true;
      for (const unlisten of unlisteners) unlisten();
      unlisteners.length = 0;
      m0.handle.clearSource();
      m1.handle.clearSource();
    },
  };
}
