/**
 * Web / Desktop `AudioDeckDriver` backed by two `HTMLAudioElement`s and the
 * Web Audio 10-band graphic EQ + auto-headroom + hard limiter graph.
 *
 * Extracted directly from `src/lib/audio.ts` with identical DOM/event semantics
 * so Windows Desktop behavior and every existing fake-`Audio` unit test remain
 * 100% unchanged.
 */
import type { AudioDeckDriver, AudioDeckEvent, AudioDeckHandle, EqConfig } from "./audio-driver";

const DEFAULT_EQ_BANDS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const LIMIT_THRESHOLD_DB = -0.5;
const LIMIT_RATIO = 20;

function calcPeakDb(ctx: BaseAudioContext, bands: readonly number[], gains: number[]): number {
  if (!gains.some((g) => g > 0)) return 0;
  const freqs = new Float32Array(96);
  // Below Nyquist: a 16/24 kHz context (Bluetooth hands-free) answers NaN above it.
  const top = Math.min(20000, ctx.sampleRate / 2 - 1);
  for (let i = 0; i < freqs.length; i++) freqs[i] = 20 * Math.pow(top / 20, i / (freqs.length - 1));
  const total = new Float32Array(freqs.length);
  const mag = new Float32Array(freqs.length);
  const phase = new Float32Array(freqs.length);
  bands.forEach((freq, i) => {
    const f = ctx.createBiquadFilter();
    f.type = i === 0 ? "lowshelf" : i === bands.length - 1 ? "highshelf" : "peaking";
    f.frequency.value = freq;
    f.Q.value = 1.41;
    f.gain.value = gains[i] ?? 0;
    f.getFrequencyResponse(freqs, mag, phase);
    for (let k = 0; k < freqs.length; k++) total[k] += 20 * Math.log10(Math.max(1e-6, mag[k]));
  });
  const peak = Math.max(0, ...total);
  return Number.isFinite(peak) ? peak : 0;
}

/**
 * Three faults of WebKitGTK's player (Linux), all reproducible with a bare <audio> element:
 * - A position set before the file's metadata is in leaves mp3 and opus stuck there: "playing", clock
 *   still, no sound. So it's held back until the metadata arrives.
 * - Played again after its end, an element fires "waiting" and never "canplay", though it plays. So once
 *   the clock moves on by itself, it gets its "canplay".
 * - GStreamer's playbin3/pipewiresink can ignore or reset volume changes set before pipeline readiness
 *   (and ignores el.volume entirely once createMediaElementSource is attached). Volume is therefore
 *   driven through per-deck Web Audio GainNodes on Linux, with a fallback re-apply on metadata/playing.
 */
function steadyWebKitGtk(
  el: HTMLAudioElement,
  usesGainNode: () => boolean,
): {
  at(): number | null;
  drop(): void;
  seek(t: number): void;
  rememberFallbackVolume(v: number | null): void;
} {
  let held: number | null = null;
  let waitingAt: number | null = null;
  let fallbackVol: number | null = null;
  const reapplyFallbackVolume = (): void => {
    if (!usesGainNode() && fallbackVol !== null && el.volume !== fallbackVol) {
      el.volume = fallbackVol;
    }
  };
  el.addEventListener("loadedmetadata", () => {
    reapplyFallbackVolume();
    if (held === null) return;
    const t = held;
    held = null;
    el.currentTime = t;
  });
  const settled = (): void => {
    waitingAt = null;
  };
  el.addEventListener("emptied", settled);
  el.addEventListener("canplay", settled);
  el.addEventListener("playing", () => {
    settled();
    reapplyFallbackVolume();
  });
  const waiting = (): void => {
    waitingAt = el.currentTime;
  };
  el.addEventListener("waiting", waiting);
  el.addEventListener("seeking", () => {
    if (waitingAt !== null) waiting();
  });
  el.addEventListener("timeupdate", () => {
    if (waitingAt !== null && el.currentTime > waitingAt + 0.2) el.dispatchEvent(new Event("canplay"));
  });
  return {
    at: () => held,
    drop() {
      held = null;
    },
    seek(t) {
      if (el.readyState < 1) held = t;
      else {
        held = null;
        el.currentTime = t;
      }
    },
    rememberFallbackVolume(v) {
      fallbackVol = v;
    },
  };
}

interface DeckVolumeBinding {
  get(id: 0 | 1, el: HTMLAudioElement): number;
  set(id: 0 | 1, el: HTMLAudioElement, v: number): void;
  beforePlay(id: 0 | 1): void;
  afterPause(id: 0 | 1): void;
  usesGainNode(): boolean;
}

