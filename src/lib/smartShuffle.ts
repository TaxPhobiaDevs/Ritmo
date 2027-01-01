/**
 * Smart Shuffle v2 engine — mirrors Spotify's Smart Shuffle on top of Ritmo's
 * YouTube Music bridge and local taste signals.
 *
 * How it selects recommendations:
 *  1. Profiles the active playlist (core artists, duration pacing, studio vs live/remix).
 *  2. Queries 4 representative playlist seeds in parallel via YouTube Music radio
 *     and computes multi-seed consensus (tracks nominated by multiple seeds rise
 *     sharply — our closest proxy to Spotify's playlist co-occurrence graph).
 *  3. Enriches candidates with ArtistBundle data (12h-cached "Fans might also like"
 *     related artists + missing top songs from core playlist artists).
 *  4. Ranks candidates using playlist consensus + Ritmo's real local taste signals
 *     (Liked Songs / other playlists, followed artists, listening journal, skip
 *     penalties, Home "Not interested" hides, and session +/-/30s-skip feedback).
 *  5. Splices non-destructively at ~1:3 ratio while avoiding same-artist neighbors.
 */
import { create } from "zustand";
import { autoplayTail, canSmartShuffleContext, isRadioSeed, usePlayer } from "../stores/player";
import { useHomeEngagement, hiddenNow } from "../stores/homeEngagement";
import { useJournal } from "../stores/journal";
import { useLibrary } from "../stores/library";
import { useListening } from "../stores/listening";
import { useSettings } from "../stores/settings";
import { useUI } from "../stores/ui";
import { inRoom } from "../stores/room";
import type { RadioPage, Track } from "../types";
import { requireBridge } from "./bridge";
import { shortTitle } from "./format";
import { artistKey, recordingKey } from "./radio-filter";
import { getArtistBundle, peekBundle } from "./recs/candidates";
import { DAY_MS, fadedCount, latelyByArtist } from "./recs/taste";
import { SMART_SHUFFLE_FIRST_OFFSET, SMART_SHUFFLE_INTERVAL, stripSmartFlag } from "./shuffle";
import {
  buildPlaylistProfile,
  rankSmartCandidates,
  selectRepresentativeSeeds,
  type PersonalSignals,
  type RadioSourceBatch,
} from "./smartShuffleRank";

/** Refill when fewer upcoming Smart Shuffle tracks remain ahead. */
const LOW_WATER_SMART = 3;
/** Recommendations requested per micro-batch (~24 playlist tracks covered). */
const BATCH_LIMIT = 8;
/** Representative playlist seeds queried in parallel per batch for multi-seed consensus. */
const SEEDS_PER_BATCH = 4;
/** Core playlist artist bundles consulted per batch (12h cached in useBundleCache). */
const ARTIST_BUNDLES_PER_BATCH = 3;
/** Cooldown after an empty/offline fetch so we never spin in a tight loop. */
const RETRY_AFTER_MS = 30_000;

export const useSmartShuffleInfo = create<{ loading: boolean }>(() => ({
  loading: false,
}));

let generation = 0;
let inflight: Promise<void> | null = null;
let failedAt = 0;
let started = false;
let lastContext = -1;
let lastSmartActive = false;
let notifiedEmptyForGen = -1;

/** Seeds already queried in the current context so subsequent batches sample fresh corners of the playlist. */
const usedSeedIds = new Set<string>();
/** Continuation tokens per seed id for multi-page paging if a small playlist exhausts unique seeds. */
const seedTokens = new Map<string, string | null>();
/** Track ids / recording keys already injected in this context (prevents re-injecting the same song). */
const injectedIds = new Set<string>();
const injectedKeys = new Set<string>();

/** Session-scoped explicit & implicit feedback. */
const dismissedIds = new Set<string>();
const dismissedKeys = new Set<string>();
const dismissedArtistCounts = new Map<string, number>();
const positiveSeedTracks: Track[] = [];

