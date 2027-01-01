/**
 * Smart Shuffle v3 engine — mirrors and improves on Spotify's Smart Shuffle
 * using Ritmo's YouTube Music bridge, cached artist graph, persistent
 * per-playlist memory, local taste signals, and cached audio analysis.
 *
 * Key capabilities:
 *  1. Profiles the active playlist (core artists, duration pacing, studio vs alt versions)
 *     and resolves missing `artistId`s via `artistMeta` so imported Spotify/Apple
 *     playlists unlock the "Fans might also like" related-artist graph.
 *  2. Uses Session Vibe Window on large collections (>40 tracks, e.g. Liked Songs)
 *     to anchor half of the seeds near the listener's current queue position.
 *  3. Runs 4 representative playlist radio queries + cached artist bundles in parallel
 *     and scores multi-seed consensus + personal taste + vibe preset (`balanced` /
 *     `familiar` / `discovery`) + 14-day per-playlist anti-echo-chamber cooldown.
 *  4. Splices non-destructively at ~1:3 ratio with DJ-aware transition scoring
 *     (`backToBack` artist pairs + cached `peekAnalysis` BPM/LUFS) and no same-artist
 *     neighbors.
 *  5. Live queue adaptation: "-" / <30s skips immediately purge future queued
 *     recommendations by the same artist and persist across restarts; "+" promotes
 *     the track and makes it a priority seed for the next batch.
 */
import { create } from "zustand";
import { autoplayTail, canSmartShuffleContext, isRadioSeed, usePlayer } from "../stores/player";
import { peekArtistMeta, resolveArtistMeta } from "../stores/artistMeta";
import { useHomeEngagement, hiddenNow } from "../stores/homeEngagement";
import { useJournal } from "../stores/journal";
import { useLibrary } from "../stores/library";
import { useListening } from "../stores/listening";
import { useSettings } from "../stores/settings";
import { readContextMemory, useSmartShuffleMemory } from "../stores/smartShuffleMemory";
import { useUI } from "../stores/ui";
import { inRoom } from "../stores/room";
import type { RadioPage, Track } from "../types";
import { peekAnalysis } from "./analysis";
import { requireBridge } from "./bridge";
import { shortTitle } from "./format";
import { artistKey, recordingKey } from "./radio-filter";
import { getArtistBundle, peekBundle } from "./recs/candidates";
import { DAY_MS, artistKeyOf, backToBack, fadedCount, heavyRotation, latelyByArtist, pairKey } from "./recs/taste";
import {
  smartShuffleCadence,
  stripSmartFlag,
  trackArtistGroup,
  type SmartSlotAffinityFn,
  type SmartShuffleVibe,
} from "./shuffle";
import {
  buildPlaylistProfile,
  rankSmartCandidates,
  selectRepresentativeSeeds,
  transitionSlotAffinity,
  type PersonalSignals,
  type PlaylistCoreArtist,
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
/** Collections larger than this activate the Session Vibe Window around now-playing. */
const LARGE_COLLECTION_THRESHOLD = 40;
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
  const { interval, firstOffset } = smartShuffleCadence(useSettings.getState().smartShuffleVibe);
  const { smartAhead, ownAhead } = upcomingCounts();
  const capacity =
    ownAhead < firstOffset
      ? 0
      : Math.floor((ownAhead - firstOffset) / interval) + 1;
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

/** Collect real local taste, persistent memory, and negative signals from Ritmo's stores. */
function collectPersonalSignals(
  playingFrom: string | null,
  relatedArtistVotes: ReadonlyMap<string, number>,
  memory: ReturnType<typeof readContextMemory>,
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
    persistentDismissedArtists: memory.dismissedArtistWeights,
    recentShownIds: memory.recentShownIds,
    relatedArtistVotes,
  };
}

/**
 * Resolve artistIds for core playlist artists (falling back to artistMeta cache/search
 * when imported playlists lack artistId) and harvest related artists + bridge songs.
 *
 * In "discovery" mode, skips adding the playlist's own artists' topSongs and instead
 * performs 2-hop expansion into the top 2 related artists (not in the playlist) so
 * recommendations genuinely explore outside the playlist's artist roster.
 */
