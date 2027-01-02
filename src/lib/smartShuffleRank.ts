/**
 * Smart Shuffle v3 — pure playlist profiling, Session Vibe Window seed
 * selection, multi-seed consensus ranking, vibe presets, and DJ-aware slot
 * transition scoring.
 *
 * Kept pure (no store/network side effects) so every scoring rule is directly
 * unit-testable and deterministic with an injectable RNG.
 */
import type { Track } from "../types";
import type { TrackAnalysis } from "./analysis";
import { artistKey, recordingKey, type RadioCandidate } from "./radio-filter";
import { artistKeyOf, pairKey } from "./recs/taste";
import { standardShuffle, type SmartShuffleVibe } from "./shuffle";

const UNWANTED_VERSION_RE =
  /\b(?:remix|live|acoustic|instrumental|unplugged|karaoke|slowed|reverb|sped\s*up|nightcore|lo-?fi|cover|tribute|parody|mashup)\b/i;

const MIN_SEC = 60;
const MAX_SEC = 15 * 60;

export interface PlaylistCoreArtist {
  /** Original display artist name (for artistMeta resolution when artistId is missing). */
  name: string;
  /** Normalized artistKey. */
  key: string;
  /** YouTube artistId when already present on playlist tracks. */
  artistId?: string;
  count: number;
}

export interface PlaylistProfile {
  /** Normalized artistKey -> number of tracks in the source playlist. */
  artistCounts: Map<string, number>;
  /** Top artistIds present in the playlist (ordered by track count descending). */
  topArtistIds: string[];
  /** Top core artists by track count (with display name + optional artistId for fallback resolution). */
  topArtists: PlaylistCoreArtist[];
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
  /** Persisted per-playlist dismissed artist weights (30-day half-life). */
  persistentDismissedArtists?: ReadonlyMap<string, number>;
  /** Tracks already suggested on this playlist in the last 14 days (anti-echo-chamber cooldown). */
  recentShownIds?: ReadonlySet<string>;
  /** Related-artist votes aggregated from core playlist artists' "Fans might also like" shelves. */
  relatedArtistVotes: ReadonlyMap<string, number>;
}

export interface RankSmartOptions {
  profile: PlaylistProfile;
  excludeIds: ReadonlySet<string>;
  excludeKeys: ReadonlySet<string>;
  signals: PersonalSignals;
  limit: number;
  /** Familiarity vs discovery preset (default "balanced"). */
  vibe?: SmartShuffleVibe;
  /** Override max fraction of batch allowed from artists already inside the playlist. */
  maxPlaylistArtistShare?: number;
  rng?: () => number;
}

interface VibeWeights {
  maxPlaylistArtistShare: number;
  familiarArtistBonus: number;
  personalBridgeBonus: number;
  relatedArtistUnit: number;
  discoveryArtistBonus: number;
}

const VIBE_WEIGHTS: Record<SmartShuffleVibe, VibeWeights> = {
  balanced: {
    maxPlaylistArtistShare: 0.35,
    familiarArtistBonus: 1.6,
    personalBridgeBonus: 1.6,
    relatedArtistUnit: 1.5,
    discoveryArtistBonus: 0.3,
  },
  familiar: {
    maxPlaylistArtistShare: 0.7,
    familiarArtistBonus: 2.6,
    personalBridgeBonus: 2.4,
    relatedArtistUnit: 1.6,
    discoveryArtistBonus: 0,
  },
  discovery: {
    maxPlaylistArtistShare: 0,
    familiarArtistBonus: -1.2,
    personalBridgeBonus: 1.4,
    relatedArtistUnit: 2.2,
    discoveryArtistBonus: 2.0,
  },
};

