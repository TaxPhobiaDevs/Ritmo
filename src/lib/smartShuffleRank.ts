/**
 * Smart Shuffle v2 — pure playlist profiling, multi-seed consensus, and
 * contextual + personal candidate ranking.
 *
 * Kept pure (no store/network side effects) so every scoring rule is directly
 * unit-testable and deterministic with an injectable RNG.
 */
import type { Track } from "../types";
import { artistKey, recordingKey, type RadioCandidate } from "./radio-filter";
import { standardShuffle } from "./shuffle";

const UNWANTED_VERSION_RE =
  /\b(?:remix|live|acoustic|instrumental|unplugged|karaoke|slowed|reverb|sped\s*up|nightcore|lo-?fi|cover|tribute|parody|mashup)\b/i;

const MIN_SEC = 60;
const MAX_SEC = 15 * 60;

export interface PlaylistProfile {
  /** Normalized artistKey -> number of tracks in the source playlist. */
  artistCounts: Map<string, number>;
  /** Top artistIds present in the playlist (ordered by track count descending). */
  topArtistIds: string[];
  /** Median duration (seconds) of tracks with known duration, or 0 if unknown. */
  medianDurationSec: number;
  /** True when >=25% of playlist tracks are already live/remix/acoustic/etc. */
  allowsAltVersions: boolean;
}

export interface RadioSourceBatch {
  seedId: string;
  seedArtistKey: string;
  tracks: readonly RadioCandidate[];
}

export interface PersonalSignals {
  /** Track ids liked by the user or present in their OTHER playlists (bridge candidates). */
  knownGoodTrackIds: ReadonlySet<string>;
  /** Normalized artistKeys of artists the user follows or likes heavily. */
  followedArtistKeys: ReadonlySet<string>;
  /** Short-horizon net listen votes per lowercased artist name (lib/recs/taste latelyByArtist). */
  latelyArtistScores: ReadonlyMap<string, number>;
  /** Historical skip counts per lowercased artist name (stores/listening). */
  artistSkipCounts: ReadonlyMap<string, number>;
  /** Tracks marked "Not interested" on Home (stores/homeEngagement). */
  hiddenTrackIds: ReadonlySet<string>;
  /** Artists marked "Not interested" on Home (faded count). */
  hiddenArtistWeights: ReadonlyMap<string, number>;
  /** Session-level dismissed artist counts (from "-" or <30s skips). */
  sessionDismissedArtists: ReadonlyMap<string, number>;
  /** Related-artist votes aggregated from core playlist artists' "Fans might also like" shelves. */
  relatedArtistVotes: ReadonlyMap<string, number>;
}

export interface RankSmartOptions {
  profile: PlaylistProfile;
  excludeIds: ReadonlySet<string>;
  excludeKeys: ReadonlySet<string>;
  signals: PersonalSignals;
  limit: number;
  /** Max fraction of batch allowed from artists already inside the playlist (default 0.4). */
  maxPlaylistArtistShare?: number;
  rng?: () => number;
}

export function buildPlaylistProfile(tracks: readonly Track[]): PlaylistProfile {
  const artistCounts = new Map<string, number>();
  const artistIdCounts = new Map<string, number>();
  const durations: number[] = [];
  let altCount = 0;

  for (const t of tracks) {
    if (!t || t.smartShuffle || t.episode) continue;
    const ak = artistKey(t.artist);
    if (ak) artistCounts.set(ak, (artistCounts.get(ak) ?? 0) + 1);
    if (t.artistId) artistIdCounts.set(t.artistId, (artistIdCounts.get(t.artistId) ?? 0) + 1);
    if (t.duration >= MIN_SEC && t.duration <= MAX_SEC) durations.push(t.duration);
    if (UNWANTED_VERSION_RE.test(t.title)) altCount++;
  }

  durations.sort((a, b) => a - b);
  const medianDurationSec = durations.length ? durations[Math.floor(durations.length / 2)] : 0;
  const topArtistIds = [...artistIdCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => id);

  const validCount = Math.max(1, tracks.filter((t) => t && !t.smartShuffle && !t.episode).length);
  return {
    artistCounts,
    topArtistIds,
    medianDurationSec,
    allowsAltVersions: altCount / validCount >= 0.25,
  };
}