function wrapElement(id: 0 | 1, el: HTMLAudioElement, binding: DeckVolumeBinding): AudioDeckHandle {
  const gtk =
    typeof window !== "undefined" && window.ritmo?.platform === "linux"
      ? steadyWebKitGtk(el, binding.usesGainNode)
      : null;
  return {
    id,
    get src(): string {
      return el.src;
    },
    set src(url: string) {
      // A position held for the last file isn't this one's.
      gtk?.drop();
      el.src = url;
    },
    get volume(): number {
      return binding.get(id, el);
    },
    set volume(v: number) {
      const clamped = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1;
      binding.set(id, el, clamped);
      if (!binding.usesGainNode()) gtk?.rememberFallbackVolume(clamped);
      else gtk?.rememberFallbackVolume(null);
    },
    get currentTime(): number {
      return gtk?.at() ?? el.currentTime;
    },
    set currentTime(t: number) {
      if (gtk) gtk.seek(t);
      else el.currentTime = t;
    },
    get duration(): number {
      return el.duration;
    },
    get playbackRate(): number {
      return el.playbackRate;
    },
    set playbackRate(rate: number) {
      try {
        el.playbackRate = rate;
        // Chromium honours pitch preservation separately; keep speech/music natural.
        (el as HTMLAudioElement & { preservesPitch?: boolean }).preservesPitch = true;
      } catch {
        /* ignore */
      }
    },
    get ended(): boolean {
      return el.ended;
    },
    get readyState(): number {
      return el.readyState;
    },
    get errorCode(): number | null {
      return el.error?.code ?? null;
    },
    playedSeconds(): number {
      let s = 0;
      const played = el.played;
      if (!played) return 0;
      for (let i = 0; i < played.length; i++) s += played.end(i) - played.start(i);
      return s;
    },
    bufferedFraction(): number {
      try {
        if (el.buffered.length > 0 && Number.isFinite(el.duration) && el.duration > 0) {
          return el.buffered.end(el.buffered.length - 1) / el.duration;
        }
      } catch {
        /* ignore */
      }
      return -1;
    },
    play(): Promise<void> {
      binding.beforePlay(id);
      return el.play();
    },
    pause(): void {
      el.pause();
      binding.afterPause(id);
    },
    clearSource(): void {
      gtk?.drop();
      try {
        el.pause();
        binding.afterPause(id);
        el.removeAttribute("src");
        el.load();
      } catch {
        /* ignore */
      }
    },
    on(event: AudioDeckEvent, cb: () => void): () => void {
      el.addEventListener(event, cb);
      return () => el.removeEventListener(event, cb);
    },
    once(event: AudioDeckEvent, cb: () => void): () => void {
      el.addEventListener(event, cb, { once: true });
      return () => el.removeEventListener(event, cb);
    },
  };
}

