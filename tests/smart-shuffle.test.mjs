import test from "node:test";
import assert from "node:assert/strict";
import { boot, flushMicrotasks, play, read, track } from "./automix-harness.mjs";

const Y = (name) => name.padEnd(11, "_");
const yt = (name, artist = `Artist ${name}`, seconds = 180) => ({
  ...track(Y(name), seconds),
  title: `Song ${name}`,
  artist,
});

const radioPage = (names, next = null) => ({
  tracks: names.map((n) => ({
    ...yt(n, `RecArtist ${n}`),
    videoType: "song",
  })),
  next,
  seed: { artist: "SeedArtist" },
});

async function settle(rounds = 30) {
  for (let i = 0; i < rounds; i++) await flushMicrotasks(4);
}

test("Smart Shuffle 3-state cycle on eligible user playlist: OFF -> SHUFFLE -> SMART_SHUFFLE -> OFF", async () => {
  const h = await boot({ fadeSeconds: 0, smartShuffle: true });
  try {
    const p = h.engine.usePlayer;
    const lib = h.engine.useLibrary;
    const plSongs = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"].map((n) => yt(n));
    const pl = lib.getState().createPlaylist("Roadtrip");
    for (const s of plSongs) lib.getState().addToPlaylist(pl.id, s);

    globalThis.__radio = async () => radioPage(["r1", "r2", "r3", "r4", "r5"]);

    p.getState().playQueue(plSongs, 0, pl.id);
    await settle();
    assert.equal(p.getState().shuffle, false);
    assert.equal(p.getState().smartShuffle, false);

    // Tap 1: OFF -> SHUFFLE
    p.getState().toggleShuffle();
    assert.equal(p.getState().shuffle, true);
    assert.equal(p.getState().smartShuffle, false);
    assert.equal(p.getState().queue.some((t) => t.smartShuffle), false);

    // Tap 2: SHUFFLE -> SMART_SHUFFLE
    p.getState().toggleShuffle();
    assert.equal(p.getState().shuffle, true);
    assert.equal(p.getState().smartShuffle, true);
    await settle();

    const q = p.getState().queue;
    const smartTracks = q.filter((t) => t.smartShuffle);
    assert.ok(smartTracks.length >= 2, `expected Smart Shuffle recommendations spliced in, got ${smartTracks.length}`);
    // Never back-to-back smart tracks.
    for (let i = 1; i < q.length; i++) {
      assert.ok(!(q[i].smartShuffle && q[i - 1].smartShuffle), "no adjacent Smart Shuffle tracks");
    }
    // Non-destructive: source playlist in Library is untouched.
    assert.equal(lib.getState().getPlaylist(pl.id).tracks.length, plSongs.length);

    // Tap 3: SMART_SHUFFLE -> OFF (strips upcoming smart tracks and restores playlist order).
    p.getState().toggleShuffle();
    assert.equal(p.getState().shuffle, false);
    assert.equal(p.getState().smartShuffle, false);
    assert.equal(p.getState().queue.some((t) => t.smartShuffle), false);
    assert.deepEqual(
      p.getState().queue.map((t) => t.id),
      plSongs.map((t) => t.id),
      "original playlist order restored cleanly"
    );
  } finally {
    await settle();
    h.restore();
  }
});

test("ineligible contexts (albums, generic queues, local-only playlists, setting disabled) cycle only OFF <-> SHUFFLE", async () => {
  const h = await boot({ fadeSeconds: 0, smartShuffle: true });
  try {
    const p = h.engine.usePlayer;
    const lib = h.engine.useLibrary;

    // 1. Generic queue / album (playingFrom === null)
    await play(h, ["a1", "a2", "a3", "a4"].map((n) => yt(n)));
    p.getState().toggleShuffle();
    assert.equal(p.getState().shuffle, true);
    assert.equal(p.getState().smartShuffle, false);
    p.getState().toggleShuffle();
    assert.equal(p.getState().shuffle, false);
    assert.equal(p.getState().smartShuffle, false);

    // 2. Local-only playlist (ids are not 11-char YouTube radio seeds)
    const localSongs = [track("local:a", 120), track("local:b", 120), track("local:c", 120)];
    const localPl = lib.getState().createPlaylist("Local");
    for (const s of localSongs) lib.getState().addToPlaylist(localPl.id, s);
    p.getState().playQueue(localSongs, 0, localPl.id);
    p.getState().toggleShuffle();
    assert.equal(p.getState().shuffle, true);
    p.getState().toggleShuffle();
    assert.equal(p.getState().shuffle, false, "local-only playlist skips Smart Shuffle");

    // 3. Eligible playlist when smartShuffleEnabled setting is OFF
    const onlineSongs = ["o1", "o2", "o3", "o4"].map((n) => yt(n));
    const onlinePl = lib.getState().createPlaylist("Online");
    for (const s of onlineSongs) lib.getState().addToPlaylist(onlinePl.id, s);
    h.engine.useSettings.getState().setSmartShuffleEnabled(false);
    p.getState().playQueue(onlineSongs, 0, onlinePl.id);
    p.getState().toggleShuffle();
    assert.equal(p.getState().shuffle, true);
    p.getState().toggleShuffle();
    assert.equal(p.getState().shuffle, false, "setting disables 3rd Smart Shuffle state");
  } finally {
    await settle();
    h.restore();
  }
});

