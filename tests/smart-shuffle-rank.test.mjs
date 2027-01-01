import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPlaylistProfile,
  rankSmartCandidates,
  selectRepresentativeSeeds,
  transitionSlotAffinity,
} from "../.test-build/smart-shuffle-rank.mjs";
import { spliceSmartRecommendations } from "../.test-build/shuffle.mjs";

function mkTrack(id, artist, title = `Song ${id}`, extra = {}) {
  return {
    id,
    title,
    artist,
    duration: 200,
    thumb: "",
    ...extra,
  };
}

function emptySignals(overrides = {}) {
  return {
    knownGoodTrackIds: new Set(),
    followedArtistKeys: new Set(),
    latelyArtistScores: new Map(),
    artistSkipCounts: new Map(),
    hiddenTrackIds: new Set(),
    hiddenArtistWeights: new Map(),
    sessionDismissedArtists: new Map(),
    relatedArtistVotes: new Map(),
    ...overrides,
  };
}

const zeroRng = () => 0;

test("multi-seed radio consensus ranks tracks nominated by multiple playlist seeds highest", () => {
  const playlist = [
    mkTrack("p1", "SeedA"),
    mkTrack("p2", "SeedB"),
    mkTrack("p3", "SeedC"),
    mkTrack("p4", "SeedD"),
  ];
  const profile = buildPlaylistProfile(playlist);

  const singleHit = mkTrack("one_hit", "GenericPop");
  const twoHit = mkTrack("two_hit", "CloseVibe");
  const threeHit = mkTrack("three_hit", "ExactVibe");

  const radioBatches = [
    { seedId: "p1", seedArtistKey: "seeda", tracks: [singleHit, twoHit, threeHit] },
    { seedId: "p2", seedArtistKey: "seedb", tracks: [twoHit, threeHit] },
    { seedId: "p3", seedArtistKey: "seedc", tracks: [threeHit] },
  ];

  const ranked = rankSmartCandidates(radioBatches, [], {
    profile,
    excludeIds: new Set(playlist.map((t) => t.id)),
    excludeKeys: new Set(),
    signals: emptySignals(),
    limit: 5,
    rng: zeroRng,
  });

  assert.deepEqual(
    ranked.map((t) => t.id),
    ["three_hit", "two_hit", "one_hit"]
  );
});

test("ranking boosts related-artist graph & personal taste, and demotes skipped or hidden artists", () => {
  const playlist = [mkTrack("p1", "CoreArtist"), mkTrack("p2", "CoreArtist")];
  const profile = buildPlaylistProfile(playlist);

  const relatedBridge = mkTrack("rel_bridge", "SceneMate");
  const skippedArtist = mkTrack("skip_song", "SkippedBand");
  const hiddenSong = mkTrack("hidden_song", "NeutralBand");
  const normalSong = mkTrack("normal_song", "AnotherBand");

  const radioBatches = [
    {
      seedId: "p1",
      seedArtistKey: "coreartist",
      tracks: [skippedArtist, hiddenSong, normalSong, relatedBridge],
    },
  ];

  const signals = emptySignals({
    relatedArtistVotes: new Map([["scenemate", 2]]),
    knownGoodTrackIds: new Set(["rel_bridge"]),
    artistSkipCounts: new Map([["skippedband", 5]]),
    hiddenTrackIds: new Set(["hidden_song"]),
  });

  const ranked = rankSmartCandidates(radioBatches, [], {
    profile,
    excludeIds: new Set(["p1", "p2"]),
    excludeKeys: new Set(),
    signals,
    limit: 5,
    rng: zeroRng,
  });

  assert.equal(ranked.some((t) => t.id === "hidden_song"), false, "Home-hidden track excluded");
  assert.equal(ranked[0].id, "rel_bridge", "related artist + personal bridge ranks #1");
  assert.ok(
    ranked.findIndex((t) => t.id === "normal_song") <
      (ranked.findIndex((t) => t.id === "skip_song") === -1 ? 99 : ranked.findIndex((t) => t.id === "skip_song")),
    "chronically skipped artist demoted below neutral candidate"
  );
});

test("studio playlists penalize random live/slowed/karaoke/upload versions", () => {
  const playlist = [
    mkTrack("p1", "A1", "Clean Studio One"),
    mkTrack("p2", "A2", "Clean Studio Two"),
    mkTrack("p3", "A3", "Clean Studio Three"),
    mkTrack("p4", "A4", "Clean Studio Four"),
  ];
  const profile = buildPlaylistProfile(playlist);
  assert.equal(profile.allowsAltVersions, false);

  const slowed = mkTrack("slowed", "BandX", "Hit Track (Slowed + Reverb)", { videoType: "upload" });
  const studio = mkTrack("studio", "BandY", "Real Studio Song", { videoType: "song" });

  const ranked = rankSmartCandidates(
    [{ seedId: "p1", seedArtistKey: "a1", tracks: [slowed, studio] }],
    [],
    {
      profile,
      excludeIds: new Set(playlist.map((t) => t.id)),
      excludeKeys: new Set(),
      signals: emptySignals(),
      limit: 2,
      rng: zeroRng,
    }
  );

  assert.equal(ranked[0].id, "studio");
});