function addKeys(tracks: readonly Track[], ids: Set<string>, keys: Set<string>): void {
  for (const t of tracks) {
    if (!t?.id) continue;
    ids.add(t.id);
    const key = recordingKey(t.title, t.artist);
    if (key) keys.add(key);
  }
}

function resetContext(): void {
  generation += 1;
  failedAt = 0;
  usedSeedIds.clear();
  seedTokens.clear();
  injectedIds.clear();
  injectedKeys.clear();
}

/** Count upcoming Smart Shuffle tracks and user tracks in the active queue window. */
function upcomingCounts(): { smartAhead: number; ownAhead: number } {
  const p = usePlayer.getState();
  const end = p.queue.length - autoplayTail(p);
  let smartAhead = 0;
  let ownAhead = 0;
  for (let i = p.index + 1; i < end; i++) {
    if (p.queue[i]?.smartShuffle) smartAhead++;
    else ownAhead++;
  }
  return { smartAhead, ownAhead };
}

/** Whether Smart Shuffle should fetch and splice another micro-batch right now. */
function wantsMore(): boolean {
  const p = usePlayer.getState();
  if (!p.shuffle || !p.smartShuffle || inRoom()) return false;
  if (!useSettings.getState().smartShuffleEnabled) return false;
  if (!canSmartShuffleContext(p.playingFrom, p.queue)) return false;
  if (Date.now() - failedAt < RETRY_AFTER_MS) return false;
  const { smartAhead, ownAhead } = upcomingCounts();
  const capacity =
    ownAhead < SMART_SHUFFLE_FIRST_OFFSET
      ? 0
      : Math.floor((ownAhead - SMART_SHUFFLE_FIRST_OFFSET) / SMART_SHUFFLE_INTERVAL) + 1;
  const target = Math.min(LOW_WATER_SMART, capacity);
  return target > 0 && smartAhead < target;
}

/** Source collection tracks (for playlist profiling and complete deduplication). */
function sourceCollectionTracks(playingFrom: string | null): Track[] {
  if (!playingFrom) return [];
  const lib = useLibrary.getState();
  if (playingFrom === "__liked__") return lib.liked;
  const pl = lib.playlists.find((p) => p.id === playingFrom);
  if (pl) return pl.tracks;
  const folder = lib.folders.find((f) => f.id === playingFrom);
  if (folder) {
    return lib.playlists.filter((p) => p.folderId === folder.id).flatMap((p) => p.tracks);
  }
  return [];
}

function radio(id: string, next?: string | null): Promise<RadioPage | null> {
  return requireBridge()
    .getRadio(id, next ?? undefined)
    .catch(() => null);
}

/** Collect real local taste & negative signals already maintained by Ritmo's stores. */
function collectPersonalSignals(
  playingFrom: string | null,
  relatedArtistVotes: ReadonlyMap<string, number>,
  now: number
): PersonalSignals {
  const lib = useLibrary.getState();
  const knownGoodTrackIds = new Set<string>();
  if (playingFrom !== "__liked__") {
    for (const t of lib.liked) knownGoodTrackIds.add(t.id);
  }
  for (const pl of lib.playlists) {
    if (pl.id === playingFrom) continue;
    for (const t of pl.tracks) knownGoodTrackIds.add(t.id);
  }

  const followedArtistKeys = new Set<string>();
  for (const a of lib.followedArtists) {
    const ak = artistKey(a.name);
    if (ak) followedArtistKeys.add(ak);
  }

  const latelyArtistScores = latelyByArtist(useJournal.getState().entries, now);

  const artistSkipCounts = new Map<string, number>();
  for (const [k, entry] of Object.entries(useListening.getState().skips)) {
    if (entry?.count > 0) artistSkipCounts.set(k, entry.count);
  }

  const eng = useHomeEngagement.getState();
  const hiddenTrackIds = hiddenNow(eng.hiddenTracks, now);
  const hiddenArtistWeights = new Map<string, number>();
  for (const [k, entry] of Object.entries(eng.hiddenArtists)) {
    const w = fadedCount(entry, now, 30 * DAY_MS);
    if (w > 0.1) hiddenArtistWeights.set(k, w);
  }

  return {
    knownGoodTrackIds,
    followedArtistKeys,
    latelyArtistScores,
    artistSkipCounts,
    hiddenTrackIds,
    hiddenArtistWeights,
    sessionDismissedArtists: dismissedArtistCounts,
    relatedArtistVotes,
  };
}