export function createWebAudioDeckDriver(opts?: { eqBands?: readonly number[] }): AudioDeckDriver {
  const eqBands = opts?.eqBands ?? DEFAULT_EQ_BANDS;
  const isLinuxWebKit = typeof window !== "undefined" && window.ritmo?.platform === "linux";

  const mk = (): HTMLAudioElement => {
    const a = new Audio();
    a.preload = "auto";
    // CORS mode, so the EQ / Linux gain graph can read the proxy's audio: a no-cors
    // cross-origin source feeds Web Audio silence. The proxy answers
    // Access-Control-Allow-Origin: * on every route.
    a.crossOrigin = "anonymous";
    return a;
  };
  const elements: [HTMLAudioElement, HTMLAudioElement] = [mk(), mk()];
  const deckVolumes: [number, number] = [1, 1];
  const playingDecks: [boolean, boolean] = [false, false];

  let eqCtx: AudioContext | null = null;
  let deckGains: [GainNode, GainNode] | null = null;
  let eqFilters: BiquadFilterNode[] = [];
  let eqLimiter: DynamicsCompressorNode | null = null;
  let eqPreGain: GainNode | null = null;
  let eqMakeup: GainNode | null = null;
  let eqRouted = false;
  let lastSinkId = "";
  let currentPeakDb = 0;
  let suspendTimer: ReturnType<typeof setTimeout> | null = null;

  const cancelPendingSuspend = (): void => {
    if (suspendTimer !== null) {
      clearTimeout(suspendTimer);
      suspendTimer = null;
    }
  };

  const applyGainValue = (gainNode: GainNode, value: number): void => {
    const param = gainNode.gain;
    if (eqCtx && eqCtx.state === "running" && typeof param.setTargetAtTime === "function") {
      const t = eqCtx.currentTime;
      if (typeof param.cancelScheduledValues === "function") param.cancelScheduledValues(t);
      param.setTargetAtTime(value, t, value === 0 ? 0.005 : 0.012);
    } else {
      param.value = value;
    }
  };

  const applySinkInternal = async (sinkId: string): Promise<void> => {
    const target = sinkId || "";
    lastSinkId = target;
    // Once the Web Audio graph owns the decks, the element sinks are bypassed: the
    // context's own sink is the one that reaches the speakers.
    if (eqCtx) {
      const ctx = eqCtx as AudioContext & { sinkId?: string; setSinkId?: (id: string) => Promise<void> };
      if (typeof ctx.setSinkId === "function" && ctx.sinkId !== target) {
        ctx.setSinkId(target).catch(() => {
          if (!target) return;
          window.setTimeout(() => {
            ctx.setSinkId!(target).catch(() => ctx.setSinkId!("").catch(() => undefined));
          }, 300);
        });
      }
      return;
    }
    for (const e of elements) {
      // setSinkId is Chromium-only; test harnesses and exotic embeds mock plain
      // elements — degrade to the default rather than throw.
      if (typeof e.setSinkId !== "function") continue;
      const current = (e as HTMLAudioElement & { readonly sinkId: string }).sinkId;
      if (current === target) continue;
      e.setSinkId(target).catch(() => {
        if (!target) return;
        // Windows re-issues endpoint ids around device switches, so a just-set
        // sink can reject transiently. Retry once the enumeration settles;
        // only then fall back to the default.
        window.setTimeout(() => {
          e.setSinkId(target).catch(() => e.setSinkId("").catch(() => undefined));
        }, 300);
      });
    }
  };

  /**
   * Builds the shared Web Audio graph. On Linux, per-deck GainNodes own volume so
   * playback never depends on WebKitGTK/GStreamer's broken playbin3/pipewiresink
   * stream-volume or MediaElementAudioSourceNode volume passthrough.
   */
  const ensureGraph = (wantEq: boolean, makeupCancelDb = 0): boolean => {
    if (typeof AudioContext === "undefined") return false;
    if (!eqCtx) {
      try {
        // "interactive" keeps WebKitGTK's GStreamer AudioDestination ring buffer small (~10-30ms);
        // "playback" allocates a 1-2s ring buffer that delays play, pause, and volume changes.
        const ctx = isLinuxWebKit ? new AudioContext({ latencyHint: "interactive" }) : new AudioContext();
        eqCtx = ctx;
        if (isLinuxWebKit) {
          const g0 = ctx.createGain();
          const g1 = ctx.createGain();
          g0.gain.value = deckVolumes[0];
          g1.gain.value = deckVolumes[1];
          deckGains = [g0, g1];
          ctx.createMediaElementSource(elements[0]).connect(g0);
          ctx.createMediaElementSource(elements[1]).connect(g1);
          // Keep native element volume at 1.0 so GainNodes have sole control.
          elements[0].volume = 1;
          elements[1].volume = 1;
          g0.connect(ctx.destination);
          g1.connect(ctx.destination);
          eqRouted = false;
        }
        void applySinkInternal(lastSinkId);
      } catch {
        eqCtx = null;
        deckGains = null;
        return false;
      }
    }

    if (wantEq && eqFilters.length === 0) {
      const ctx = eqCtx;
      // A limiter instead of a fixed preamp: a preamp pulled the whole signal
      // down by the largest boost, so every boost made playback quieter. Auto
      // headroom only lowers the level when a boost would clip at this volume.
      eqLimiter = ctx.createDynamicsCompressor();
      eqLimiter.threshold.value = LIMIT_THRESHOLD_DB;
      eqLimiter.knee.value = 0;
      eqLimiter.ratio.value = LIMIT_RATIO;
      eqLimiter.attack.value = 0.002;
      eqLimiter.release.value = 0.15;
      eqMakeup = ctx.createGain();
      eqMakeup.gain.value = Math.pow(10, -makeupCancelDb / 20);
      eqPreGain = ctx.createGain();
      eqFilters = eqBands.map((freq, i) => {
        const f = ctx.createBiquadFilter();
        f.type = i === 0 ? "lowshelf" : i === eqBands.length - 1 ? "highshelf" : "peaking";
        f.frequency.value = freq;
        f.Q.value = 1.41; // one-octave bands
        return f;
      });
      for (let i = 1; i < eqFilters.length; i++) eqFilters[i - 1].connect(eqFilters[i]);
      eqFilters[eqFilters.length - 1].connect(eqPreGain);
      eqPreGain.connect(eqLimiter);
      eqLimiter.connect(eqMakeup);
      eqMakeup.connect(ctx.destination);

      if (deckGains) {
        for (const g of deckGains) {
          g.disconnect();
          g.connect(eqFilters[0]);
        }
      } else {
        for (const e of elements) ctx.createMediaElementSource(e).connect(eqFilters[0]);
      }
      eqRouted = true;
    } else if (deckGains && eqFilters.length > 0 && wantEq !== eqRouted) {
      for (const g of deckGains) {
        g.disconnect();
        g.connect(wantEq ? eqFilters[0] : eqCtx.destination);
      }
      eqRouted = wantEq;
    }
    return true;
  };

  const binding: DeckVolumeBinding = {
    get(id, el) {
      if (isLinuxWebKit && deckGains) return deckVolumes[id];
      return el.volume;
    },
    set(id, el, v) {
      deckVolumes[id] = v;
      if (isLinuxWebKit && deckGains) {
        applyGainValue(deckGains[id], v);
        if (el.volume !== 1) el.volume = 1;
      } else {
        el.volume = v;
      }
    },
    beforePlay(id) {
      playingDecks[id] = true;
      if (!isLinuxWebKit) return;
      cancelPendingSuspend();
      ensureGraph(false);
      if (deckGains) applyGainValue(deckGains[id], deckVolumes[id]);
      if (eqCtx?.state === "suspended") void eqCtx.resume().catch(() => undefined);
    },
    afterPause(id) {
      playingDecks[id] = false;
      if (!isLinuxWebKit) return;
      if (deckGains && eqCtx) {
        // Short micro-ramp (~6ms) silences audio immediately without a DC step click/pop.
        const param = deckGains[id].gain;
        const t = eqCtx.currentTime;
        if (typeof param.cancelScheduledValues === "function") param.cancelScheduledValues(t);
        if (typeof param.setTargetAtTime === "function") {
          param.setTargetAtTime(0, t, 0.0025);
        } else if (typeof param.setValueAtTime === "function") {
          param.setValueAtTime(0, t);
        } else {
          param.value = 0;
        }
      }
      // Debounce AudioContext.suspend() so rapid track skipping never races
      // suspend() against resume() on PipeWire/GStreamer (which causes stale-buffer beeps).
      cancelPendingSuspend();
      if (!playingDecks[0] && !playingDecks[1] && eqCtx?.state === "running" && typeof eqCtx.suspend === "function") {
        suspendTimer = setTimeout(() => {
          suspendTimer = null;
          if (!playingDecks[0] && !playingDecks[1] && eqCtx?.state === "running") {
            void eqCtx.suspend().catch(() => undefined);
          }
        }, 350);
      }
    },
    usesGainNode() {
      return isLinuxWebKit && deckGains !== null;
    },
  };

  const decks: [AudioDeckHandle, AudioDeckHandle] = [
    wrapElement(0, elements[0], binding),
    wrapElement(1, elements[1], binding),
  ];

  return {
    kind: "web",
    decks,

    applyEq(cfg: EqConfig): void {
      if (!eqCtx && !cfg.enabled) return;
      if (!ensureGraph(cfg.enabled, cfg.makeupCancelDb) || !eqCtx) return;
      const gains = cfg.enabled ? cfg.gains : [];
      const t = eqCtx.currentTime;
      if (eqFilters.length > 0) {
        eqFilters.forEach((f, i) => f.gain.setTargetAtTime(gains[i] ?? 0, t, 0.02));
      }
      currentPeakDb = eqFilters.length > 0 ? calcPeakDb(eqCtx, eqBands, gains) : 0;
      if (eqPreGain) {
        const db = cfg.autoHeadroom ? cfg.headroomDb : 0;
        eqPreGain.gain.setTargetAtTime(Math.pow(10, -db / 20), t, 0.05);
      }
      if (eqCtx.state === "suspended") void eqCtx.resume().catch(() => undefined);
    },

    computeEqPeakDb(gains: number[]): number {
      if (!eqCtx) return 0;
      currentPeakDb = calcPeakDb(eqCtx, eqBands, gains);
      return currentPeakDb;
    },

    applyHeadroom(headroomDbValue: number): void {
      if (!eqCtx || !eqPreGain) return;
      eqPreGain.gain.setTargetAtTime(Math.pow(10, -headroomDbValue / 20), eqCtx.currentTime, 0.05);
    },

    applySink(sinkId: string): Promise<void> {
      return applySinkInternal(sinkId);
    },

    resumeContext(): void {
      if (eqCtx?.state === "suspended") void eqCtx.resume().catch(() => undefined);
    },

    dispose(): void {
      for (const d of decks) d.clearSource();
      if (eqCtx) {
        void eqCtx.close().catch(() => undefined);
        eqCtx = null;
        deckGains = null;
        eqFilters = [];
        eqLimiter = null;
        eqPreGain = null;
        eqMakeup = null;
        eqRouted = false;
      }
    },
  };
}