/**
 * Selects up to `count` seeds representing the playlist's core identity AND breadth:
 *  - First half biased toward core artists (highest frequency in playlist) + positive session seeds
 *  - Second half sampled from diverse distinct artists across the rest of the playlist
 */
export function selectRepresentativeSeeds(
  pool: readonly Track[],
  opts: {
    profile: PlaylistProfile;
    usedSeedIds: ReadonlySet<string>;
    seedTokens: ReadonlyMap<string, string | null>;
    positiveSeedIds?: ReadonlySet<string>;
    count: number;
    rng?: () => number;
  }
): Track[] {
  const rng = opts.rng ?? Math.random;
  if (!pool.length || opts.count <= 0) return [];

  const unused = pool.filter((t) => !opts.usedSeedIds.has(t.id));
  const eligible = unused.length
    ? unused
    : pool.filter((t) => opts.seedTokens.get(t.id) !== null);
  if (!eligible.length) return [];

  // Score each eligible seed by how central its artist is to the playlist + positive session feedback.
  const weighted = eligible.map((t) => {
    const ak = artistKey(t.artist);
    const freq = ak ? opts.profile.artistCounts.get(ak) ?? 1 : 1;
    const posBoost = opts.positiveSeedIds?.has(t.id) ? 3 : 0;
    return { track: t, ak, weight: Math.min(freq, 6) + posBoost + rng() * 1.5 };
  });

  const chosen: Track[] = [];
  const chosenIds = new Set<string>();
  const chosenArtists = new Set<string>();

  const take = (list: typeof weighted, maxTotal: number, requireNewArtist: boolean): void => {
    for (const item of list) {
      if (chosen.length >= maxTotal) break;
      if (chosenIds.has(item.track.id)) continue;
      if (requireNewArtist && item.ak && chosenArtists.has(item.ak)) continue;
      chosen.push(item.track);
      chosenIds.add(item.track.id);
      if (item.ak) chosenArtists.add(item.ak);
    }
  };

  // Core half: highest playlist-centrality artists first.
  const coreQuota = Math.max(1, Math.ceil(opts.count / 2));
  const byCore = [...weighted].sort((a, b) => b.weight - a.weight);
  take(byCore, coreQuota, true);

  // Breadth half: randomized remaining distinct artists across the playlist.
  const shuffledRest = standardShuffle(weighted, rng);
  take(shuffledRest, opts.count, true);

  // Fallback if playlist has fewer distinct artists than `count`.
  if (chosen.length < opts.count) take(shuffledRest, opts.count, false);

  return chosen;
}

interface AggregatedCandidate {
  track: Track;
  key: string;
  artistNorm: string;
  /** Number of distinct playlist radio seeds that nominated this recording. */
  seedHits: number;
  /** Best (lowest) position index seen in any radio page. */
  bestRadioRank: number;
  /** True if the track came from an ArtistBundle topSongs pool (bridge candidate). */
  fromArtistBundle: boolean;
  /** Best quality upload type seen for this recording. */
  videoType: "song" | "video" | "upload";
}

function stripRadioFields(c: RadioCandidate): Track {
  const { videoType: _vt, ...clean } = c;
  return clean;
}

function typeQuality(t: RadioCandidate["videoType"]): number {
  if (t === "upload") return 0;
  if (t === "video") return 1;
  return 2; // "song" or undefined (catalogue track)
}

/**
 * Aggregates multi-seed radio batches + optional artist-bundle bridge tracks,
 * scores every candidate on playlist consensus + personal affinity + hygiene,
 * and selects a diverse, Spotify-balanced batch.
 */
