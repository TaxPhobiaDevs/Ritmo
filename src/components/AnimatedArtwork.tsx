/**
 * AnimatedArtworkOverlay — layers a looping muted video clip directly over
 * static cover artwork with:
 * - zero layout shift (always `absolute inset-0`)
 * - smooth crossfade ONLY after the first frame is decoded (no black flash)
 * - automatic pause when the window is hidden/minimized (visibleActivity),
 *   when `active` is false, or when scrolled offscreen (`pauseOffscreen`)
 * - resilient fallback chain on Linux/WebKitGTK:
 *   MSE (for Apple fragmented MP4) -> direct <video src> -> static cover <img>
 */
import { useEffect, useRef, useState } from "react";
import { hasCachedClipBuffer, playFragmented, type CanvasClip } from "../lib/canvas";
import { visibleActivity } from "../lib/visualActivity";

interface AnimatedArtworkOverlayProps {
  clip: CanvasClip | null;
  /** Whether playback should run when the window (and element, if pauseOffscreen) is visible. */
  active?: boolean;
  /** Pause video decoding when scrolled outside the viewport (ideal for album heroes & side panels). */
  pauseOffscreen?: boolean;
  className?: string;
  /** Extra classes on the <video> element (e.g. scale/blur/filter for ambient backdrops). */
  videoClassName?: string;
  /** Opacity class applied once the first video frame is decoded (defaults to "opacity-100"). */
  readyClassName?: string;
  /** Skip overflow-hidden so a blurred glow video can spill softly past its box. */
  unclipped?: boolean;
}

type PlaybackMode = "mse" | "direct" | "failed";

/** If MSE doesn't decode a first frame within this window, try direct <video src>. */
const MSE_FALLBACK_MS = 4000;

export function AnimatedArtworkOverlay({
  clip,
  active = true,
  pauseOffscreen = false,
  className = "",
  videoClassName = "",
  readyClassName = "opacity-100",
  unclipped = false,
}: AnimatedArtworkOverlayProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [ready, setReady] = useState(false);
  const [inView, setInView] = useState(true);

  const url = clip?.url ?? null;
  const isApple = clip?.source === "apple";
  const [mode, setMode] = useState<PlaybackMode>(() => (isApple ? "mse" : "direct"));
  const [armed, setArmed] = useState(() => (url ? hasCachedClipBuffer(url) : false));

  // Reset per-clip ready/mode state whenever the clip changes; delay uncached
  // video fetches slightly so spam-skipping doesn't saturate the network pool.
  useEffect(() => {
    setReady(false);
    setMode(isApple ? "mse" : "direct");
    if (!url) {
      setArmed(false);
      return;
    }
    if (hasCachedClipBuffer(url)) {
      setArmed(true);
      return;
    }
    setArmed(false);
    const timer = window.setTimeout(() => setArmed(true), 160);
    return () => window.clearTimeout(timer);
  }, [url, isApple]);

  // Optional viewport visibility gate so offscreen headers/panels don't burn CPU/GPU.
  useEffect(() => {
    if (!pauseOffscreen) {
      setInView(true);
      return;
    }
    const el = hostRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => setInView(Boolean(entry?.isIntersecting)),
      { threshold: 0.01 }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [pauseOffscreen, url]);

  const shouldPlay = active && inView && mode !== "failed";
  const shouldPlayRef = useRef(shouldPlay);
  shouldPlayRef.current = shouldPlay;

  const handleDecodeFailure = (): void => {
    setReady(false);
    setMode((prev) => (prev === "mse" ? "direct" : "failed"));
  };

  // Apple's fragmented MP4 streams through MediaSource; if MSE fails (common on
  // some WebKitGTK/GStreamer builds), step down to direct <video src> before
  // falling back to the static cover.
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !url || !armed || mode !== "mse") return;
    return playFragmented(
      v,
      url,
      () => visibleActivity.getSnapshot() && shouldPlayRef.current,
      handleDecodeFailure
    );
  }, [url, armed, mode]);

  // Watchdog: if MSE stays unready while active (e.g. WebKitGTK MSE stall on
  // Apple's edit-list fMP4), fall back to direct <video src> automatically.
  useEffect(() => {
    if (!url || !armed || mode !== "mse" || ready || !shouldPlay) return;
    const timer = window.setTimeout(() => {
      setMode((prev) => (prev === "mse" ? "direct" : prev));
    }, MSE_FALLBACK_MS);
    return () => window.clearTimeout(timer);
  }, [url, armed, mode, ready, shouldPlay]);

  // Pause automatically when window is hidden/minimized, paused, or scrolled out of view.
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !url || !armed || mode === "failed") return;
    return visibleActivity.registerVideo(v, () => shouldPlay);
  }, [url, armed, mode, shouldPlay]);

  if (!url || !armed || mode === "failed") return null;

  const markReady = (el: HTMLVideoElement): void => {
    if (!ready && el.readyState >= 2 && (el.videoWidth > 0 || el.currentTime > 0)) {
      setReady(true);
    }
  };

  const handleEnded = (el: HTMLVideoElement): void => {
    if (mode !== "direct" || !isApple) return;
    // Direct playback of Apple's fMP4 may start past 0s; loop back to its first seekable frame.
    const start = el.seekable.length ? el.seekable.start(0) : 0;
    try {
      el.currentTime = start;
    } catch {
      // ignore if tearing down
    }
    if (visibleActivity.getSnapshot() && shouldPlayRef.current) {
      void el.play().catch(() => undefined);
    }
  };

  return (
    <div
      ref={hostRef}
      className={`absolute inset-0 z-[1] pointer-events-none rounded-[inherit] ${unclipped ? "" : "overflow-hidden"} ${className}`}
    >
      <video
        key={`${url}|${mode}`}
        ref={videoRef}
        src={mode === "direct" ? url : undefined}
        loop={mode === "direct" && !isApple}
        muted
        playsInline
        preload="auto"
        aria-hidden="true"
        onLoadedData={(e) => markReady(e.currentTarget)}
        onCanPlay={(e) => markReady(e.currentTarget)}
        onPlaying={(e) => markReady(e.currentTarget)}
        onTimeUpdate={(e) => markReady(e.currentTarget)}
        onEnded={(e) => handleEnded(e.currentTarget)}
        onError={handleDecodeFailure}
        className={`w-full h-full object-cover rounded-[inherit] transform-gpu transition-opacity duration-500 ease-out ${
          ready ? readyClassName : "opacity-0"
        } ${videoClassName || "scale-[1.01]"}`}
      />
    </div>
  );
}