test("turning Smart Shuffle off while a recommended track is playing keeps it playing and strips future recommendations", async () => {
  const h = await boot({ fadeSeconds: 0, smartShuffle: true });
  try {
    const p = h.engine.usePlayer;
    const lib = h.engine.useLibrary;
    const plSongs = ["p1", "p2", "p3", "p4", "p5", "p6", "p7"].map((n) => yt(n));
    const pl = lib.getState().createPlaylist("Mix");
    for (const s of plSongs) lib.getState().addToPlaylist(pl.id, s);

    globalThis.__radio = async () => radioPage(["r1", "r2", "r3", "r4"]);

    p.getState().playQueue(plSongs, 0, pl.id);
    p.getState().toggleShuffle();
    p.getState().toggleShuffle();
    await settle();

    const firstSmartIdx = p.getState().queue.findIndex((t) => t.smartShuffle);
    assert.ok(firstSmartIdx > 0, "at least one smart track injected");
    const smartId = p.getState().queue[firstSmartIdx].id;
    p.getState().jumpTo(firstSmartIdx);
    assert.equal(read(h).id, smartId);

    // Turn Smart Shuffle OFF while the smart track is playing.
    p.getState().toggleShuffle();
    assert.equal(p.getState().shuffle, false);
    assert.equal(p.getState().smartShuffle, false);
    assert.equal(read(h).id, smartId, "currently playing recommended track is not cut off");
    const upcoming = p.getState().queue.slice(p.getState().index + 1);
    assert.equal(upcoming.some((t) => t.smartShuffle), false, "all future recommendations stripped immediately");
  } finally {
    await settle();
    h.restore();
  }
});

test("saveSmartTrack ('+') adds song permanently to the active playlist and clears its sparkle flag", async () => {
  const h = await boot({ fadeSeconds: 0, smartShuffle: true });
  try {
    const p = h.engine.usePlayer;
    const lib = h.engine.useLibrary;
    const plSongs = ["p1", "p2", "p3", "p4", "p5", "p6"].map((n) => yt(n));
    const pl = lib.getState().createPlaylist("Gym");
    for (const s of plSongs) lib.getState().addToPlaylist(pl.id, s);

    globalThis.__radio = async () => radioPage(["r1", "r2", "r3"]);

    p.getState().playQueue(plSongs, 0, pl.id);
    p.getState().toggleShuffle();
    p.getState().toggleShuffle();
    await settle();

    const smartIdx = p.getState().queue.findIndex((t) => t.smartShuffle);
    assert.ok(smartIdx > 0);
    const savedId = p.getState().queue[smartIdx].id;

    const ok = h.engine.saveSmartTrack(smartIdx);
    assert.equal(ok, true);
    assert.equal(p.getState().queue[smartIdx].smartShuffle, undefined, "promoted queue track loses sparkle flag");
    const stored = lib.getState().getPlaylist(pl.id).tracks.find((t) => t.id === savedId);
    assert.ok(stored, "saved track is now in the playlist");
    assert.equal("smartShuffle" in stored, false, "saved track in library carries no transient flag");
  } finally {
    await settle();
    h.restore();
  }
});

test("dismissSmartTrack ('-') removes the recommendation and blocks it from reappearing", async () => {
  const h = await boot({ fadeSeconds: 0, smartShuffle: true });
  try {
    const p = h.engine.usePlayer;
    const lib = h.engine.useLibrary;
    const plSongs = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"].map((n) => yt(n));
    const pl = lib.getState().createPlaylist("Focus");
    for (const s of plSongs) lib.getState().addToPlaylist(pl.id, s);

    globalThis.__radio = async () => radioPage(["r1", "r2", "r3", "r4"]);

    p.getState().playQueue(plSongs, 0, pl.id);
    p.getState().toggleShuffle();
    p.getState().toggleShuffle();
    await settle();

    const smartIdx = p.getState().queue.findIndex((t) => t.smartShuffle);
    assert.ok(smartIdx > 0);
    const dismissedId = p.getState().queue[smartIdx].id;

    h.engine.dismissSmartTrack(smartIdx);
    await settle();
    assert.equal(p.getState().queue.some((t) => t.id === dismissedId), false, "dismissed track removed and stays out");
  } finally {
    await settle();
    h.restore();
  }
});

