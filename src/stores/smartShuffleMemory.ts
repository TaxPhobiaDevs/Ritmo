/**
 * Persistent per-playlist Smart Shuffle memory (device-only, account-scoped).
 *
 * Solves Spotify Smart Shuffle's biggest recurring complaint ("echo chamber"):
 *  - Remembers tracks already recommended on a playlist for 14 days so tomorrow's
 *    session surfaces fresh music instead of repeating the same 8 suggestions.
 *  - Persists explicit "-" dismissals (by id, recording key, and faded artist
 *    weight) across app restarts so rejected songs don't sneak back in.
 */
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { storage } from "../lib/persist";
import { artistKey, recordingKey } from "../lib/radio-filter";
import { DAY_MS, fadedCount } from "../lib/recs/taste";
import type { Track } from "../types";

export const SHOWN_COOLDOWN_MS = 14 * DAY_MS;
export const DISMISSED_KEEP_MS = 90 * DAY_MS;
export const DISMISSED_ARTIST_HALF_LIFE_MS = 30 * DAY_MS;

const MAX_CONTEXTS = 30;
const MAX_SHOWN_PER_CONTEXT = 80;
const MAX_DISMISSED_PER_CONTEXT = 120;
const MAX_ARTISTS_PER_CONTEXT = 60;

interface FadedArtist {
  n: number;
  at: number;
}

export interface ContextSmartMemory {
  updatedAt: number;
  /** trackId -> epoch ms when suggested on this playlist */
  shown: Record<string, number>;
  /** trackId -> epoch ms when dismissed with "-" */
  dismissed: Record<string, number>;
  /** recordingKey -> epoch ms when dismissed with "-" */
  dismissedKeys: Record<string, number>;
  /** normalized artistKey -> faded dismissal count */
  dismissedArtists: Record<string, FadedArtist>;
}

export interface ActiveContextMemory {
  recentShownIds: Set<string>;
  dismissedIds: Set<string>;
  dismissedKeys: Set<string>;
  dismissedArtistWeights: Map<string, number>;
}

interface SmartShuffleMemoryState {
  byContext: Record<string, ContextSmartMemory>;
  recordShown(contextKey: string, tracks: readonly Track[], now?: number): void;
  recordDismissed(contextKey: string, track: Track, now?: number): void;
  unblockTrack(contextKey: string, track: Track): void;
  clearAll(): void;
}

function emptyContext(now: number): ContextSmartMemory {
  return { updatedAt: now, shown: {}, dismissed: {}, dismissedKeys: {}, dismissedArtists: {} };
}

function pruneMap(map: Record<string, number>, maxAgeMs: number, maxEntries: number, now: number): Record<string, number> {
  const entries = Object.entries(map)
    .filter(([, at]) => typeof at === "number" && now - at < maxAgeMs)
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxEntries);
  return Object.fromEntries(entries);
}

function pruneArtists(map: Record<string, FadedArtist>, now: number): Record<string, FadedArtist> {
  const entries = Object.entries(map)
    .map(([k, v]) => [k, { n: fadedCount(v, now, DISMISSED_ARTIST_HALF_LIFE_MS), at: now }] as const)
    .filter(([, v]) => v.n >= 0.15)
    .sort((a, b) => b[1].n - a[1].n)
    .slice(0, MAX_ARTISTS_PER_CONTEXT);
  return Object.fromEntries(entries);
}

function pruneContexts(byContext: Record<string, ContextSmartMemory>): Record<string, ContextSmartMemory> {
  const keys = Object.keys(byContext);
  if (keys.length <= MAX_CONTEXTS) return byContext;
  const keep = new Set(
    keys
      .sort((a, b) => (byContext[b]?.updatedAt ?? 0) - (byContext[a]?.updatedAt ?? 0))
      .slice(0, MAX_CONTEXTS)
  );
  return Object.fromEntries(Object.entries(byContext).filter(([k]) => keep.has(k)));
}