async function fetchArtistGraphContext(
  topArtists: readonly PlaylistCoreArtist[],
  playlistArtistKeys: ReadonlySet<string>,
  vibe: SmartShuffleVibe,
  gen: number
): Promise<{ relatedVotes: Map<string, number>; bridgeTracks: Track[] }> {
  const relatedVotes = new Map<string, number>();
  const bridgeTracks: Track[] = [];
  if (!topArtists.length) return { relatedVotes, bridgeTracks };

  const bridge = requireBridge();
  const canFetchArtist = typeof bridge.getArtist === "function";
  const canSearch = typeof bridge.search === "function";
  const core = topArtists.slice(0, ARTIST_BUNDLES_PER_BATCH);

  const resolvedIds = await Promise.all(
    core.map(async (artist) => {
      if (artist.artistId) return artist.artistId;
      const cached = peekArtistMeta(artist.name);
      if (cached?.id) return cached.id;
      if (!canSearch) return "";
      const meta = await resolveArtistMeta(artist.name).catch(() => null);
      return meta?.id ?? "";
    })
  );
  if (gen !== generation) return { relatedVotes, bridgeTracks };

  const uniqueIds = [...new Set(resolvedIds.filter(Boolean))];
  if (!uniqueIds.length) return { relatedVotes, bridgeTracks };

  const bundles = await Promise.all(
    uniqueIds.map((id) => (canFetchArtist ? getArtistBundle(id).catch(() => null) : Promise.resolve(peekBundle(id))))
  );
  if (gen !== generation) return { relatedVotes, bridgeTracks };

  const relatedIds = new Map<string, { id: string; votes: number; inPlaylist: boolean }>();
  for (const b of bundles) {
    if (!b) continue;
    // In Discovery mode, don't flood the candidate pool with the playlist's own artists' tracks.
    if (vibe !== "discovery") {
      for (const s of b.topSongs.slice(0, 12)) {
        if (isRadioSeed(s.id) && !s.episode) bridgeTracks.push(s);
      }
    }
    for (const rel of b.related) {
      const ak = artistKey(rel.name);
      if (ak) relatedVotes.set(ak, (relatedVotes.get(ak) ?? 0) + 1);
      if (rel.id) {
        const cur = relatedIds.get(rel.id);
        const inPlaylist = ak ? playlistArtistKeys.has(ak) : false;
        if (cur) cur.votes += 1;
        else relatedIds.set(rel.id, { id: rel.id, votes: 1, inPlaylist });
      }
    }
  }

  const rankedRelated = [...relatedIds.values()]
    .filter((r) => (vibe === "discovery" ? !r.inPlaylist : true))
    .sort((a, b) => b.votes - a.votes);

  // In Discovery mode, actively fetch up to 2 related artists' bundles (2-hop expansion, 12h cached).
  if (vibe === "discovery" && canFetchArtist && rankedRelated.length) {
    const hopBundles = await Promise.all(
      rankedRelated.slice(0, 2).map((r) => getArtistBundle(r.id).catch(() => null))
    );
    if (gen !== generation) return { relatedVotes, bridgeTracks };
    for (const hb of hopBundles) {
      if (!hb) continue;
      for (const s of hb.topSongs.slice(0, 10)) {
        if (isRadioSeed(s.id) && !s.episode) bridgeTracks.push(s);
      }
    }
  }

  // Zero-network bonus: include topSongs from any other related artist already in useBundleCache.
  for (const rel of rankedRelated.slice(0, 6)) {
    const cached = peekBundle(rel.id);
    if (!cached) continue;
    for (const s of cached.topSongs.slice(0, 8)) {
      if (isRadioSeed(s.id) && !s.episode) bridgeTracks.push(s);
    }
  }

  return { relatedVotes, bridgeTracks };
}