test("familiarity vs discovery balance caps playlist artists to ~40% when discovery candidates exist", () => {
  const playlist = [
    mkTrack("p1", "CoreA"),
    mkTrack("p2", "CoreA"),
    mkTrack("p3", "CoreB"),
    mkTrack("p4", "CoreC"),
    mkTrack("p5", "CoreD"),
  ];
  const profile = buildPlaylistProfile(playlist);

  const familiar = [
    mkTrack("fa", "CoreA"),
    mkTrack("fb", "CoreB"),
    mkTrack("fc", "CoreC"),
    mkTrack("fd", "CoreD"),
  ];
  const discovery = [
    mkTrack("d1", "New1"),
    mkTrack("d2", "New2"),
    mkTrack("d3", "New3"),
    mkTrack("d4", "New4"),
  ];

  const ranked = rankSmartCandidates(
    [{ seedId: "p1", seedArtistKey: "corea", tracks: [...familiar, ...discovery] }],
    [],
    {
      profile,
      excludeIds: new Set(playlist.map((t) => t.id)),
      excludeKeys: new Set(),
      signals: emptySignals(),
      limit: 5,
      maxPlaylistArtistShare: 0.4,
      rng: zeroRng,
    }
  );

  assert.equal(ranked.length, 5);
  const familiarPicked = ranked.filter((t) => ["CoreA", "CoreB", "CoreC", "CoreD"].includes(t.artist));
  assert.equal(familiarPicked.length, 2, "at most ceil(5 * 0.4) = 2 familiar playlist artists");
});

test("selectRepresentativeSeeds picks core playlist artists and distinct breadth seeds", () => {
  const pool = [
    mkTrack("a1", "MainArtist"),
    mkTrack("a2", "MainArtist"),
    mkTrack("a3", "MainArtist"),
    mkTrack("b1", "SecondCore"),
    mkTrack("b2", "SecondCore"),
    mkTrack("c1", "Other1"),
    mkTrack("d1", "Other2"),
    mkTrack("e1", "Other3"),
  ];
  const profile = buildPlaylistProfile(pool);
  const seeds = selectRepresentativeSeeds(pool, {
    profile,
    usedSeedIds: new Set(),
    seedTokens: new Map(),
    count: 4,
    rng: zeroRng,
  });

  assert.equal(seeds.length, 4);
  const artists = new Set(seeds.map((s) => s.artist));
  assert.equal(artists.size, 4, "all 4 seeds come from distinct artists");
  assert.ok(artists.has("MainArtist"), "core artist included");
  assert.ok(artists.has("SecondCore"), "second core artist included");
});

test("14-day recentShownIds cooldown pushes already-suggested tracks below fresh tracks, with fallback on tiny pools", () => {
  const playlist = [mkTrack("p1", "A"), mkTrack("p2", "B")];
  const profile = buildPlaylistProfile(playlist);

  const stale = mkTrack("stale", "Band1");
  const fresh = mkTrack("fresh", "Band2");

  const ranked = rankSmartCandidates(
    [
      { seedId: "p1", seedArtistKey: "a", tracks: [stale, fresh] },
      { seedId: "p2", seedArtistKey: "b", tracks: [stale] },
    ],
    [],
    {
      profile,
      excludeIds: new Set(["p1", "p2"]),
      excludeKeys: new Set(),
      signals: emptySignals({ recentShownIds: new Set(["stale"]) }),
      limit: 2,
      rng: zeroRng,
    }
  );

  // Even though `stale` had 2 seed hits, 14-day cooldown puts `fresh` first, while `stale` still survives as fallback.
  assert.deepEqual(
    ranked.map((t) => t.id),
    ["fresh", "stale"]
  );
});

test("Smart Shuffle vibe presets shift familiar vs discovery balance as configured", () => {
  const playlist = [mkTrack("p1", "CoreA"), mkTrack("p2", "CoreB"), mkTrack("p3", "CoreC")];
  const profile = buildPlaylistProfile(playlist);

  const familiar = [mkTrack("fa", "CoreA"), mkTrack("fb", "CoreB"), mkTrack("fc", "CoreC")];
  const discovery = [mkTrack("d1", "New1"), mkTrack("d2", "New2"), mkTrack("d3", "New3"), mkTrack("d4", "New4")];
  const batches = [{ seedId: "p1", seedArtistKey: "corea", tracks: [...familiar, ...discovery] }];

  const discOut = rankSmartCandidates(batches, [], {
    profile,
    excludeIds: new Set(["p1", "p2", "p3"]),
    excludeKeys: new Set(),
    signals: emptySignals(),
    vibe: "discovery",
    limit: 4,
    rng: zeroRng,
  });
  const famOut = rankSmartCandidates(batches, [], {
    profile,
    excludeIds: new Set(["p1", "p2", "p3"]),
    excludeKeys: new Set(),
    signals: emptySignals(),
    vibe: "familiar",
    limit: 4,
    rng: zeroRng,
  });

  const isFamiliar = (t) => ["CoreA", "CoreB", "CoreC"].includes(t.artist);
  assert.equal(discOut.filter(isFamiliar).length, 0, "discovery detaches completely from playlist artists when new artists exist");
  assert.ok(famOut.filter(isFamiliar).length >= 3, "familiar leans into playlist artists");
});

