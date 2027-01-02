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
 * Five faults of WebKitGTK's player (Linux), all reproducible with a bare <audio> element:
 * - A position set before the file's metadata is in leaves mp3 and opus stuck there: "playing", clock
 *   still, no sound. So it's held back until the metadata arrives.
 * - Played again after its end, an element fires "waiting" and never "canplay", though it plays. So once
 *   the clock moves on by itself, it gets its "canplay".
 * - GStreamer's playbin3/pipewiresink can ignore or reset volume changes set before pipeline readiness
 *   (and ignores el.volume entirely once createMediaElementSource is attached). Volume is therefore
 *   driven through per-deck Web Audio GainNodes on Linux, with a fallback re-apply on metadata/playing.
 * - Forward seeks on playbin3 + MediaElementAudioSourceNode can occasionally deadlock silently (clock
 *   frozen while `!paused`, no `error` event). A watchdog nudges playback once and then emits `error`
 *   so the audio engine cleanly reloads at the target offset.
 * - Once createMediaElementSource is attached, WebKitGTK's AudioSourceProviderGStreamer inserts a 1.0s
 *   GStreamer queue ahead of its appsink, so el.currentTime reports the queue's write head (~1.0s ahead
 *   of audible output, and shifting unpredictably whenever AudioContext drains the queue during pause or
 *   rate changes). We track the FIFO read head against AudioContext.currentTime and outputLatency so
 *   deck.currentTime matches the audio actually reaching the speakers.
 */
const DEFAULT_LINUX_SEEK_STALL_MS = 3500;
const LINUX_FIFO_MAX_LEAD_SEC = 1.35;
const LINUX_MAX_OUTPUT_LATENCY_SEC = 0.5;