/** Fetch artist bundles (cached 12h) for core playlist artists to harvest related-artist graph & bridge songs. */
async function fetchArtistGraphContext(
  topArtistIds: readonly string[],
  gen: number
): Promise<{ relatedVotes: Map<string, number>; bridgeTracks: Track[] }> {
  const relatedVotes = new Map<string, number>();
  const bridgeTracks: Track[] = [];
  if (!topArtistIds.length) return { relatedVotes, bridgeTracks };

  const bridge = requireBridge();
  const canFetchArtist = typeof bridge.getArtist === "function";
  const ids = topArtistIds.slice(0, ARTIST_BUNDLES_PER_BATCH);

  const bundles = await Promise.all(
    ids.map((id) => (canFetchArtist ? getArtistBundle(id).catch(() => null) : Promise.resolve(peekBundle(id))))
  );
  if (gen !== generation) return { relatedVotes, bridgeTracks };

  const relatedIds = new Map<string, number>();
  for (const b of bundles) {
    if (!b) continue;
    // Top songs of core playlist artists (missing tracks become strong familiarity candidates).
    for (const s of b.topSongs.slice(0, 12)) {
      if (isRadioSeed(s.id) && !s.episode) bridgeTracks.push(s);
    }
    // Aggregate "Fans might also like" votes across the playlist's core artists.
    for (const rel of b.related) {
      const ak = artistKey(rel.name);
      if (ak) relatedVotes.set(ak, (relatedVotes.get(ak) ?? 0) + 1);
      if (rel.id) relatedIds.set(rel.id, (relatedIds.get(rel.id) ?? 0) + 1);
    }
  }

  // Zero-network bonus: if any related artist is already cached in useBundleCache, include its top songs too.
  for (const [relId] of [...relatedIds.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)) {
    const cached = peekBundle(relId);
    if (!cached) continue;
    for (const s of cached.topSongs.slice(0, 8)) {
      if (isRadioSeed(s.id) && !s.episode) bridgeTracks.push(s);
    }
  }

  return { relatedVotes, bridgeTracks };
}

async function fetchSmartBatch(gen: number): Promise<Track[]> {
  const p = usePlayer.getState();
  const sourceTracks = sourceCollectionTracks(p.playingFrom);
  const nonSmartQueue = p.queue.filter((t) => !t.smartShuffle && !t.episode);
  const profileSource = sourceTracks.length ? sourceTracks : nonSmartQueue;
  const profile = buildPlaylistProfile(profileSource);

  const excludeIds = new Set<string>([...dismissedIds, ...injectedIds]);
  const excludeKeys = new Set<string>([...dismissedKeys, ...injectedKeys]);
  addKeys(p.queue, excludeIds, excludeKeys);
  addKeys(sourceTracks, excludeIds, excludeKeys);
  if (useSettings.getState().dontRepeatSuggestions) {
    for (const t of useLibrary.getState().history) excludeIds.add(t.id);
  }

  // Build deduplicated online seed pool from playlist + positive session feedback.
  const seedPool: Track[] = [];
  const seenSeeds = new Set<string>();
  const positiveIds = new Set<string>();
  for (const t of positiveSeedTracks) {
    if (isRadioSeed(t.id) && !t.episode && !seenSeeds.has(t.id)) {
      seenSeeds.add(t.id);
      positiveIds.add(t.id);
      seedPool.push(t);
    }
  }
  for (const t of [...sourceTracks, ...nonSmartQueue]) {
    if (t && !t.smartShuffle && !t.episode && isRadioSeed(t.id) && !seenSeeds.has(t.id)) {
      seenSeeds.add(t.id);
      seedPool.push(t);
    }
  }

  const seeds = selectRepresentativeSeeds(seedPool, {
    profile,
    usedSeedIds,
    seedTokens,
    positiveSeedIds: positiveIds,
    count: SEEDS_PER_BATCH,
  });
  if (!seeds.length) return [];

  for (const s of seeds) usedSeedIds.add(s.id);

  // Run multi-seed radio queries + cached/live artist-graph enrichment in parallel.
  const [radioResults, artistGraph] = await Promise.all([
    Promise.all(
      seeds.map(async (s) => {
        const token = seedTokens.get(s.id) ?? null;
        const res = await radio(s.id, token);
        return { seed: s, res };
      })
    ),
    fetchArtistGraphContext(profile.topArtistIds, gen),
  ]);
  if (gen !== generation) return [];

  const radioBatches: RadioSourceBatch[] = [];
  for (const { seed, res } of radioResults) {
    seedTokens.set(seed.id, res?.next ?? null);
    if (!res?.tracks?.length) continue;
    radioBatches.push({
      seedId: seed.id,
      seedArtistKey: res.seed?.artistId || artistKey(res.seed?.artist ?? seed.artist),
      tracks: res.tracks,
    });
  }

  if (!radioBatches.length && !artistGraph.bridgeTracks.length) return [];

  const signals = collectPersonalSignals(p.playingFrom, artistGraph.relatedVotes, Date.now());
  return rankSmartCandidates(radioBatches, artistGraph.bridgeTracks, {
    profile,
    excludeIds,
    excludeKeys,
    signals,
    limit: BATCH_LIMIT,
  });
}