export function buildPlaylistProfile(tracks: readonly Track[]): PlaylistProfile {
  const artistCounts = new Map<string, number>();
  const artistIdCounts = new Map<string, number>();
  const artistMeta = new Map<string, PlaylistCoreArtist>();
  const durations: number[] = [];
  let altCount = 0;

  for (const t of tracks) {
    if (!t || t.smartShuffle || t.episode) continue;
    const ak = artistKey(t.artist);
    if (ak) {
      artistCounts.set(ak, (artistCounts.get(ak) ?? 0) + 1);
      const cur = artistMeta.get(ak);
      const primaryName = t.artist.split(/,|&|\s+x\s+|\s+(?:feat\.?|ft\.?)\s+/i)[0]?.trim() || t.artist.trim();
      if (!cur) {
        artistMeta.set(ak, { name: primaryName, key: ak, artistId: t.artistId, count: 1 });
      } else {
        cur.count += 1;
        if (!cur.artistId && t.artistId) cur.artistId = t.artistId;
      }
    }
    if (t.artistId) artistIdCounts.set(t.artistId, (artistIdCounts.get(t.artistId) ?? 0) + 1);
    if (t.duration >= MIN_SEC && t.duration <= MAX_SEC) durations.push(t.duration);
    if (UNWANTED_VERSION_RE.test(t.title)) altCount++;
  }

  durations.sort((a, b) => a - b);
  const medianDurationSec = durations.length ? durations[Math.floor(durations.length / 2)] : 0;
  const topArtistIds = [...artistIdCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => id);
  const topArtists = [...artistMeta.values()].sort((a, b) => b.count - a.count);

  const validCount = Math.max(1, tracks.filter((t) => t && !t.smartShuffle && !t.episode).length);
  return {
    artistCounts,
    topArtistIds,
    topArtists,
    medianDurationSec,
    allowsAltVersions: altCount / validCount >= 0.25,
  };
}

/**
 * Selects up to `count` seeds representing the playlist's core identity AND breadth.
 *
 * On large/heterogeneous playlists (when `sessionWindowIds` is provided, e.g. >40
 * tracks like Liked Songs), anchors up to half of the seeds to tracks near the
 * listener's current queue position ("Session Vibe Window") so recommendations
 * match the current listening mood instead of averaging 500 unrelated genres.
 */
