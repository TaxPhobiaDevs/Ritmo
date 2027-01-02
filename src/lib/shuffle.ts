/**
 * Spotify-style Shuffle & Smart Shuffle pure algorithms.
 *
 * Implements Spotify's two shuffle modes:
 *  - "fewer-repeats" (Spotify default): generates K candidate artist-spread
 *    permutations and picks the freshest one relative to recent listening history,
 *    so recently played tracks are pushed away from the front of the queue and
 *    songs by the same artist don't clump together.
 *  - "standard": unbiased Fisher-Yates uniform permutation.
 *
 * Also provides pure helpers for non-destructive Smart Shuffle track splicing
 * (1 recommended track every ~3 context tracks) and transient flag stripping.
 */
import type { Track } from "../types";
import { artistKey } from "./radio-filter";

export type ShuffleStyle = "fewer-repeats" | "standard";
export type SmartShuffleVibe = "balanced" | "familiar" | "discovery";

export const SHUFFLE_STYLE_LABEL: Record<ShuffleStyle, string> = {
  "fewer-repeats": "Fewer repeats",
  standard: "Standard",
};

export const SMART_SHUFFLE_VIBE_LABEL: Record<SmartShuffleVibe, string> = {
  balanced: "Balanced",
  familiar: "Familiar",
  discovery: "Discovery",
};

/** Default ratio for Smart Shuffle: 1 recommendation every 3 playlist tracks. */
export const SMART_SHUFFLE_INTERVAL = 3;
/** First Smart Shuffle track appears after this many upcoming playlist tracks. */
export const SMART_SHUFFLE_FIRST_OFFSET = 2;

/**
 * Vibe-aware Smart Shuffle insertion cadence:
 * - Familiar: 1 recommendation every 4 playlist tracks (~20%)
 * - Balanced: 1 recommendation every 3 playlist tracks (~25%, Spotify default)
 * - Discovery: 1 recommendation every 2 playlist tracks (~33%, first after 1 track)
 */
export function smartShuffleCadence(vibe: SmartShuffleVibe = "balanced"): { interval: number; firstOffset: number } {
  if (vibe === "discovery") return { interval: 2, firstOffset: 1 };
  if (vibe === "familiar") return { interval: 4, firstOffset: 3 };
  return { interval: SMART_SHUFFLE_INTERVAL, firstOffset: SMART_SHUFFLE_FIRST_OFFSET };
}

export interface ShuffleOptions {
  style: ShuffleStyle;
  /** Recently played track ids, newest first (e.g. useLibrary.history). */
  recentHistoryIds?: readonly string[];
  /** Artist key of the track currently playing, to avoid back-to-back same artist. */
  anchorArtist?: string;
  /** Number of candidate orders scored in fewer-repeats mode. */
  candidateCount?: number;
  rng?: () => number;
}

const DEFAULT_CANDIDATES = 12;
const SCORING_WINDOW = 40;
const RECENCY_HALF_LIFE_RANK = 15;
const POSITION_DECAY = 10;

/** Canonical artist grouping key for a track (matches radio-filter normalization). */
export function trackArtistGroup(track: Pick<Track, "id" | "artist" | "artistId">): string {
  if (track.artistId) return track.artistId;
  const key = artistKey(track.artist ?? "");
  return key || track.id;
}

/** Remove transient Smart Shuffle metadata before saving a track to Library/History/Rooms. */
export function stripSmartFlag(track: Track): Track {
  if (!track.smartShuffle) return track;
  const { smartShuffle: _removed, ...clean } = track;
  return clean;
}

/** Unbiased Fisher-Yates shuffle (O(N)). */
export function standardShuffle<T>(items: readonly T[], rng: () => number = Math.random): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Artist-spread shuffle (Fiedler 2007 / Spotify Labs 2014 circular spacing):
 * Groups tracks by artist, shuffles within each group, and spaces each artist's
 * m tracks around the unit circle [0, 1) with a random starting offset and
 * bounded jitter (±0.2 / m). Single-track artists receive uniform [0, 1) keys.
 *
 * Because cutting the circle at 0 never decreases linear distance between
 * adjacent points, two tracks by the same artist stay separated by at least
 * 0.6 / m in key space without boundary bias or retry loops.
 */