/**
 * Pick at most 1 external taste seed (outside the current playlist's artist roster)
 * for Discovery mode — strictly requiring affinity with the active playlist (either
 * in the playlist's related-artist graph or listened to back-to-back with a playlist
 * artist), prioritizing recent heavy rotation and excluding skipped/hidden/dismissed
 * artists. Returns null when no external track fits the playlist's mood so genres
 * never bleed across unrelated playlists.
 */
function pickAffineExternalSeed(
  playingFrom: string | null,
  playlistArtistKeys: ReadonlySet<string>,
  excludeIds: ReadonlySet<string>,
  signals: PersonalSignals,
  backToBackPairs: ReadonlyMap<string, number>,
  now: number
): Track | null {
  const candidates: Array<{ track: Track; affinity: number }> = [];
  const seen = new Set<string>();

  const scoreTrack = (t: Track | undefined, tierBonus: number): void => {
    if (!t || !isRadioSeed(t.id) || t.episode || excludeIds.has(t.id) || seen.has(t.id) || usedSeedIds.has(t.id)) return;
    if (signals.hiddenTrackIds.has(t.id)) return;
    const ak = artistKey(t.artist);
    if (!ak || playlistArtistKeys.has(ak)) return;

    // Exclude artists the listener skips, hid, or dismissed.
    const rawLower = t.artist.trim().toLowerCase();
    const skips = signals.artistSkipCounts.get(rawLower) ?? signals.artistSkipCounts.get(ak) ?? 0;
    if (skips >= 2) return;
    const hiddenW = signals.hiddenArtistWeights.get(rawLower) ?? signals.hiddenArtistWeights.get(ak) ?? 0;
    if (hiddenW > 0) return;
    const dismissed =
      (signals.sessionDismissedArtists.get(ak) ?? 0) + (signals.persistentDismissedArtists?.get(ak) ?? 0);
    if (dismissed > 0) return;

    // Require a genuine bridge to the current playlist (related-artist graph OR back-to-back listen pair).
    const relVotes = signals.relatedArtistVotes.get(ak) ?? 0;
    let b2bWeight = 0;
    const tKey = artistKeyOf(t.artist);
    if (tKey && backToBackPairs.size > 0) {
      for (const pk of playlistArtistKeys) {
        const w = backToBackPairs.get(pairKey(tKey, pk)) ?? 0;
        if (w > b2bWeight) b2bWeight = w;
      }
    }
    if (relVotes <= 0 && b2bWeight <= 0) return;

    seen.add(t.id);
    candidates.push({
      track: t,
      affinity: tierBonus + relVotes * 2.0 + Math.min(3, b2bWeight) * 1.2 + Math.random() * 0.4,
    });
  };

  // Tier 1: Recent heavy rotation (strongest personal taste signal).
  for (const r of heavyRotation(useJournal.getState().entries, now, { max: 20 })) scoreTrack(r.track, 3.0);
  // Tier 2: Liked Songs (if not currently playing Liked Songs).
  const lib = useLibrary.getState();
  if (playingFrom !== "__liked__") {
    for (const t of lib.liked.slice(0, 80)) scoreTrack(t, 1.5);
  }
  // Tier 3: Other playlists.
  for (const pl of lib.playlists) {
    if (pl.id === playingFrom) continue;
    for (const t of pl.tracks.slice(0, 25)) scoreTrack(t, 0.8);
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => b.affinity - a.affinity);
  return candidates[0].track;
}

/** Build DJ-aware transition scorer from backToBack journal pairs + cached audio analysis. */
function buildSlotAffinity(): SmartSlotAffinityFn {
  const pairs = backToBack(useJournal.getState().entries);
  return (cand, prev, next) =>
    transitionSlotAffinity(cand, prev, next, {
      backToBackPairs: pairs,
      getAnalysis: peekAnalysis,
    });
}