test("race condition: turning Smart Shuffle off while radio fetch is in flight drops the stale response", async () => {
  const h = await boot({ fadeSeconds: 0, smartShuffle: true });
  try {
    const p = h.engine.usePlayer;
    const lib = h.engine.useLibrary;
    const plSongs = ["p1", "p2", "p3", "p4", "p5", "p6"].map((n) => yt(n));
    const pl = lib.getState().createPlaylist("Late");
    for (const s of plSongs) lib.getState().addToPlaylist(pl.id, s);

    let resolveRadio;
    globalThis.__radio = () => new Promise((r) => { resolveRadio = r; });

    p.getState().playQueue(plSongs, 0, pl.id);
    p.getState().toggleShuffle(); // SHUFFLE
    p.getState().toggleShuffle(); // SMART_SHUFFLE (starts in-flight fetch)
    await flushMicrotasks(4);

    // User immediately turns Smart Shuffle OFF before radio responds.
    p.getState().toggleShuffle();
    assert.equal(p.getState().smartShuffle, false);

    // Late network response arrives.
    resolveRadio?.(radioPage(["late1", "late2", "late3"]));
    await settle();

    assert.equal(p.getState().queue.some((t) => t.smartShuffle), false, "stale response never pollutes queue");
  } finally {
    await settle();
    h.restore();
  }
});

test("offline / failed radio fetch keeps shuffled playback running cleanly without crashing", async () => {
  const h = await boot({ fadeSeconds: 0, smartShuffle: true });
  try {
    const p = h.engine.usePlayer;
    const lib = h.engine.useLibrary;
    const plSongs = ["p1", "p2", "p3", "p4", "p5"].map((n) => yt(n));
    const pl = lib.getState().createPlaylist("Offline");
    for (const s of plSongs) lib.getState().addToPlaylist(pl.id, s);

    globalThis.__radio = async () => { throw new Error("offline"); };

    p.getState().playQueue(plSongs, 0, pl.id);
    p.getState().toggleShuffle();
    p.getState().toggleShuffle();
    await settle();

    assert.equal(p.getState().playing, true);
    assert.equal(p.getState().queue.length, plSongs.length);
    assert.equal(p.getState().queue.some((t) => t.smartShuffle), false);
  } finally {
    await settle();
    h.restore();
  }
});

test("disabling smartShuffleEnabled in Settings immediately turns off active Smart Shuffle and clears recommendations", async () => {
  const h = await boot({ fadeSeconds: 0, smartShuffle: true });
  try {
    const p = h.engine.usePlayer;
    const lib = h.engine.useLibrary;
    const plSongs = ["p1", "p2", "p3", "p4", "p5", "p6"].map((n) => yt(n));
    const pl = lib.getState().createPlaylist("SettingsTest");
    for (const s of plSongs) lib.getState().addToPlaylist(pl.id, s);

    globalThis.__radio = async () => radioPage(["r1", "r2", "r3"]);

    p.getState().playQueue(plSongs, 0, pl.id);
    p.getState().toggleShuffle();
    p.getState().toggleShuffle();
    await settle();
    assert.ok(p.getState().queue.some((t) => t.smartShuffle));

    h.engine.useSettings.getState().setSmartShuffleEnabled(false);
    await settle();
    assert.equal(p.getState().smartShuffle, false);
    assert.equal(p.getState().shuffle, true, "regular shuffle stays on");
    assert.equal(p.getState().queue.some((t) => t.smartShuffle), false, "upcoming smart tracks removed");
  } finally {
    await settle();
    h.restore();
  }
});

test("repeat-all nextPass strips transient Smart Shuffle tracks so stale suggestions don't loop verbatim", async () => {
  const h = await boot({ fadeSeconds: 0 });
  try {
    const q = [
      yt("u1"),
      { ...yt("r1"), smartShuffle: true },
      yt("u2"),
      yt("u3"),
      { ...yt("r2"), smartShuffle: true },
    ];
    const pass = h.engine.nextPass(q);
    assert.equal(pass.some((t) => t.smartShuffle), false);
    assert.deepEqual(pass.map((t) => t.id).sort(), [Y("u1"), Y("u2"), Y("u3")].sort());
  } finally {
    await settle();
    h.restore();
  }
});