function steadyWebKitGtk(
  el: HTMLAudioElement,
  usesGainNode: () => boolean,
  getContext: () => AudioContext | null,
  onStuckNudge: () => void,
  seekStallMs = DEFAULT_LINUX_SEEK_STALL_MS,
): {
  currentTime(): number;
  drop(): void;
  seek(t: number): void;
  onBeforePlay(): void;
  onBeforeSuspend(): void;
  onRateChange(nextRate: number): void;
  rememberFallbackVolume(v: number | null): void;
} {
  let held: number | null = null;
  let waitingAt: number | null = null;
  let fallbackVol: number | null = null;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  let stallTarget: number | null = null;
  let stallStartPos = 0;
  let stallAttempts = 0;

  // AudioSourceProviderGStreamer FIFO read-head tracker (active when routed via Web Audio).
  let readHead = 0;
  let anchorPos = 0;
  let lastCtxT = 0;
  let trackedRate = el.playbackRate || 1;
  let armedStart = true;
  let armTimer: ReturnType<typeof setInterval> | null = null;
  let pausedSnapshot: number | null = null;

  const stopArmTimer = (): void => {
    if (armTimer !== null) {
      clearInterval(armTimer);
      armTimer = null;
    }
  };

  const stepClock = (): number => {
    const w = Number.isFinite(el.currentTime) ? el.currentTime : 0;
    const ctx = usesGainNode() ? getContext() : null;
    if (!ctx) return w;
    const nowCtx = Number.isFinite(ctx.currentTime) ? ctx.currentTime : lastCtxT;
    const dCtx = Math.max(0, nowCtx - lastCtxT);
    lastCtxT = nowCtx;

    if (armedStart) {
      if (!el.seeking && w > anchorPos + 0.005) {
        armedStart = false;
        stopArmTimer();
      }
      return readHead;
    }

    if (ctx.state === "running" && dCtx > 0 && readHead < w) {
      readHead = Math.min(w, readHead + dCtx * trackedRate);
    }
    if (readHead > w) readHead = w;
    const maxLead = LINUX_FIFO_MAX_LEAD_SEC * trackedRate;
    if (w - readHead > maxLead) {
      readHead = w - maxLead;
    }
    return readHead;
  };

  const startArmTimer = (): void => {
    if (armTimer !== null || !armedStart || !usesGainNode() || !getContext()) return;
    if (!el.src || el.paused || el.ended) return;
    let ticks = 0;
    armTimer = setInterval(() => {
      ticks += 1;
      stepClock();
      if (!armedStart || !el.src || el.paused || el.ended || ticks >= 200) stopArmTimer();
    }, 16);
    (armTimer as unknown as { unref?: () => void }).unref?.();
  };

  const resetClock = (pos: number, keepPausedSnapshot: boolean, allowArmTimer = false): void => {
    const safe = Number.isFinite(pos) ? Math.max(0, pos) : 0;
    readHead = safe;
    anchorPos = safe;
    trackedRate = el.playbackRate || 1;
    const ctx = getContext();
    lastCtxT = ctx && Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;
    armedStart = true;
    pausedSnapshot = keepPausedSnapshot && el.paused ? safe : null;
    stopArmTimer();
    if (allowArmTimer && !el.paused && usesGainNode() && ctx) startArmTimer();
  };

  const clearStall = (): void => {
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
    stallTarget = null;
    stallAttempts = 0;
  };

  const scheduleStallCheck = (): void => {
    if (stallTimer !== null) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      stallTimer = null;
      if (stallTarget === null || el.paused || el.ended || !el.src) {
        clearStall();
        return;
      }
      if (!el.seeking && el.currentTime > stallStartPos + 0.15) {
        clearStall();
        return;
      }
      if (stallAttempts === 0) {
        stallAttempts = 1;
        const target = stallTarget;
        onStuckNudge();
        try {
          el.currentTime = target;
        } catch {
          /* ignore */
        }
        resetClock(target, false, true);
        stallStartPos = el.currentTime;
        if (typeof el.play === "function") {
          void el.play().catch(() => undefined);
        }
        scheduleStallCheck();
        return;
      }
      clearStall();
      el.dispatchEvent(new Event("error"));
    }, seekStallMs);
  };

  const armStall = (target: number): void => {
    clearStall();
    if (el.paused || el.ended || !el.src || !(seekStallMs > 0)) return;
    stallTarget = target;
    stallStartPos = el.currentTime;
    stallAttempts = 0;
    scheduleStallCheck();
  };

  let reapplyingVol = false;
  const reapplyFallbackVolume = (): void => {
    if (reapplyingVol || usesGainNode() || fallbackVol === null) return;
    if (Math.abs(el.volume - fallbackVol) <= 1e-3) return;
    reapplyingVol = true;
    try {
      el.volume = fallbackVol;
    } finally {
      reapplyingVol = false;
    }
  };
  el.addEventListener("loadedmetadata", () => {
    reapplyFallbackVolume();
    if (held === null) return;
    const t = held;
    held = null;
    el.currentTime = t;
    resetClock(t, true, true);
    armStall(t);
  });
  const settled = (): void => {
    waitingAt = null;
  };
  el.addEventListener("emptied", () => {
    settled();
    clearStall();
    resetClock(0, false);
  });
  el.addEventListener("pause", () => {
    clearStall();
    if (usesGainNode() && getContext()) {
      stepClock();
      pausedSnapshot = readHead;
    }
    stopArmTimer();
  });
  el.addEventListener("ended", () => {
    clearStall();
    stopArmTimer();
  });
  el.addEventListener("canplay", () => {
    settled();
    reapplyFallbackVolume();
  });
  el.addEventListener("volumechange", reapplyFallbackVolume);
  el.addEventListener("playing", () => {
    settled();
    reapplyFallbackVolume();
    pausedSnapshot = null;
    stepClock();
    if (armedStart) startArmTimer();
  });
  const waiting = (): void => {
    waitingAt = el.currentTime;
  };
  el.addEventListener("waiting", waiting);
  el.addEventListener("stalled", () => {
    if (stallTarget === null && !el.paused && !el.ended && el.src) {
      armStall(el.currentTime);
    }
  });
  el.addEventListener("seeking", () => {
    if (waitingAt !== null) waiting();
    resetClock(el.currentTime, true, true);
  });
  el.addEventListener("seeked", () => {
    stepClock();
    if (armedStart && !el.paused) startArmTimer();
  });
  el.addEventListener("ratechange", () => {
    stepClock();
    if (armedStart && !el.paused) startArmTimer();
  });
  el.addEventListener("timeupdate", () => {
    stepClock();
    if (waitingAt !== null && el.currentTime > waitingAt + 0.2) el.dispatchEvent(new Event("canplay"));
    if (stallTarget !== null && !el.seeking && el.currentTime > stallStartPos + 0.15) clearStall();
  });
  return {
    currentTime() {
      if (held !== null) return held;
      const ctx = usesGainNode() ? getContext() : null;
      if (!ctx || el.ended) return el.currentTime;
      stepClock();
      if (el.paused && pausedSnapshot !== null) return pausedSnapshot;
      const outLat = Number.isFinite(ctx.outputLatency)
        ? Math.min(LINUX_MAX_OUTPUT_LATENCY_SEC, Math.max(0, ctx.outputLatency))
        : 0;
      return Math.max(anchorPos, readHead - outLat * trackedRate);
    },
    drop() {
      held = null;
      clearStall();
      resetClock(0, false);
    },
    seek(t) {
      if (el.readyState < 1) {
        held = t;
        clearStall();
        resetClock(t, true);
      } else {
        held = null;
        el.currentTime = t;
        resetClock(t, true);
        armStall(t);
      }
    },
    onBeforePlay() {
      stepClock();
      pausedSnapshot = null;
      if (armedStart) startArmTimer();
    },
    onBeforeSuspend() {
      if (usesGainNode() && getContext()) stepClock();
    },
    onRateChange(nextRate) {
      const next = Number.isFinite(nextRate) && nextRate > 0 ? nextRate : 1;
      if (next === trackedRate) return;
      if (usesGainNode() && getContext()) {
        stepClock();
        // Changing playbackRate while playing triggers an internal GStreamer flushing seek
        // from the current write head, discarding the queued FIFO and refilling at the new rate.
        if (!el.paused && el.readyState >= 1) {
          const w = Number.isFinite(el.currentTime) ? el.currentTime : readHead;
          resetClock(w, false, true);
        }
      }
      trackedRate = next;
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
  getContext(): AudioContext | null;
  registerSuspendHook(id: 0 | 1, hook: () => void): void;
}

function wrapElement(id: 0 | 1, el: HTMLAudioElement, binding: DeckVolumeBinding, seekStallMs?: number): AudioDeckHandle {
  const gtk =
    typeof window !== "undefined" && window.ritmo?.platform === "linux"
      ? steadyWebKitGtk(el, binding.usesGainNode, binding.getContext, () => binding.beforePlay(id), seekStallMs)
      : null;
  if (gtk) binding.registerSuspendHook(id, gtk.onBeforeSuspend);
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
      return gtk ? gtk.currentTime() : el.currentTime;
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
      gtk?.onRateChange(rate);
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
      gtk?.onBeforePlay();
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

export function createWebAudioDeckDriver(opts?: { eqBands?: readonly number[]; seekStallMs?: number }): AudioDeckDriver {
  const eqBands = opts?.eqBands ?? DEFAULT_EQ_BANDS;
  const seekStallMs = opts?.seekStallMs;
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
  const appliedDeckGains: [number, number] = [Number.NaN, Number.NaN];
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

  const applyGainValue = (id: 0 | 1, gainNode: GainNode, value: number, force = false): void => {
    if (!force && Math.abs(appliedDeckGains[id] - value) < 1e-6) return;
    appliedDeckGains[id] = value;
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
   * Builds the shared Web Audio graph lazily when EQ is enabled.
   * On Linux, native HTMLAudioElement playback (GStreamer playbin3 -> PipeWire at native 48 kHz)
   * is kept when EQ is off to avoid WebKitGTK's WebAudio 44.1 kHz double-resampling, micro-underrun
   * crackles, and 1 s AudioSourceProviderGStreamer FIFO offset. Once EQ is enabled, per-deck
   * GainNodes own volume (since createMediaElementSource bypasses el.volume on WebKitGTK) and
   * latencyHint "balanced" avoids "interactive"'s 15 ms PipeWire buffer starvation.
   */
  const ensureGraph = (wantEq: boolean, makeupCancelDb = 0): boolean => {
    if (typeof AudioContext === "undefined") return false;
    if (!eqCtx) {
      try {
        const ctx = isLinuxWebKit ? new AudioContext({ latencyHint: "balanced" }) : new AudioContext();
        eqCtx = ctx;
        if (isLinuxWebKit) {
          const g0 = ctx.createGain();
          const g1 = ctx.createGain();
          g0.gain.value = deckVolumes[0];
          g1.gain.value = deckVolumes[1];
          appliedDeckGains[0] = deckVolumes[0];
          appliedDeckGains[1] = deckVolumes[1];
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

  const suspendHooks: [(() => void) | null, (() => void) | null] = [null, null];

  const binding: DeckVolumeBinding = {
    get(id, el) {
      if (isLinuxWebKit && deckGains) return deckVolumes[id];
      return el.volume;
    },
    set(id, el, v) {
      deckVolumes[id] = v;
      if (isLinuxWebKit && deckGains) {
        applyGainValue(id, deckGains[id], v);
        if (el.volume !== 1) el.volume = 1;
      } else if (!isLinuxWebKit || Math.abs(el.volume - v) > 1e-4) {
        el.volume = v;
      }
    },
    beforePlay(id) {
      playingDecks[id] = true;
      if (!isLinuxWebKit || !eqCtx) return;
      cancelPendingSuspend();
      if (deckGains) applyGainValue(id, deckGains[id], deckVolumes[id], true);
      if (eqCtx.state === "suspended") void eqCtx.resume().catch(() => undefined);
    },
    afterPause(id) {
      playingDecks[id] = false;
      if (!isLinuxWebKit || !eqCtx) return;
      if (deckGains) {
        // Short micro-ramp (~6ms) silences audio immediately without a DC step click/pop.
        appliedDeckGains[id] = 0;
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
            suspendHooks[0]?.();
            suspendHooks[1]?.();
            void eqCtx.suspend().catch(() => undefined);
          }
        }, 350);
      }
    },
    usesGainNode() {
      return isLinuxWebKit && deckGains !== null;
    },
    getContext() {
      return eqCtx;
    },
    registerSuspendHook(id, hook) {
      suspendHooks[id] = hook;
    },
  };

  const decks: [AudioDeckHandle, AudioDeckHandle] = [
    wrapElement(0, elements[0], binding, seekStallMs),
    wrapElement(1, elements[1], binding, seekStallMs),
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
      cancelPendingSuspend();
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