export function selectRepresentativeSeeds(
  pool: readonly Track[],
  opts: {
    profile: PlaylistProfile;
    usedSeedIds: ReadonlySet<string>;
    seedTokens: ReadonlyMap<string, string | null>;
    positiveSeedIds?: ReadonlySet<string>;
    sessionWindowIds?: ReadonlySet<string>;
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

  const weighted = eligible.map((t) => {
    const ak = artistKey(t.artist);
    const freq = ak ? opts.profile.artistCounts.get(ak) ?? 0 : 0;
    const posBoost = opts.positiveSeedIds?.has(t.id) ? 5 : 0;
    const inWindow = opts.sessionWindowIds?.has(t.id) ?? false;
    // Keep core centrality weight independent of posBoost so a second positive outlier
    // cannot slip into the playlist core slots right after Step 1's 1-seed cap.
    return { track: t, ak, inWindow, posBoost, weight: Math.min(freq, 6) + rng() * 1.5 };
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

  // 1. Prioritize at most 1 track the listener explicitly saved/completed in this session ("+")
  //    so one outlier song can never hijack the whole playlist's multi-seed consensus.
  const positiveItems = weighted.filter((w) => w.posBoost > 0);
  if (positiveItems.length) {
    take(positiveItems, Math.min(1, opts.count), true);
  }

  // 2. Session Vibe Window on large collections: anchor up to half the seeds near now-playing.
  if (opts.sessionWindowIds && opts.sessionWindowIds.size > 0) {
    const windowItems = standardShuffle(
      weighted.filter((w) => w.inWindow),
      rng
    );
    const windowQuota = Math.max(chosen.length, Math.ceil(opts.count / 2));
    take(windowItems, windowQuota, true);
  }

  // 3. Core playlist identity: highest playlist-centrality artists.
  const coreQuota = Math.max(chosen.length, Math.ceil(opts.count / 2));
  const byCore = [...weighted].sort((a, b) => b.weight - a.weight);
  take(byCore, coreQuota, true);

  // 4. Breadth: randomized remaining distinct artists across the playlist.
  const shuffledRest = standardShuffle(weighted, rng);
  take(shuffledRest, opts.count, true);

  // 5. Fallback if playlist has fewer distinct artists than `count`.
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
 * scores every candidate on playlist consensus + personal affinity + anti-echo-chamber
 * cooldown + vibe preset + hygiene, and selects a diverse batch.
 */
export function rankSmartCandidates(
  radioBatches: readonly RadioSourceBatch[],
  bridgeTracks: readonly Track[],
  opts: RankSmartOptions
): Track[] {
  const rng = opts.rng ?? Math.random;
  const { profile, excludeIds, excludeKeys, signals, limit } = opts;
  if (limit <= 0) return [];

  const vibe = opts.vibe ?? "balanced";
  const vw = VIBE_WEIGHTS[vibe];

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
    const totalDismissed =
      (aNorm ? signals.sessionDismissedArtists.get(aNorm) ?? 0 : 0) +
      (aNorm ? signals.persistentDismissedArtists?.get(aNorm) ?? 0 : 0);
    if (aNorm && totalDismissed >= 2) return;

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

    // 3. Playlist artist / related-artist graph alignment (scaled by vibe preset).
    const inPlaylistCount = c.artistNorm ? profile.artistCounts.get(c.artistNorm) ?? 0 : 0;
    const relatedVotes = c.artistNorm ? signals.relatedArtistVotes.get(c.artistNorm) ?? 0 : 0;
    if (inPlaylistCount > 0) {
      score += vw.familiarArtistBonus + Math.min(inPlaylistCount - 1, 3) * 0.25;
    } else if (vw.discoveryArtistBonus > 0) {
      score += vw.discoveryArtistBonus;
    }
    if (relatedVotes > 0) {
      score += vw.relatedArtistUnit * Math.min(relatedVotes, 3);
    }
    if (c.fromArtistBundle && c.seedHits === 0) {
      score += 0.8;
    }

    // 4. Personal taste signals (Liked Songs / other playlists / followed / recent listening journal).
    if (signals.knownGoodTrackIds.has(c.track.id)) score += vw.personalBridgeBonus;
    if (c.artistNorm && signals.followedArtistKeys.has(c.artistNorm)) {
      score += vibe === "discovery" ? 0.25 : 0.9;
    }

    const rawArtistLower = c.track.artist.trim().toLowerCase();
    const lately =
      signals.latelyArtistScores.get(rawArtistLower) ??
      (c.artistNorm ? signals.latelyArtistScores.get(c.artistNorm) : undefined) ??
      0;
    if (lately > 0) score += Math.min(1.4, lately * 0.45);
    else if (lately < 0) score += Math.max(-2.5, lately * 0.9);

    // 5. Anti-echo-chamber cooldown: tracks already recommended on this playlist in the last 14 days
    //    drop far below fresh tracks, but remain available as a last resort on tiny niche playlists.
    if (signals.recentShownIds?.has(c.track.id)) {
      score -= 6.0;
    }

    // 6. Negative signals (chronic skips, Home "Not interested", session/persistent artist dismissals).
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

    const dismissWeight =
      (c.artistNorm ? signals.sessionDismissedArtists.get(c.artistNorm) ?? 0 : 0) +
      (c.artistNorm ? signals.persistentDismissedArtists?.get(c.artistNorm) ?? 0 : 0);
    if (dismissWeight > 0) score -= dismissWeight * 1.8;

    // 7. Upload & version hygiene (avoid random live/remix/karaoke/lyric uploads on studio playlists).
    if (c.videoType === "video") score -= 2.0;
    else if (c.videoType === "upload") score -= 3.5;

    if (!profile.allowsAltVersions && UNWANTED_VERSION_RE.test(c.track.title)) {
      score -= 2.5;
    }

    // 8. Duration coherence with the playlist.
    if (profile.medianDurationSec > 0 && c.track.duration > 0) {
      const ratio = c.track.duration / profile.medianDurationSec;
      if (ratio > 2.2 || ratio < 0.45) score -= 0.8;
    }

    // Small controlled jitter so equal-scored candidates rotate naturally across sessions.
    score += rng() * 0.35;

    return { ...c, score, isPlaylistArtist: inPlaylistCount > 0 };
  });

  scored.sort((a, b) => b.score - a.score);

  const shareCap = opts.maxPlaylistArtistShare ?? vw.maxPlaylistArtistShare;
  const maxFamiliar = shareCap <= 0 ? 0 : Math.max(1, Math.ceil(limit * shareCap));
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

  // Pass 1: fresh, diverse, vibe-balanced candidates.
  selectPass(1, true, -0.5);
  // Pass 2: relax familiarity cap if discovery pool was sparse.
  if (picked.length < limit) selectPass(1, false, -1.5);
  // Pass 3: allow up to 2 per artist if pool is still short.
  if (picked.length < limit) selectPass(2, false, -3.0);
  // Pass 4: last resort for tiny playlists — allow recently-shown tracks rather than returning empty.
  if (picked.length < limit) selectPass(2, false, -8.5);

  return picked;
}

/**
 * Pure DJ-aware local transition score for placing `cand` between `prev` and `next`:
 *  - Rewards artist pairs the listener actually plays back-to-back (lib/recs/taste backToBack).
 *  - When cached audio analysis (peekAnalysis) already holds BPM / LUFS for neighbors and
 *    candidate (zero extra network/decode cost), rewards smooth tempo & loudness transitions.
 */
export function transitionSlotAffinity(
  cand: Track,
  prev: Track,
  next: Track | undefined,
  ctx: {
    backToBackPairs: ReadonlyMap<string, number>;
    getAnalysis?: (id: string) => TrackAnalysis | null;
  }
): number {
  let bonus = 0;

  const ca = artistKeyOf(cand.artist);
  const pa = artistKeyOf(prev.artist);
  if (ca && pa && ca !== pa) {
    const hits = ctx.backToBackPairs.get(pairKey(ca, pa)) ?? 0;
    if (hits > 0) bonus += Math.min(1.2, hits * 0.45);
  }
  if (next) {
    const na = artistKeyOf(next.artist);
    if (ca && na && ca !== na) {
      const hits = ctx.backToBackPairs.get(pairKey(ca, na)) ?? 0;
      if (hits > 0) bonus += Math.min(0.9, hits * 0.35);
    }
  }

  if (ctx.getAnalysis) {
    const cAn = ctx.getAnalysis(cand.id);
    const pAn = ctx.getAnalysis(prev.id);
    if (cAn && pAn) {
      const pBpm = pAn.outro?.bpm ?? pAn.intro?.bpm ?? null;
      const cBpm = cAn.intro?.bpm ?? cAn.outro?.bpm ?? null;
      if (pBpm && cBpm && pBpm > 0 && cBpm > 0) {
        // Account for half-time / double-time tempo equivalence (e.g. 70 vs 140 BPM).
        const diff = Math.min(
          Math.abs(pBpm - cBpm) / pBpm,
          Math.abs(pBpm - cBpm * 2) / pBpm,
          Math.abs(pBpm * 2 - cBpm) / (pBpm * 2)
        );
        if (diff <= 0.08) bonus += 0.9;
        else if (diff <= 0.16) bonus += 0.4;
        else if (diff >= 0.4) bonus -= 0.4;
      }
      if (cAn.lufs !== null && pAn.lufs !== null) {
        const lufsDiff = Math.abs(cAn.lufs - pAn.lufs);
        if (lufsDiff <= 3) bonus += 0.35;
        else if (lufsDiff >= 9) bonus -= 0.35;
      }
    }
  }

  return bonus;
}