test("Liked Songs supports Smart Shuffle and '+' saves directly to Liked Songs", async () => {
  const h = await boot({ fadeSeconds: 0, smartShuffle: true });
  try {
    const p = h.engine.usePlayer;
    const lib = h.engine.useLibrary;
    const likedSongs = ["l1", "l2", "l3", "l4", "l5", "l6"].map((n) => yt(n));
    for (const s of likedSongs) lib.getState().toggleLike(s);

    globalThis.__radio = async () => radioPage(["lr1", "lr2", "lr3"]);

    p.getState().playQueue(likedSongs, 0, "__liked__");
    p.getState().toggleShuffle();
    p.getState().toggleShuffle();
    await settle();

    assert.equal(p.getState().smartShuffle, true);
    const smartIdx = p.getState().queue.findIndex((t) => t.smartShuffle);
    assert.ok(smartIdx > 0, "recommendation injected into Liked Songs");
    const savedId = p.getState().queue[smartIdx].id;

    assert.equal(h.engine.saveSmartTrack(smartIdx), true);
    assert.equal(lib.getState().isLiked(savedId), true, "saved track is now in Liked Songs");
    assert.equal(p.getState().queue[smartIdx].smartShuffle, undefined);
  } finally {
    await settle();
    h.restore();
  }
});

test("Smart Shuffle v2 queries multiple playlist seeds and prioritizes multi-seed consensus tracks", async () => {
  const h = await boot({ fadeSeconds: 0, smartShuffle: true });
  try {
    const p = h.engine.usePlayer;
    const lib = h.engine.useLibrary;
    const plSongs = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"].map((n) => yt(n, `PlArtist ${n}`));
    const pl = lib.getState().createPlaylist("IndieVibe");
    for (const s of plSongs) lib.getState().addToPlaylist(pl.id, s);

    const queriedSeeds = new Set();
    let idx = 0;
    globalThis.__radio = async (seedId) => {
      queriedSeeds.add(seedId);
      const unique = `u${++idx}`;
      // Every seed nominates `cons1` (multi-seed consensus) plus a one-off noise track.
      return radioPage([unique, "cons1"]);
    };

    p.getState().playQueue(plSongs, 0, pl.id);
    p.getState().toggleShuffle();
    p.getState().toggleShuffle();
    await settle();

    assert.ok(queriedSeeds.size >= 3, `expected >=3 playlist seeds queried in parallel, got ${queriedSeeds.size}`);
    const firstSmart = p.getState().queue.find((t) => t.smartShuffle);
    assert.ok(firstSmart, "at least one smart track injected");
    assert.equal(firstSmart.id, Y("cons1"), "consensus track nominated by multiple seeds is placed first");
  } finally {
    await settle();
    h.restore();
  }
});

test("Smart Shuffle v3 persists shown & dismissed memory per playlist and purges same-artist upcoming recs on '-'", async () => {
  const h = await boot({ fadeSeconds: 0, smartShuffle: true });
  try {
    const p = h.engine.usePlayer;
    const lib = h.engine.useLibrary;
    const mem = h.engine.useSmartShuffleMemory;
    const plSongs = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"].map((n) => yt(n, `PlArtist ${n}`));
    const pl = lib.getState().createPlaylist("MemoryTest");
    for (const s of plSongs) lib.getState().addToPlaylist(pl.id, s);

    // Return two tracks from the same recommended artist + one from another artist.
    globalThis.__radio = async () => ({
      tracks: [
        { ...yt("bad1", "RejectedArtist"), videoType: "song" },
        { ...yt("bad2", "RejectedArtist"), videoType: "song" },
        { ...yt("good1", "FreshArtist"), videoType: "song" },
        { ...yt("good2", "AnotherArtist"), videoType: "song" },
      ],
      next: null,
      seed: { artist: "SeedArtist" },
    });

    p.getState().playQueue(plSongs, 0, pl.id);
    p.getState().toggleShuffle();
    p.getState().toggleShuffle();
    await settle();

    // Shown recommendations were recorded in persistent per-playlist memory.
    const shownKeys = Object.keys(mem.getState().byContext[pl.id]?.shown ?? {});
    assert.ok(shownKeys.length >= 2, "recommended tracks persisted in shown memory");

    // Inject a second upcoming track by the exact same artist as the first smart track to test live purge.
    const firstSmartIdx = p.getState().queue.findIndex((t) => t.smartShuffle);
    assert.ok(firstSmartIdx > 0);
    const firstSmart = p.getState().queue[firstSmartIdx];
    const extraSameArtist = { ...yt("extra_same", firstSmart.artist), smartShuffle: true };
    p.setState({ queue: [...p.getState().queue, extraSameArtist] });

    // Dismiss with "-": removes both the dismissed track and future smart tracks by that artist, and persists dismissal.
    h.engine.dismissSmartTrack(firstSmartIdx);
    await settle();
    assert.equal(p.getState().queue.some((t) => t.id === firstSmart.id), false);
    assert.equal(p.getState().queue.some((t) => t.id === extraSameArtist.id), false, "same-artist future smart track purged live");
    assert.ok(mem.getState().byContext[pl.id]?.dismissed?.[firstSmart.id], "dismissal persisted in per-playlist memory");
  } finally {
    await settle();
    h.restore();
  }
});
