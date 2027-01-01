/**
 * Smart Shuffle engine — mirrors Spotify's Smart Shuffle behavior on top of
 * Ritmo's YouTube Music radio bridge.
 *
 * Non-destructive: recommendations are spliced into the upcoming queue (~1:3
 * ratio) with `smartShuffle: true` and never mutate the source playlist until
 * the listener explicitly saves one with "+". Turning Smart Shuffle off drops
 * all upcoming recommendations immediately.
 *
 * Driven by store subscriptions (like lib/autoplay.ts) so keyboard shortcuts,
 * PlayerBar, NowPlaying, Playlist headers, PiP and Settings stay in sync.
 */
import { create } from "zustand";
import { autoplayTail, canSmartShuffleContext, isRadioSeed, usePlayer } from "../stores/player";
import { useLibrary } from "../stores/library";
import { useSettings } from "../stores/settings";
import { useUI } from "../stores/ui";
import { inRoom } from "../stores/room";
import type { RadioPage, Track } from "../types";
import { requireBridge } from "./bridge";
import { shortTitle } from "./format";
import { artistKey, pickSuggestions, recordingKey, type RadioCandidate } from "./radio-filter";
import { SMART_SHUFFLE_FIRST_OFFSET, SMART_SHUFFLE_INTERVAL, standardShuffle, stripSmartFlag } from "./shuffle";

/** Refill when fewer upcoming Smart Shuffle tracks remain ahead. */
const LOW_WATER_SMART = 3;
/** Recommendations requested per micro-batch (~24 playlist tracks covered). */
const BATCH_LIMIT = 8;
/** Distinct playlist seeds queried per batch to match the playlist's overall vibe. */
const SEEDS_PER_BATCH = 2;
/** Cooldown after an empty/offline fetch so we never spin in a tight loop. */
const RETRY_AFTER_MS = 30_000;
/** Artist dismissed this many times in a session is excluded from new batches. */
const ARTIST_DISMISS_CAP = 2;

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
  // How many total smart slots can still fit among the remaining user tracks?
  const capacity = ownAhead < SMART_SHUFFLE_FIRST_OFFSET ? 0 : Math.floor((ownAhead - SMART_SHUFFLE_FIRST_OFFSET) / SMART_SHUFFLE_INTERVAL) + 1;
  const target = Math.min(LOW_WATER_SMART, capacity);
  return target > 0 && smartAhead < target;
}

/** Source collection tracks (for complete deduplication even if history trimmed them from queue). */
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

/** Pick 1..SEEDS_PER_BATCH varied radio-seedable tracks representing the playlist's vibe. */
function pickSeeds(): Track[] {
  const p = usePlayer.getState();
  const pool: Track[] = [];
  const seen = new Set<string>();

  const pushUnique = (t: Track | undefined): void => {
    if (!t || t.smartShuffle || t.episode || !isRadioSeed(t.id) || seen.has(t.id)) return;
    seen.add(t.id);
    pool.push(t);
  };

  // Positive session seeds (tracks the user saved/completed in this session) get considered too.
  for (const t of positiveSeedTracks) {
    if (isRadioSeed(t.id) && !t.episode && !seen.has(t.id)) {
      seen.add(t.id);
      pool.push(t);
    }
  }
  // Source playlist + non-smart tracks in the queue.
  for (const t of sourceCollectionTracks(p.playingFrom)) pushUnique(t);
  for (const t of p.queue) pushUnique(t);

  if (!pool.length) return [];

  // Prefer seeds not yet queried in this context; if all were used, allow continuing ones with a token.
  const unused = pool.filter((t) => !usedSeedIds.has(t.id));
  const candidates = unused.length ? standardShuffle(unused) : standardShuffle(pool.filter((t) => seedTokens.get(t.id) !== null));
  if (!candidates.length) return [];

  const chosen: Track[] = [];
  const chosenArtists = new Set<string>();
  for (const c of candidates) {
    if (chosen.length >= SEEDS_PER_BATCH) break;
    const ak = c.artistId || artistKey(c.artist);
    if (ak && chosenArtists.has(ak) && candidates.length > SEEDS_PER_BATCH) continue;
    chosen.push(c);
    if (ak) chosenArtists.add(ak);
  }
  if (!chosen.length) chosen.push(candidates[0]);
  return chosen;
}

function radio(id: string, next?: string | null): Promise<RadioPage | null> {
  return requireBridge()
    .getRadio(id, next ?? undefined)
    .catch(() => null);
}

async function fetchSmartBatch(gen: number): Promise<Track[]> {
  const p = usePlayer.getState();
  const excludeIds = new Set<string>([...dismissedIds, ...injectedIds]);
  const excludeKeys = new Set<string>([...dismissedKeys, ...injectedKeys]);
  addKeys(p.queue, excludeIds, excludeKeys);
  addKeys(sourceCollectionTracks(p.playingFrom), excludeIds, excludeKeys);
  if (useSettings.getState().dontRepeatSuggestions) {
    for (const t of useLibrary.getState().history) excludeIds.add(t.id);
  }

  const seeds = pickSeeds();
  if (!seeds.length) return [];

  const collected: Track[] = [];
  const perSeedLimit = Math.ceil(BATCH_LIMIT / seeds.length) + 1;

  for (const s of seeds) {
    if (gen !== generation) return [];
    const token = seedTokens.get(s.id) ?? null;
    usedSeedIds.add(s.id);
    const res = await radio(s.id, token);
    if (gen !== generation) return [];
    seedTokens.set(s.id, res?.next ?? null);
    if (!res?.tracks?.length) continue;

    // Filter out artists the listener repeatedly dismissed in this session.
    const allowed: RadioCandidate[] = res.tracks.filter((c) => {
      const ak = artistKey(c.artist);
      return !ak || (dismissedArtistCounts.get(ak) ?? 0) < ARTIST_DISMISS_CAP;
    });

    const picked = pickSuggestions(allowed, {
      excludeIds,
      excludeKeys,
      seedArtist: res.seed?.artistId || artistKey(res.seed?.artist ?? s.artist),
      limit: perSeedLimit,
    });

    for (const t of picked) {
      excludeIds.add(t.id);
      const rk = recordingKey(t.title, t.artist);
      if (rk) excludeKeys.add(rk);
      collected.push(t);
    }
  }

  return standardShuffle(collected).slice(0, BATCH_LIMIT);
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
