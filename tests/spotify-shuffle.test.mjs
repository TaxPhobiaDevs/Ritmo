import test from "node:test";
import assert from "node:assert/strict";
import {
  artistSpreadShuffle,
  fewerRepeatsShuffle,
  pickFreshStartIndex,
  shuffleTracks,
  smartShuffleCadence,
  spliceSmartRecommendations,
  standardShuffle,
  stripSmartFlag,
} from "../.test-build/shuffle.mjs";

function mkTrack(id, artist = "Artist", artistId = undefined) {
  return {
    id,
    title: `Track ${id}`,
    artist,
    ...(artistId ? { artistId } : {}),
    duration: 180,
    thumb: "",
  };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("standardShuffle preserves all elements and handles edge sizes", () => {
  assert.deepEqual(standardShuffle([]), []);
  const one = [mkTrack("a")];
  assert.deepEqual(standardShuffle(one), one);

  const items = Array.from({ length: 20 }, (_, i) => mkTrack(`t${i}`, `A${i}`));
  const out = standardShuffle(items, mulberry32(42));
  assert.equal(out.length, items.length);
  assert.deepEqual(out.map((t) => t.id).sort(), items.map((t) => t.id).sort());
  assert.notDeepEqual(out.map((t) => t.id), items.map((t) => t.id));
});

test("artistSpreadShuffle spaces an artist's songs across the playlist without back-to-back clumping", () => {
  // 4 artists x 5 tracks = 20 tracks (each artist is 25% of playlist).
  const tracks = [];
  for (const a of ["Alpha", "Beta", "Gamma", "Delta"]) {
    for (let i = 0; i < 5; i++) tracks.push(mkTrack(`${a}-${i}`, a));
  }

  let totalAdjacentSameArtist = 0;
  const trials = 50;
  for (let s = 1; s <= trials; s++) {
    const out = artistSpreadShuffle(tracks, mulberry32(s * 997));
    assert.equal(out.length, 20);
    assert.deepEqual(out.map((t) => t.id).sort(), tracks.map((t) => t.id).sort());
    for (let i = 1; i < out.length; i++) {
      if (out[i].artist === out[i - 1].artist) totalAdjacentSameArtist++;
    }
  }
  // Pure Fisher-Yates averages ~4.0 adjacent same-artist pairs per 20-track run (~200 over 50 runs).
  // Circular artist spacing with ±0.2/m jitter keeps adjacent same-artist pairs near zero.
  assert.ok(totalAdjacentSameArtist <= 10, `expected near-zero artist clumping, got ${totalAdjacentSameArtist} over ${trials} runs`);
});

test("artistSpreadShuffle groups featured credits with primary artist and handles dominant artists cleanly", () => {
  // Dominant artist has 12 of 15 tracks (>50%): must still return all 15 tracks cleanly with no loop.
  const tracks = [
    ...Array.from({ length: 12 }, (_, i) => mkTrack(`dom-${i}`, i % 2 === 0 ? "Solo Star" : "Solo Star feat. Guest")),
    mkTrack("o1", "Other 1"),
    mkTrack("o2", "Other 2"),
    mkTrack("o3", "Other 3"),
  ];
  const out = artistSpreadShuffle(tracks, mulberry32(7));
  assert.equal(out.length, 15);
  assert.deepEqual(out.map((t) => t.id).sort(), tracks.map((t) => t.id).sort());
});

test("fewerRepeatsShuffle pushes recently played tracks away from the front of the queue", () => {
  const tracks = Array.from({ length: 30 }, (_, i) => mkTrack(`t${i}`, `Artist ${i}`));
  const recentHistoryIds = ["t0", "t1", "t2", "t3", "t4"];
  const recentSet = new Set(recentHistoryIds);

  let fewerHitsInTop3 = 0;
  let stdHitsInTop3 = 0;
  const trials = 60;
  for (let s = 1; s <= trials; s++) {
    const fr = fewerRepeatsShuffle(tracks, recentHistoryIds, { rng: mulberry32(s * 131) });
    const std = standardShuffle(tracks, mulberry32(s * 131));
    assert.equal(fr.length, 30);
    for (let i = 0; i < 3; i++) {
      if (recentSet.has(fr[i].id)) fewerHitsInTop3++;
      if (recentSet.has(std[i].id)) stdHitsInTop3++;
    }
  }
  assert.ok(
    fewerHitsInTop3 < stdHitsInTop3 * 0.35,
    `expected Fewer Repeats (${fewerHitsInTop3}) to place far fewer recent tracks in top 3 than Standard (${stdHitsInTop3})`
  );
});

test("fewerRepeatsShuffle avoids starting immediately with the anchor track's artist", () => {
  const tracks = [
    mkTrack("a1", "SameArtist"),
    mkTrack("a2", "SameArtist"),
    mkTrack("b1", "OtherB"),
    mkTrack("c1", "OtherC"),
    mkTrack("d1", "OtherD"),
    mkTrack("e1", "OtherE"),
  ];
  let immediateRepeats = 0;
  for (let s = 1; s <= 40; s++) {
    const out = shuffleTracks(tracks, {
      style: "fewer-repeats",
      anchorArtist: "sameartist",
      rng: mulberry32(s * 313),
    });
    if (out[0].artist === "SameArtist") immediateRepeats++;
  }
  assert.equal(immediateRepeats, 0, "anchor artist should be pushed away from position 0 when alternatives exist");
});

test("pickFreshStartIndex prefers non-recently-played tracks in fewer-repeats mode", () => {
  const tracks = Array.from({ length: 20 }, (_, i) => mkTrack(`t${i}`, `Artist ${i}`));
  const recent = ["t0", "t1", "t2", "t3", "t4"];
  const recentSet = new Set(recent);
  let pickedRecent = 0;
  for (let s = 1; s <= 50; s++) {
    const idx = pickFreshStartIndex(tracks, "fewer-repeats", recent, mulberry32(s * 73));
    if (recentSet.has(tracks[idx].id)) pickedRecent++;
  }
  assert.equal(pickedRecent, 0, "fewer-repeats start picker should pick an unplayed track when available");
});

test("spliceSmartRecommendations interleaves at 3:1 ratio and never puts two recommendations back-to-back", () => {
  const own = Array.from({ length: 9 }, (_, i) => mkTrack(`u${i}`, `UserArtist ${i}`));
  const recs = Array.from({ length: 5 }, (_, i) => mkTrack(`r${i}`, `RecArtist ${i}`));

  const first = spliceSmartRecommendations(own, recs, { interval: 3, firstOffset: 2 });
  assert.equal(first.inserted, 3);
  assert.deepEqual(
    first.tracks.map((t) => (t.smartShuffle ? `*${t.id}` : t.id)),
    ["u0", "u1", "*r0", "u2", "u3", "u4", "*r1", "u5", "u6", "u7", "*r2", "u8"]
  );

  // Refilling an already-spliced queue must never place two recommendations adjacent.
  const moreOwn = [...first.tracks, mkTrack("u9", "A9"), mkTrack("u10", "A10"), mkTrack("u11", "A11")];
  const second = spliceSmartRecommendations(moreOwn, [mkTrack("r3", "R3"), mkTrack("r4", "R4")], { interval: 3, firstOffset: 2 });
  assert.equal(second.inserted, 1);
  for (let i = 1; i < second.tracks.length; i++) {
    assert.ok(!(second.tracks[i].smartShuffle && second.tracks[i - 1].smartShuffle), "no back-to-back smart tracks");
  }
});

test("stripSmartFlag removes transient smartShuffle flag without mutating clean tracks", () => {
  const clean = mkTrack("a");
  assert.equal(stripSmartFlag(clean), clean);
  const smart = { ...clean, smartShuffle: true };
  const stripped = stripSmartFlag(smart);
  assert.equal("smartShuffle" in stripped, false);
  assert.deepEqual(stripped, clean);
});

test("spliceSmartRecommendations avoids placing a recommendation next to the same artist", () => {
  const own = [
    mkTrack("u0", "Alpha"),
    mkTrack("u1", "Beta"),
    mkTrack("u2", "Gamma"),
    mkTrack("u3", "Delta"),
    mkTrack("u4", "Epsilon"),
  ];
  // First recommendation shares artist with u1 ("Beta"); second ("Zeta") clashes with neither u1 nor u2.
  const recs = [mkTrack("r_beta", "Beta"), mkTrack("r_zeta", "Zeta")];
  const res = spliceSmartRecommendations(own, recs, { interval: 3, firstOffset: 2 });
  assert.equal(res.inserted, 2);
  // Slot between u1 (Beta) and u2 (Gamma) must choose r_zeta instead of r_beta.
  assert.equal(res.tracks[2].id, "r_zeta");
  assert.equal(res.tracks[2].smartShuffle, true);
});

test("smartShuffleCadence scales insertion frequency per vibe (Familiar 1:4, Balanced 1:3, Discovery 1:2)", () => {
  assert.deepEqual(smartShuffleCadence("familiar"), { interval: 4, firstOffset: 3 });
  assert.deepEqual(smartShuffleCadence("balanced"), { interval: 3, firstOffset: 2 });
  assert.deepEqual(smartShuffleCadence("discovery"), { interval: 2, firstOffset: 1 });

  const own = Array.from({ length: 8 }, (_, i) => mkTrack(`u${i}`, `Own${i}`));
  const recs = Array.from({ length: 6 }, (_, i) => mkTrack(`r${i}`, `Rec${i}`));
  const fam = spliceSmartRecommendations(own, recs, smartShuffleCadence("familiar"));
  const bal = spliceSmartRecommendations(own, recs, smartShuffleCadence("balanced"));
  const disc = spliceSmartRecommendations(own, recs, smartShuffleCadence("discovery"));
  assert.equal(fam.inserted, 2);
  assert.equal(bal.inserted, 3);
  assert.equal(disc.inserted, 4);
});
