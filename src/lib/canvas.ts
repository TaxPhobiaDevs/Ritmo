/**
 * Canvas lookup hooks & fragmented MP4 playback — resolves looping video artwork
 * for tracks and albums off the render path, only when the user opted in and
 * reduced-motion is off.
 */
import { useEffect, useState } from "react";
import { useSettings } from "../stores/settings";
import type { Track } from "../types";

export interface CanvasClip {
  url: string;
  /** "apple" clips play through playFragmented, the rest as a plain src */
  source: string;
}

const FRONTEND_CACHE_MAX = 64;
const TRACK_LOOKUP_DEBOUNCE_MS = 300;
const MEDIA_BUFFER_MAX_CLIPS = 3;
const MEDIA_BUFFER_MAX_BYTES = 16 * 1024 * 1024;
const trackCanvasCache = new Map<string, CanvasClip | null>();
const albumCanvasCache = new Map<string, CanvasClip | null>();
const mediaBufferCache = new Map<string, ArrayBuffer>();
const mediaBufferInFlight = new Map<string, Promise<ArrayBuffer | null>>();

export function hasCachedClipBuffer(url: string): boolean {
  return mediaBufferCache.has(url);
}

function getSharedClipBuffer(url: string): Promise<ArrayBuffer | null> {
  const cached = mediaBufferCache.get(url);
  if (cached) {
    mediaBufferCache.delete(url);
    mediaBufferCache.set(url, cached);
    return Promise.resolve(cached);
  }
  const existing = mediaBufferInFlight.get(url);
  if (existing) return existing;

  const pending = (async (): Promise<ArrayBuffer | null> => {
    try {
      const res = await fetch(url);
      if (!res.ok) return null;
      const buf = await res.arrayBuffer();
      if (buf.byteLength === 0 || buf.byteLength > MEDIA_BUFFER_MAX_BYTES) return buf.byteLength > 0 ? buf : null;
      mediaBufferCache.delete(url);
      mediaBufferCache.set(url, buf);
      while (mediaBufferCache.size > MEDIA_BUFFER_MAX_CLIPS) {
        const oldest = mediaBufferCache.keys().next().value;
        if (oldest === undefined) break;
        mediaBufferCache.delete(oldest);
      }
      return buf;
    } catch {
      return null;
    }
  })().finally(() => {
    mediaBufferInFlight.delete(url);
  });

  mediaBufferInFlight.set(url, pending);
  return pending;
}

function cacheGet(map: Map<string, CanvasClip | null>, key: string): CanvasClip | null | undefined {
  if (!map.has(key)) return undefined;
  const value = map.get(key) ?? null;
  map.delete(key);
  map.set(key, value);
  return value;
}