export function artistSpreadShuffle(tracks: readonly Track[], rng: () => number = Math.random): Track[] {
  if (tracks.length <= 1) return [...tracks];

  const groups = new Map<string, Track[]>();
  for (const t of tracks) {
    const key = trackArtistGroup(t);
    const list = groups.get(key);
    if (list) list.push(t);
    else groups.set(key, [t]);
  }

  const placed: Array<{ track: Track; pos: number }> = [];
  for (const group of groups.values()) {
    const shuffled = standardShuffle(group, rng);
    const m = shuffled.length;
    if (m === 1) {
      placed.push({ track: shuffled[0], pos: rng() });
      continue;
    }
    const offset = rng();
    const step = 1 / m;
    const maxJitter = 0.2 * step;
    for (let i = 0; i < m; i++) {
      const jitter = (rng() * 2 - 1) * maxJitter;
      const wrapped = (((offset + i * step + jitter) % 1) + 1) % 1;
      placed.push({ track: shuffled[i], pos: wrapped });
    }
  }

  placed.sort((a, b) => a.pos - b.pos);
  return placed.map((p) => p.track);
}

/**
 * Spotify "Fewer Repeats" shuffle:
 * Generates K random artist-spread candidate sequences and selects the one with
 * the lowest freshness penalty against recent listening history (plus a mild
 * penalty if the first upcoming track shares an artist with the playing track).
 */
export function fewerRepeatsShuffle(
  tracks: readonly Track[],
  recentHistoryIds: readonly string[] = [],
  opts: { anchorArtist?: string; candidateCount?: number; rng?: () => number } = {}
): Track[] {
  const rng = opts.rng ?? Math.random;
  if (tracks.length <= 1) return [...tracks];

  const recencyRank = new Map<string, number>();
  for (let i = 0; i < recentHistoryIds.length; i++) {
    const id = recentHistoryIds[i];
    if (!recencyRank.has(id)) recencyRank.set(id, i);
  }

  const anchor = opts.anchorArtist || "";
  if (recencyRank.size === 0 && !anchor) {
    return artistSpreadShuffle(tracks, rng);
  }

  const candidates = Math.max(1, opts.candidateCount ?? DEFAULT_CANDIDATES);
  const windowSize = Math.min(tracks.length, SCORING_WINDOW);

  let bestOrder: Track[] = [];
  let lowestPenalty = Number.POSITIVE_INFINITY;

  for (let c = 0; c < candidates; c++) {
    const candidate = artistSpreadShuffle(tracks, rng);
    let penalty = 0;

    if (anchor && trackArtistGroup(candidate[0]) === anchor) {
      // Discourage starting immediately with the exact same artist currently playing.
      penalty += 0.45;
    }

    for (let i = 0; i < windowSize; i++) {
      const rank = recencyRank.get(candidate[i].id);
      if (rank !== undefined) {
        const recencyWeight = Math.pow(0.5, rank / RECENCY_HALF_LIFE_RANK);
        const positionWeight = Math.exp(-i / POSITION_DECAY);
        penalty += recencyWeight * positionWeight;
      }
    }

    if (penalty < lowestPenalty) {
      lowestPenalty = penalty;
      bestOrder = candidate;
    }
  }

  return bestOrder;
}

/** Main entry point used by the player store. */
export function shuffleTracks(tracks: readonly Track[], opts: ShuffleOptions): Track[] {
  const rng = opts.rng ?? Math.random;
  if (tracks.length <= 1) return [...tracks];
  if (opts.style === "standard") return standardShuffle(tracks, rng);
  return fewerRepeatsShuffle(tracks, opts.recentHistoryIds ?? [], {
    anchorArtist: opts.anchorArtist,
    candidateCount: opts.candidateCount,
    rng,
  });
}

/**
 * Picks a starting index when launching a collection directly with Shuffle.
 * In "standard" mode, uniform random. In "fewer-repeats" mode, draws K random
 * candidates and picks the one least recently played.
 */