function refill(): Promise<void> {
  if (inflight) return inflight;
  const gen = generation;
  inflight = (async () => {
    useSmartShuffleInfo.setState({ loading: true });
    try {
      const batch = await fetchSmartBatch(gen);
      if (gen !== generation) return;
      if (batch.length) {
        failedAt = 0;
        const inserted = usePlayer.getState().injectSmartTracks(batch);
        if (inserted > 0) {
          const smartInQueue = usePlayer.getState().queue.filter((t) => t.smartShuffle);
          addKeys(smartInQueue, injectedIds, injectedKeys);
        }
        return;
      }
      failedAt = Date.now();
      const { smartAhead } = upcomingCounts();
      if (smartAhead === 0 && notifiedEmptyForGen !== gen) {
        notifiedEmptyForGen = gen;
        const offline = typeof navigator !== "undefined" && navigator.onLine === false;
        useUI
          .getState()
          .toast(
            offline
              ? "Smart Shuffle needs an internet connection — playing your shuffled songs"
              : "Couldn't find Smart Shuffle recommendations right now",
            "info"
          );
      }
    } catch {
      if (gen === generation) failedAt = Date.now();
    } finally {
      inflight = null;
      useSmartShuffleInfo.setState({ loading: false });
      if (gen !== generation && wantsMore()) void refill();
    }
  })();
  return inflight;
}

/**
 * "+" action on a Smart Shuffle track (matching Spotify's plus button):
 * Adds the track permanently to the active playlist (or Liked Songs), promotes
 * it in the queue so the sparkle disappears, and records positive feedback.
 */
export function saveSmartTrack(queueIndex: number): boolean {
  const p = usePlayer.getState();
  const track = p.queue[queueIndex];
  if (!track) return false;
  const clean = stripSmartFlag(track);
  const lib = useLibrary.getState();
  const playlist = p.playingFrom ? lib.playlists.find((pl) => pl.id === p.playingFrom) : null;

  let added = false;
  if (playlist) {
    added = lib.addToPlaylist(playlist.id, clean);
    useUI.getState().toast(
      added ? `Added "${shortTitle(clean.title)}" to ${playlist.name}` : `"${shortTitle(clean.title)}" is already in ${playlist.name}`,
      added ? "success" : "info"
    );
  } else {
    if (!lib.isLiked(clean.id)) {
      lib.toggleLike(clean);
      added = true;
    }
    useUI.getState().toast(
      added ? `Added "${shortTitle(clean.title)}" to Liked Songs` : `"${shortTitle(clean.title)}" is already in Liked Songs`,
      added ? "success" : "info"
    );
  }

  p.promoteSmartTrack(queueIndex);
  if (!positiveSeedTracks.some((t) => t.id === clean.id)) {
    positiveSeedTracks.unshift(clean);
    if (positiveSeedTracks.length > 8) positiveSeedTracks.pop();
  }
  return added;
}