function cacheSet(map: Map<string, CanvasClip | null>, key: string, value: CanvasClip | null): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > FRONTEND_CACHE_MAX) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** Reactive check: animated artwork is enabled AND neither app nor OS asks for reduced motion. */
export function useAnimatedArtworkEnabled(): boolean {
  const animatedCanvas = useSettings((s) => s.animatedCanvas);
  const reduceAnimation = useSettings((s) => s.reduceAnimation);
  const [osReducedMotion, setOsReducedMotion] = useState(
    () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true
  );

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setOsReducedMotion(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  return animatedCanvas && !reduceAnimation && !osReducedMotion;
}

export function useCanvas(track: Track | null): CanvasClip | null {
  const enabled = useAnimatedArtworkEnabled();
  const trackKey =
    enabled && track && !track.localPath && !track.id.startsWith("local:") && track.thumb
      ? `${track.id}|${track.title}|${track.artist}|${track.album ?? ""}`
      : null;

  const [clip, setClip] = useState<CanvasClip | null>(() => (trackKey ? (cacheGet(trackCanvasCache, trackKey) ?? null) : null));

  useEffect(() => {
    if (!trackKey || !track) {
      setClip(null);
      return;
    }
    const cached = cacheGet(trackCanvasCache, trackKey);
    if (cached !== undefined) {
      setClip(cached);
      return;
    }
    let cancelled = false;
    setClip(null);
    // Debounce uncached track lookups so spam-skipping doesn't flood Apple/Tidal
    // or starve cover images and metadata on the track the user lands on.
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      window.ritmo
        ?.getCanvas({ title: track.title, artist: track.artist, album: track.album })
        .then((hit) => {
          const next = hit?.url ? { url: String(hit.url), source: String(hit.source ?? "") } : null;
          cacheSet(trackCanvasCache, trackKey, next);
          if (!cancelled) setClip(next);
        })
        .catch(() => undefined);
    }, TRACK_LOOKUP_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [trackKey]);

  return clip;
}

export function useAlbumCanvas(album?: string | null, artist?: string | null): CanvasClip | null {
  const enabled = useAnimatedArtworkEnabled();
  const albumName = album?.trim() ?? "";
  const artistName = artist?.trim() ?? "";
  const albumKey = enabled && albumName && artistName ? `${albumName.toLowerCase()}|${artistName.toLowerCase()}` : null;

  const [clip, setClip] = useState<CanvasClip | null>(() => (albumKey ? (cacheGet(albumCanvasCache, albumKey) ?? null) : null));

  useEffect(() => {
    if (!albumKey) {
      setClip(null);
      return;
    }
    const cached = cacheGet(albumCanvasCache, albumKey);
    if (cached !== undefined) {
      setClip(cached);
      return;
    }
    let cancelled = false;
    setClip(null);
    window.ritmo
      ?.getAlbumCanvas?.({ album: albumName, artist: artistName })
      .then((hit) => {
        const next = hit?.url ? { url: String(hit.url), source: String(hit.source ?? "") } : null;
        cacheSet(albumCanvasCache, albumKey, next);
        if (!cancelled) setClip(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [albumKey, albumName, artistName]);

  return clip;
}

const FRAGMENTED_MIME_CANDIDATES = [
  'video/mp4; codecs="avc1.640020"',
  'video/mp4; codecs="avc1.64001f"',
  'video/mp4; codecs="avc1.4d401f"',
  'video/mp4; codecs="avc1.42E01E"',
  "video/mp4",
] as const;

function pickFragmentedMime(Source: typeof MediaSource): string | null {
  if (typeof Source.isTypeSupported !== "function") return FRAGMENTED_MIME_CANDIDATES[0];
  for (const mime of FRAGMENTED_MIME_CANDIDATES) {
    try {
      if (Source.isTypeSupported(mime)) return mime;
    } catch {
      // try next candidate
    }
  }
  return null;
}

/**
 * Apple's motion clips are one fragmented MP4 (main finds it in their HLS
 * playlist), and a plain src can't loop one: its timeline starts ten seconds
 * in, so a loop back to 0 lands where there is no picture. Media Source can:
 * the file streams in while it plays, and every loop goes back to its first
 * frame. Returns the cleanup. iPhones only have the managed kind, which stays
 * closed unless the video gives up AirPlay; with neither (or when the platform
 * lacks H.264 MSE support, e.g. missing GStreamer codecs on Linux), onError
 * fires and the still art stays.
 */
export function playFragmented(
  video: HTMLVideoElement,
  url: string,
  canPlay: () => boolean = () => true,
  onError?: () => void
): () => void {
  const managed = (globalThis as { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource;
  const Source = typeof MediaSource !== "undefined" ? MediaSource : managed;
  if (!Source) {
    onError?.();
    return () => undefined;
  }
  const mime = pickFragmentedMime(Source);
  if (!mime) {
    onError?.();
    return () => undefined;
  }
  if (Source === managed) video.disableRemotePlayback = true;
  const source = new Source();
  const abort = new AbortController();
  let disposed = false;
  const src = URL.createObjectURL(source);
  const first = (): number => (video.buffered.length ? video.buffered.start(0) : 0);
  const fail = (): void => {
    if (!disposed) onError?.();
  };
  const restart = (): void => {
    if (disposed) return;
    try {
      video.currentTime = first();
    } catch {
      // ignore if media is tearing down
    }
    if (canPlay()) void video.play().catch(() => undefined);
  };
  video.addEventListener("ended", restart);
  source.addEventListener(
    "sourceopen",
    async () => {
      try {
        const fullBuffer = await getSharedClipBuffer(url);
        if (!fullBuffer) {
          fail();
          return;
        }
        if (disposed || source.readyState !== "open") return;
        const buffer = source.addSourceBuffer(mime);
        const bytes = new Uint8Array(fullBuffer);
        // Append in 512 KB slices so the first frame decodes immediately without
        // blocking the main thread or hitting SourceBuffer quota spikes.
        const SLICE = 512 * 1024;
        let started = false;
        for (let offset = 0; offset < bytes.byteLength; offset += SLICE) {
          if (disposed || source.readyState !== "open") return;
          buffer.appendBuffer(bytes.subarray(offset, Math.min(offset + SLICE, bytes.byteLength)));
          await new Promise<void>((resolve, reject) => {
            const onEnd = () => {
              buffer.removeEventListener("error", onErr);
              resolve();
            };
            const onErr = () => {
              buffer.removeEventListener("updateend", onEnd);
              reject(new Error("SourceBuffer error"));
            };
            buffer.addEventListener("updateend", onEnd, { once: true });
            buffer.addEventListener("error", onErr, { once: true });
          });
          if (disposed) return;
          const start = first();
          if (video.currentTime < start) video.currentTime = start;
          if (!started && video.buffered.length > 0) {
            started = true;
            if (canPlay() && video.paused) void video.play().catch(() => undefined);
          }
        }
        if (!disposed && source.readyState === "open") source.endOfStream();
      } catch {
        if (!disposed && !abort.signal.aborted) fail();
      }
    },
    { once: true }
  );
  video.src = src;
  return () => {
    disposed = true;
    abort.abort();
    video.removeEventListener("ended", restart);
    URL.revokeObjectURL(src);
  };
}