export function pickFreshStartIndex(
  tracks: readonly Track[],
  style: ShuffleStyle,
  recentHistoryIds: readonly string[] = [],
  rng: () => number = Math.random
): number {
  if (tracks.length <= 1) return 0;
  if (style === "standard" || recentHistoryIds.length === 0) {
    return Math.floor(rng() * tracks.length);
  }

  const recencyRank = new Map<string, number>();
  for (let i = 0; i < recentHistoryIds.length; i++) {
    if (!recencyRank.has(recentHistoryIds[i])) recencyRank.set(recentHistoryIds[i], i);
  }

  const draws = Math.min(tracks.length, DEFAULT_CANDIDATES);
  let bestIdx = Math.floor(rng() * tracks.length);
  let lowestPenalty = Number.POSITIVE_INFINITY;

  for (let d = 0; d < draws; d++) {
    const idx = Math.floor(rng() * tracks.length);
    const rank = recencyRank.get(tracks[idx].id);
    const penalty = rank === undefined ? 0 : Math.pow(0.5, rank / RECENCY_HALF_LIFE_RANK);
    if (penalty < lowestPenalty) {
      lowestPenalty = penalty;
      bestIdx = idx;
      if (penalty === 0) break;
    }
  }

  return bestIdx;
}

export type SmartSlotAffinityFn = (cand: Track, prev: Track, next: Track | undefined) => number;

/**
 * Interleaves Smart Shuffle recommendations into upcoming user tracks without
 * placing two recommendations back-to-back and without disturbing existing
 * Smart Shuffle tracks already spaced in the queue.
 *
 * When `slotAffinity` is provided, each slot chooses the candidate that best
 * transitions between its immediate neighbors (back-to-back taste + cached
 * BPM/loudness smoothness) while avoiding same-artist neighbors and respecting
 * the global ranking order.
 */
export function spliceSmartRecommendations(
  upcomingOwn: readonly Track[],
  recommendations: readonly Track[],
  opts: {
    interval?: number;
    firstOffset?: number;
    leadingContextCount?: number;
    slotAffinity?: SmartSlotAffinityFn;
  } = {}
): { tracks: Track[]; inserted: number } {
  if (recommendations.length === 0 || upcomingOwn.length === 0) {
    return { tracks: [...upcomingOwn], inserted: 0 };
  }

  const interval = Math.max(1, opts.interval ?? SMART_SHUFFLE_INTERVAL);
  const firstOffset = Math.max(1, opts.firstOffset ?? SMART_SHUFFLE_FIRST_OFFSET);

  const hasExistingSmart = upcomingOwn.some((t) => t.smartShuffle === true);
  let nextThreshold = hasExistingSmart ? interval : firstOffset;
  let contextSinceLastSmart = opts.leadingContextCount ?? 0;

  const remaining = [...recommendations];
  const out: Track[] = [];
  let inserted = 0;

  /** Pick the best recommendation for the slot between prevTrack and nextTrack. */
  const pickForSlot = (prevTrack: Track, nextTrack: Track | undefined): Track | undefined => {
    if (!remaining.length) return undefined;
    const prevArtist = trackArtistGroup(prevTrack);
    const nextArtist = nextTrack ? trackArtistGroup(nextTrack) : "";

    if (!opts.slotAffinity) {
      const idealIdx = remaining.findIndex((cand) => {
        const ca = trackArtistGroup(cand);
        return ca !== prevArtist && (!nextArtist || ca !== nextArtist);
      });
      const idx = idealIdx >= 0 ? idealIdx : 0;
      return remaining.splice(idx, 1)[0];
    }

    let bestIdx = 0;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i];
      const ca = trackArtistGroup(cand);
      const clashes = ca === prevArtist || (nextArtist !== "" && ca === nextArtist);
      // Preserve global rank priority (small decay by index) while rewarding smooth local transitions.
      const score = (clashes ? -100 : 0) + opts.slotAffinity(cand, prevTrack, nextTrack) - i * 0.15;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    return remaining.splice(bestIdx, 1)[0];
  };

  for (let i = 0; i < upcomingOwn.length; i++) {
    const item = upcomingOwn[i];
    out.push(item);

    if (item.smartShuffle) {
      contextSinceLastSmart = 0;
      nextThreshold = interval;
      continue;
    }

    contextSinceLastSmart++;
    // Never insert right before an existing smart track (prevents back-to-back recommendations).
    const nextItem = upcomingOwn[i + 1];
    const nextIsSmart = nextItem?.smartShuffle === true;
    if (contextSinceLastSmart >= nextThreshold && !nextIsSmart && remaining.length > 0) {
      const rec = pickForSlot(item, nextItem);
      if (rec) {
        out.push(rec.smartShuffle ? rec : { ...rec, smartShuffle: true });
        inserted++;
        contextSinceLastSmart = 0;
        nextThreshold = interval;
      }
    }
  }

  return { tracks: out, inserted };
}