async function fetchSmartBatch(gen: number): Promise<Track[]> {
  const p = usePlayer.getState();
  const now = Date.now();
  const sourceTracks = sourceCollectionTracks(p.playingFrom);
  const nonSmartQueue = p.queue.filter((t) => !t.smartShuffle && !t.episode);
  const profileSource = sourceTracks.length ? sourceTracks : nonSmartQueue;
  const profile = buildPlaylistProfile(profileSource);
  const memory = readContextMemory(p.playingFrom, now);

  const excludeIds = new Set<string>([...dismissedIds, ...memory.dismissedIds, ...injectedIds]);
  const excludeKeys = new Set<string>([...dismissedKeys, ...memory.dismissedKeys, ...injectedKeys]);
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

  // Session Vibe Window: on large collections (>40 tracks, e.g. Liked Songs), anchor
  // half of the seeds near the listener's current queue position for local vibe coherence.
  let sessionWindowIds: Set<string> | undefined;
  if (seedPool.length > LARGE_COLLECTION_THRESHOLD) {
    sessionWindowIds = new Set<string>();
    const end = p.queue.length - autoplayTail(p);
    for (let i = Math.max(0, p.index - 2); i < Math.min(end, p.index + 10); i++) {
      const t = p.queue[i];
      if (t && !t.smartShuffle && !t.episode && isRadioSeed(t.id)) sessionWindowIds.add(t.id);
    }
  }

  const vibe = useSettings.getState().smartShuffleVibe;
  const playlistArtistKeys = new Set(profile.artistCounts.keys());

  // Keep full playlist multi-seed consensus: Balanced & Familiar use all 4 playlist seeds;
  // Discovery anchors 3 playlist seeds and adds at most 1 playlist-affine external taste seed
  // (falling back to a 4th playlist seed if none of the user's external tracks fit the mood).
  const initialPlaylistCount = vibe === "discovery" ? Math.max(1, SEEDS_PER_BATCH - 1) : SEEDS_PER_BATCH;
  const playlistSeeds = selectRepresentativeSeeds(seedPool, {
    profile,
    usedSeedIds,
    seedTokens,
    positiveSeedIds: positiveIds,
    sessionWindowIds,
    count: initialPlaylistCount,
  });
  if (!playlistSeeds.length) return [];

  for (const s of playlistSeeds) usedSeedIds.add(s.id);

  // Run playlist radio queries + artist-graph enrichment in parallel.
  const [radioResults, artistGraph] = await Promise.all([
    Promise.all(
      playlistSeeds.map(async (s) => {
        const token = seedTokens.get(s.id) ?? null;
        const res = await radio(s.id, token);
        return { seed: s, res };
      })
    ),
    fetchArtistGraphContext(profile.topArtists, playlistArtistKeys, vibe, gen),
  ]);
  if (gen !== generation) return [];

  const signals = collectPersonalSignals(p.playingFrom, artistGraph.relatedVotes, memory, now);

  // In Discovery mode, add at most 1 external taste seed ONLY when it bridges to the
  // playlist's related-artist graph or back-to-back listening history; otherwise fill
  // the 4th slot with another playlist seed so consensus stays strong.
  if (vibe === "discovery" && playlistSeeds.length < SEEDS_PER_BATCH) {
    const b2b = backToBack(useJournal.getState().entries);
    const extraSeed =
      pickAffineExternalSeed(p.playingFrom, playlistArtistKeys, excludeIds, signals, b2b, now) ??
      selectRepresentativeSeeds(seedPool, {
        profile,
        usedSeedIds,
        seedTokens,
        positiveSeedIds: positiveIds,
        sessionWindowIds,
        count: 1,
      })[0] ??
      null;
    if (extraSeed) {
      usedSeedIds.add(extraSeed.id);
      const token = seedTokens.get(extraSeed.id) ?? null;
      const res = await radio(extraSeed.id, token);
      if (gen !== generation) return [];
      radioResults.push({ seed: extraSeed, res });
    }
  }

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

  return rankSmartCandidates(radioBatches, artistGraph.bridgeTracks, {
    profile,
    excludeIds,
    excludeKeys,
    signals,
    vibe: useSettings.getState().smartShuffleVibe,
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
        const p = usePlayer.getState();
        const beforeSmart = new Set(p.queue.filter((t) => t.smartShuffle).map((t) => t.id));
        const inserted = p.injectSmartTracks(batch, buildSlotAffinity());
        if (inserted > 0) {
          const afterState = usePlayer.getState();
          const newlyAdded = afterState.queue.filter((t) => t.smartShuffle && !beforeSmart.has(t.id));
          addKeys(newlyAdded, injectedIds, injectedKeys);
          if (afterState.playingFrom) {
            useSmartShuffleMemory.getState().recordShown(afterState.playingFrom, newlyAdded);
          }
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
 * it in the queue so the sparkle disappears, unblocks it from memory if needed,
 * and prioritizes it as a seed for the next batch.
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

  if (p.playingFrom) useSmartShuffleMemory.getState().unblockTrack(p.playingFrom, clean);
  p.promoteSmartTrack(queueIndex);
  if (!positiveSeedTracks.some((t) => t.id === clean.id)) {
    positiveSeedTracks.unshift(clean);
    if (positiveSeedTracks.length > 8) positiveSeedTracks.pop();
  }
  return added;
}

/**
 * "-" action on a Smart Shuffle track (matching Spotify's minus button):
 * Removes the track immediately (skipping if playing), persists the dismissal
 * for this playlist across restarts, and immediately purges any other upcoming
 * Smart Shuffle recommendations by the same artist from the queue.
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
  if (p.playingFrom) useSmartShuffleMemory.getState().recordDismissed(p.playingFrom, track);
  const group = trackArtistGroup(track);
  p.removeAt(queueIndex);
  usePlayer.getState().dropUpcomingSmartByArtist(group);
}

/** Reset session & persistent feedback (used by tests). */
export function resetSmartShuffleSession(): void {
  resetContext();
  dismissedIds.clear();
  dismissedKeys.clear();
  dismissedArtistCounts.clear();
  positiveSeedTracks.length = 0;
  notifiedEmptyForGen = -1;
  useSmartShuffleMemory.getState().clearAll();
}

export function initSmartShuffle(): void {
  if (started) return;
  started = true;

  if (!useSettings.getState().smartShuffleEnabled && usePlayer.getState().smartShuffle) {
    usePlayer.getState().dropSmartTracks();
    usePlayer.setState({ smartShuffle: false });
  }

  usePlayer.subscribe((s, prev) => {
    // Fast path: ignore 4Hz position / buffered / duration ticks when playback context & queue are unchanged.
    if (
      s.queue === prev.queue &&
      s.index === prev.index &&
      s.shuffle === prev.shuffle &&
      s.smartShuffle === prev.smartShuffle &&
      s.playingFrom === prev.playingFrom &&
      s.contextId === prev.contextId
    ) {
      return;
    }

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
        if (prev.playingFrom) useSmartShuffleMemory.getState().recordDismissed(prev.playingFrom, prevTrack);
        usePlayer.getState().dropUpcomingSmartByArtist(trackArtistGroup(prevTrack));
      } else if (
        prev.duration > 35 &&
        (prev.position >= prev.duration * 0.75 || prev.position >= prev.duration - 5)
      ) {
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
        generation += 1;
        failedAt = 0;
        useSmartShuffleInfo.setState({ loading: false });
      } else {
        failedAt = 0;
      }
    }

    if (wantsMore()) void refill();
  });

  useSettings.subscribe((s, prev) => {
    if (s.smartShuffleEnabled !== prev.smartShuffleEnabled) {
      if (!s.smartShuffleEnabled && usePlayer.getState().smartShuffle) {
        generation += 1;
        usePlayer.getState().dropSmartTracks();
        usePlayer.setState({ smartShuffle: false });
      }
    }
    if (s.smartShuffleVibe !== prev.smartShuffleVibe && usePlayer.getState().smartShuffle) {
      // Vibe changed live: clear unplayed smart tracks and re-fetch with the new balance.
      generation += 1;
      failedAt = 0;
      usePlayer.getState().dropSmartTracks();
      if (wantsMore()) void refill();
    }
  });

  if (wantsMore()) void refill();
}