export const useSmartShuffleMemory = create<SmartShuffleMemoryState>()(
  persist(
    (set, get) => ({
      byContext: {},

      recordShown(contextKey, tracks, now = Date.now()) {
        if (!contextKey || !tracks.length) return;
        const cur = get().byContext[contextKey] ?? emptyContext(now);
        const shown = { ...cur.shown };
        for (const t of tracks) {
          if (t?.id) shown[t.id] = now;
        }
        const nextCtx: ContextSmartMemory = {
          ...cur,
          updatedAt: now,
          shown: pruneMap(shown, SHOWN_COOLDOWN_MS, MAX_SHOWN_PER_CONTEXT, now),
        };
        set({ byContext: pruneContexts({ ...get().byContext, [contextKey]: nextCtx }) });
      },

      recordDismissed(contextKey, track, now = Date.now()) {
        if (!contextKey || !track?.id) return;
        const cur = get().byContext[contextKey] ?? emptyContext(now);
        const dismissed = { ...cur.dismissed, [track.id]: now };
        const dismissedKeys = { ...cur.dismissedKeys };
        const rk = recordingKey(track.title, track.artist);
        if (rk) dismissedKeys[rk] = now;
        const dismissedArtists = { ...cur.dismissedArtists };
        const ak = artistKey(track.artist);
        if (ak) {
          const prev = fadedCount(dismissedArtists[ak], now, DISMISSED_ARTIST_HALF_LIFE_MS);
          dismissedArtists[ak] = { n: prev + 1, at: now };
        }
        const nextCtx: ContextSmartMemory = {
          ...cur,
          updatedAt: now,
          dismissed: pruneMap(dismissed, DISMISSED_KEEP_MS, MAX_DISMISSED_PER_CONTEXT, now),
          dismissedKeys: pruneMap(dismissedKeys, DISMISSED_KEEP_MS, MAX_DISMISSED_PER_CONTEXT, now),
          dismissedArtists: pruneArtists(dismissedArtists, now),
        };
        set({ byContext: pruneContexts({ ...get().byContext, [contextKey]: nextCtx }) });
      },

      unblockTrack(contextKey, track) {
        if (!contextKey || !track?.id) return;
        const cur = get().byContext[contextKey];
        if (!cur) return;
        const dismissed = { ...cur.dismissed };
        delete dismissed[track.id];
        const dismissedKeys = { ...cur.dismissedKeys };
        const rk = recordingKey(track.title, track.artist);
        if (rk) delete dismissedKeys[rk];
        set({
          byContext: {
            ...get().byContext,
            [contextKey]: { ...cur, dismissed, dismissedKeys },
          },
        });
      },

      clearAll() {
        set({ byContext: {} });
      },
    }),
    {
      name: "smart-shuffle-memory",
      storage: createJSONStorage(() => storage),
    }
  )
);

/** Read active (non-expired) memory sets for a playlist context. */
export function readContextMemory(contextKey: string | null, now = Date.now()): ActiveContextMemory {
  const recentShownIds = new Set<string>();
  const dismissedIds = new Set<string>();
  const dismissedKeys = new Set<string>();
  const dismissedArtistWeights = new Map<string, number>();

  if (!contextKey) return { recentShownIds, dismissedIds, dismissedKeys, dismissedArtistWeights };
  const entry = useSmartShuffleMemory.getState().byContext[contextKey];
  if (!entry) return { recentShownIds, dismissedIds, dismissedKeys, dismissedArtistWeights };

  for (const [id, at] of Object.entries(entry.shown ?? {})) {
    if (now - at < SHOWN_COOLDOWN_MS) recentShownIds.add(id);
  }
  for (const [id, at] of Object.entries(entry.dismissed ?? {})) {
    if (now - at < DISMISSED_KEEP_MS) dismissedIds.add(id);
  }
  for (const [rk, at] of Object.entries(entry.dismissedKeys ?? {})) {
    if (now - at < DISMISSED_KEEP_MS) dismissedKeys.add(rk);
  }
  for (const [ak, faded] of Object.entries(entry.dismissedArtists ?? {})) {
    const w = fadedCount(faded, now, DISMISSED_ARTIST_HALF_LIFE_MS);
    if (w >= 0.15) dismissedArtistWeights.set(ak, w);
  }

  return { recentShownIds, dismissedIds, dismissedKeys, dismissedArtistWeights };
}
