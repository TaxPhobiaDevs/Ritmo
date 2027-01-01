import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPlaylistProfile,
  rankSmartCandidates,
  selectRepresentativeSeeds,
} from "../.test-build/smart-shuffle-rank.mjs";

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