test("Session Vibe Window anchors half of seeds near now-playing on large collections", () => {
  const pool = Array.from({ length: 60 }, (_, i) => mkTrack(`t${i}`, `Artist${i}`));
  const profile = buildPlaylistProfile(pool);
  const windowIds = new Set(["t50", "t51", "t52", "t53"]);

  const seeds = selectRepresentativeSeeds(pool, {
    profile,
    usedSeedIds: new Set(),
    seedTokens: new Map(),
    sessionWindowIds: windowIds,
    count: 4,
    rng: zeroRng,
  });

  assert.equal(seeds.length, 4);
  const fromWindow = seeds.filter((s) => windowIds.has(s.id));
  assert.equal(fromWindow.length, 2, "half of seeds anchored in active Session Vibe Window");
});

test("DJ-aware transitionSlotAffinity rewards back-to-back taste pairs and smooth BPM/LUFS matches", () => {
  const prev = mkTrack("prev", "PrevBand");
  const next = mkTrack("next", "NextBand");
  const smooth = mkTrack("smooth", "PairMate");
  const jarring = mkTrack("jarring", "RandomLoud");

  const analysis = {
    prev: { head: 0, tail: 0, lufs: -10, onset: 0, intro: { bpm: 120, at: 0 }, outro: { bpm: 120, at: 0 } },
    smooth: { head: 0, tail: 0, lufs: -11, onset: 0, intro: { bpm: 122, at: 0 }, outro: { bpm: 122, at: 0 } },
    jarring: { head: 0, tail: 0, lufs: -22, onset: 0, intro: { bpm: 175, at: 0 }, outro: { bpm: 175, at: 0 } },
  };

  const ctx = {
    backToBackPairs: new Map([["pairmate|prevband", 3]]),
    getAnalysis: (id) => analysis[id] ?? null,
  };

  const sSmooth = transitionSlotAffinity(smooth, prev, next, ctx);
  const sJarring = transitionSlotAffinity(jarring, prev, next, ctx);
  assert.ok(sSmooth > sJarring + 1.5, `expected smooth transition (${sSmooth}) >> jarring (${sJarring})`);

  // Inside spliceSmartRecommendations, jarring ranked #0 should yield to smooth ranked #1 for that slot.
  const own = [mkTrack("u0", "Other0"), prev, next, mkTrack("u3", "Other3")];
  const res = spliceSmartRecommendations(own, [jarring, smooth], {
    interval: 3,
    firstOffset: 2,
    slotAffinity: (c, p, n) => transitionSlotAffinity(c, p, n, ctx),
  });
  assert.equal(res.tracks[2].id, "smooth", "slot chooses the smoother DJ transition");
});

test("buildPlaylistProfile captures topArtists names even when tracks lack artistId", () => {
  const imported = [
    mkTrack("i1", "Daft Punk feat. Pharrell"),
    mkTrack("i2", "Daft Punk"),
    mkTrack("i3", "Justice"),
  ];
  const profile = buildPlaylistProfile(imported);
  assert.equal(profile.topArtistIds.length, 0);
  assert.equal(profile.topArtists[0].name, "Daft Punk");
  assert.equal(profile.topArtists[0].count, 2);
});

test("selectRepresentativeSeeds caps positiveSeedIds to at most 1 seed so outlier tracks cannot hijack consensus", () => {
  const pool = [
    mkTrack("c1", "ChillA"),
    mkTrack("c2", "ChillA"),
    mkTrack("c3", "ChillB"),
    mkTrack("c4", "ChillB"),
    mkTrack("c5", "ChillC"),
    mkTrack("r1", "RapOutlier1"),
    mkTrack("r2", "RapOutlier2"),
  ];
  const profile = buildPlaylistProfile(pool.slice(0, 5));
  const seeds = selectRepresentativeSeeds(pool, {
    profile,
    usedSeedIds: new Set(),
    seedTokens: new Map(),
    positiveSeedIds: new Set(["r1", "r2"]),
    count: 3,
    rng: zeroRng,
  });
  const rapCount = seeds.filter((s) => s.id === "r1" || s.id === "r2").length;
  assert.equal(rapCount, 1, "at most 1 positive seed per batch preserves playlist consensus");
});