export function rankSmartCandidates(
  radioBatches: readonly RadioSourceBatch[],
  bridgeTracks: readonly Track[],
  opts: RankSmartOptions
): Track[] {
  const rng = opts.rng ?? Math.random;
  const { profile, excludeIds, excludeKeys, signals, limit } = opts;
  if (limit <= 0) return [];

  const byKey = new Map<string, AggregatedCandidate>();
  const seedSeenPerKey = new Map<string, Set<string>>();

  const consider = (
    raw: RadioCandidate,
    meta: { seedId?: string; radioRank?: number; fromBundle?: boolean }
  ): void => {
    if (!raw?.id || raw.episode || raw.videoType === "episode") return;
    if (excludeIds.has(raw.id) || signals.hiddenTrackIds.has(raw.id)) return;
    if (raw.duration > 0 && (raw.duration < MIN_SEC || raw.duration > MAX_SEC)) return;

    const rKey = recordingKey(raw.title, raw.artist);
    if (rKey && excludeKeys.has(rKey)) return;

    const aNorm = artistKey(raw.artist);
    if (aNorm && (signals.sessionDismissedArtists.get(aNorm) ?? 0) >= 2) return;

    const dedupeKey = rKey || raw.id;
    const vType: "song" | "video" | "upload" =
      raw.videoType === "upload" ? "upload" : raw.videoType === "video" ? "video" : "song";

    let agg = byKey.get(dedupeKey);
    if (!agg) {
      agg = {
        track: stripRadioFields(raw),
        key: dedupeKey,
        artistNorm: aNorm,
        seedHits: 0,
        bestRadioRank: meta.radioRank ?? 99,
        fromArtistBundle: Boolean(meta.fromBundle),
        videoType: vType,
      };
      byKey.set(dedupeKey, agg);
      seedSeenPerKey.set(dedupeKey, new Set());
    } else {
      // Upgrade to catalogue "song" version if a cleaner copy appears in another batch.
      if (typeQuality(vType) > typeQuality(agg.videoType)) {
        agg.track = stripRadioFields(raw);
        agg.videoType = vType;
      }
      if (meta.radioRank !== undefined && meta.radioRank < agg.bestRadioRank) {
        agg.bestRadioRank = meta.radioRank;
      }
      if (meta.fromBundle) agg.fromArtistBundle = true;
    }

    if (meta.seedId) {
      const seeds = seedSeenPerKey.get(dedupeKey)!;
      if (!seeds.has(meta.seedId)) {
        seeds.add(meta.seedId);
        agg.seedHits = seeds.size;
      }
    }
  };

  for (const batch of radioBatches) {
    for (let i = 0; i < batch.tracks.length; i++) {
      consider(batch.tracks[i], { seedId: batch.seedId, radioRank: i });
    }
  }

  for (const bt of bridgeTracks) {
    consider(bt, { fromBundle: true });
  }

  if (byKey.size === 0) return [];

  const scored = [...byKey.values()].map((c) => {
    let score = 0;

    // 1. Multi-seed radio consensus (strongest playlist co-occurrence proxy).
    if (c.seedHits >= 3) score += 7.0;
    else if (c.seedHits === 2) score += 4.2;
    else if (c.seedHits === 1) score += 1.0;

    // 2. Radio rank quality (top items on YouTube radio are closer than the tail).
    if (c.bestRadioRank < 99) {
      score += 1.2 * Math.exp(-c.bestRadioRank / 8);
    }

    // 3. Playlist artist / related-artist graph alignment.
    const inPlaylistCount = c.artistNorm ? profile.artistCounts.get(c.artistNorm) ?? 0 : 0;
    const relatedVotes = c.artistNorm ? signals.relatedArtistVotes.get(c.artistNorm) ?? 0 : 0;
    if (inPlaylistCount > 0) {
      score += 1.8 + Math.min(inPlaylistCount - 1, 3) * 0.25;
    }
    if (relatedVotes > 0) {
      score += 1.4 * Math.min(relatedVotes, 3);
    }
    // Bridge tracks from ArtistBundle without radio confirmation still carry baseline relevance.
    if (c.fromArtistBundle && c.seedHits === 0) {
      score += 0.8;
    }

    // 4. Personal taste signals (Liked Songs / other playlists / followed / recent listening journal).
    if (signals.knownGoodTrackIds.has(c.track.id)) score += 1.6;
    if (c.artistNorm && signals.followedArtistKeys.has(c.artistNorm)) score += 0.9;

    const rawArtistLower = c.track.artist.trim().toLowerCase();
    const lately =
      signals.latelyArtistScores.get(rawArtistLower) ??
      (c.artistNorm ? signals.latelyArtistScores.get(c.artistNorm) : undefined) ??
      0;
    if (lately > 0) score += Math.min(1.4, lately * 0.45);
    else if (lately < 0) score += Math.max(-2.5, lately * 0.9);

    // 5. Negative signals (chronic skips, Home "Not interested", session single-dismiss).
    const skips =
      signals.artistSkipCounts.get(rawArtistLower) ??
      (c.artistNorm ? signals.artistSkipCounts.get(c.artistNorm) : undefined) ??
      0;
    if (skips >= 2) score -= Math.min(3.5, skips * 0.65);

    const hiddenArtistWeight =
      signals.hiddenArtistWeights.get(rawArtistLower) ??
      (c.artistNorm ? signals.hiddenArtistWeights.get(c.artistNorm) : undefined) ??
      0;
    if (hiddenArtistWeight > 0) score -= Math.min(4.0, hiddenArtistWeight * 2.0);

    const sessionDismiss = c.artistNorm ? signals.sessionDismissedArtists.get(c.artistNorm) ?? 0 : 0;
    if (sessionDismiss > 0) score -= sessionDismiss * 1.8;

    // 6. Upload & version hygiene (avoid random live/remix/karaoke/lyric uploads on studio playlists).
    if (c.videoType === "video") score -= 2.0;
    else if (c.videoType === "upload") score -= 3.5;

    if (!profile.allowsAltVersions && UNWANTED_VERSION_RE.test(c.track.title)) {
      score -= 2.5;
    }

    // 7. Duration coherence with the playlist.
    if (profile.medianDurationSec > 0 && c.track.duration > 0) {
      const ratio = c.track.duration / profile.medianDurationSec;
      if (ratio > 2.2 || ratio < 0.45) score -= 0.8;
    }

    // Small controlled jitter so equal-scored candidates rotate naturally across sessions.
    score += rng() * 0.35;

    return { ...c, score, isPlaylistArtist: inPlaylistCount > 0 };
  });

  scored.sort((a, b) => b.score - a.score);

  // Diverse selection: max 1 track per artist in pass 1, and balance familiarity vs discovery
  // (at most ~40% of the batch from artists already inside the playlist).
  const maxFamiliar = Math.max(1, Math.ceil(limit * (opts.maxPlaylistArtistShare ?? 0.4)));
  const picked: Track[] = [];
  const pickedIds = new Set<string>();
  const artistUsed = new Map<string, number>();
  let familiarCount = 0;

  const selectPass = (maxPerArtist: number, enforceFamiliarCap: boolean, minScore: number): void => {
    for (const item of scored) {
      if (picked.length >= limit) return;
      if (pickedIds.has(item.track.id) || item.score < minScore) continue;
      if (enforceFamiliarCap && item.isPlaylistArtist && familiarCount >= maxFamiliar) continue;
      const ak = item.artistNorm || item.track.artistId || item.track.id;
      if ((artistUsed.get(ak) ?? 0) >= maxPerArtist) continue;
      picked.push(item.track);
      pickedIds.add(item.track.id);
      artistUsed.set(ak, (artistUsed.get(ak) ?? 0) + 1);
      if (item.isPlaylistArtist) familiarCount++;
    }
  };

  // Pass 1: clean, diverse, balanced familiarity vs discovery (skip heavily penalized items).
  selectPass(1, true, -0.5);
  // Pass 2: relax familiarity cap if discovery pool was sparse.
  if (picked.length < limit) selectPass(1, false, -1.5);
  // Pass 3: allow up to 2 per artist only if pool is still short.
  if (picked.length < limit) selectPass(2, false, -3.0);

  return picked;
}