/**
 * "-" action on a Smart Shuffle track (matching Spotify's minus button):
 * Immediately removes the track from the queue (skipping if playing), blocks it
 * for the session, and penalizes its artist for subsequent batches.
 */
export function dismissSmartTrack(queueIndex: number): void {
  const p = usePlayer.getState();
  const track = p.queue[queueIndex];
  if (!track) return;
  dismissedIds.add(track.id);
  const key = recordingKey(track.title, track.artist);
  if (key) dismissedKeys.add(key);
  const ak = artistKey(track.artist);
  if (ak) dismissedArtistCounts.set(ak, (dismissedArtistCounts.get(ak) ?? 0) + 1);
  p.removeAt(queueIndex);
}

/** Reset session feedback (used by tests). */
export function resetSmartShuffleSession(): void {
  resetContext();
  dismissedIds.clear();
  dismissedKeys.clear();
  dismissedArtistCounts.clear();
  positiveSeedTracks.length = 0;
  notifiedEmptyForGen = -1;
}

export function initSmartShuffle(): void {
  if (started) return;
  started = true;

  // Enforce settings on startup (e.g. synced settings disabled Smart Shuffle).
  if (!useSettings.getState().smartShuffleEnabled && usePlayer.getState().smartShuffle) {
    usePlayer.getState().dropSmartTracks();
    usePlayer.setState({ smartShuffle: false });
  }

  usePlayer.subscribe((s, prev) => {
    // Track implicit feedback on Smart Shuffle tracks (Spotify's 30s skip rule).
    const prevTrack = prev.queue[prev.index];
    const curTrack = s.queue[s.index];
    if (prevTrack?.smartShuffle && prevTrack.id !== curTrack?.id) {
      if (prev.duration > 35 && prev.position > 0 && prev.position < 30) {
        dismissedIds.add(prevTrack.id);
        const key = recordingKey(prevTrack.title, prevTrack.artist);
        if (key) dismissedKeys.add(key);
        const ak = artistKey(prevTrack.artist);
        if (ak) dismissedArtistCounts.set(ak, (dismissedArtistCounts.get(ak) ?? 0) + 1);
      } else if (prev.position >= 30 || (prev.duration > 0 && prev.position >= prev.duration - 5)) {
        const clean = stripSmartFlag(prevTrack);
        if (!positiveSeedTracks.some((t) => t.id === clean.id)) {
          positiveSeedTracks.unshift(clean);
          if (positiveSeedTracks.length > 8) positiveSeedTracks.pop();
        }
      }
    }

    if (s.contextId !== lastContext) {
      lastContext = s.contextId;
      resetContext();
    }

    const smartActive = s.shuffle && s.smartShuffle;
    if (smartActive !== lastSmartActive) {
      lastSmartActive = smartActive;
      if (!smartActive) {
        // Cancel any in-flight Smart Shuffle fetch immediately on OFF.
        generation += 1;
        failedAt = 0;
        useSmartShuffleInfo.setState({ loading: false });
      } else {
        // Reset failure cooldown when the user explicitly toggles Smart Shuffle on.
        failedAt = 0;
      }
    }

    if (wantsMore()) void refill();
  });

  useSettings.subscribe((s, prev) => {
    if (s.smartShuffleEnabled === prev.smartShuffleEnabled) return;
    if (!s.smartShuffleEnabled && usePlayer.getState().smartShuffle) {
      generation += 1;
      usePlayer.getState().dropSmartTracks();
      usePlayer.setState({ smartShuffle: false });
    }
  });

  if (wantsMore()) void refill();
}
