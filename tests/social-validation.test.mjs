/** Shared social validators (src/lib/socialValidation.ts): they must never pass what 0011 refuses. */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// platform "browser": a node:* import would fail the bundle.
const mod = build({
  entryPoints: [fileURLToPath(new URL("../src/lib/socialValidation.ts", import.meta.url))],
  bundle: true,
  platform: "browser",
  format: "esm",
  write: false,
}).then((r) => import(`data:text/javascript;base64,${Buffer.from(r.outputFiles[0].text).toString("base64")}`));

const THUMB = "https://i.ytimg.com/vi/x/hq.jpg";
const UUID = "12345678-1234-1234-1234-123456789abc";
const song = (i = 0, extra = {}) => ({ id: `trk${String(i).padStart(8, "0")}`, title: "T", artist: "A", duration: 60, thumb: THUMB, ...extra });

test("friend codes and handles", async () => {
  const m = await mod;
  assert.equal(m.normalizeFriendCode("k7m3-9p2x"), "K7M39P2X");
  assert.equal(m.normalizeFriendCode(" K7M3 9P2X "), "K7M39P2X");
  assert.equal(m.formatFriendCode("K7M39P2X"), "K7M3-9P2X");
  assert.equal(m.friendLink("K7M39P2X"), "ritmo://friend/K7M39P2X");
  for (const bad of ["K7M39P2", "K7M39P20", "K7M39P2O", "K7M39P21", "K7M39P2I", "K7M39P2L"]) assert.equal(m.normalizeFriendCode(bad), null, bad);
  assert.equal(m.normalizeHandle(" @Alice_99 "), "alice_99");
  assert.equal(m.handleProblem("@Alice_99"), null);
  for (const bad of ["ab", "a".repeat(21), "al ice", "@@alice"]) assert.equal(typeof m.handleProblem(bad), "string", bad);
});

test("friendQueryIn", async () => {
  const m = await mod;
  assert.equal(m.friendQueryIn("ritmo://friend/k7m3-9p2x/"), "K7M39P2X");
  assert.equal(m.friendQueryIn("ritmo://friend/@Alice_99"), "@alice_99");
  assert.equal(m.friendQueryIn("k7m3 9p2x"), "K7M39P2X");
  assert.equal(m.friendQueryIn("@Alice_99"), "@alice_99");
  assert.equal(m.friendQueryIn("alice"), "@alice");
  assert.equal(m.friendQueryIn(" Alice_99 "), "@alice_99");
  assert.equal(m.friendQueryIn("samantha"), "SAMANTHA", "reads as a code: the server tries it as a handle too");
  for (const bad of ["https://x.com/friend/abc", "ritmo://friend/a/b", "ritmo://room/ABCDEF", "ritmo://friend/alice", "al ice", "a%", "@a", "a", ""])
    assert.equal(m.friendQueryIn(bad), null, bad);
});

test("cleanMessageBody", async () => {
  const m = await mod;
  assert.equal(m.cleanMessageBody("a\r\nb\tc\u0007"), "a\nb c");
  assert.equal(m.cleanMessageBody(" \n\u0000 "), "");
  assert.equal(m.cleanMessageBody("a\ud800b"), "a\ufffdb");
  assert.equal(m.cleanMessageBody("x".repeat(999) + "😂"), "x".repeat(999));
  assert.equal(m.cleanMessageBody("x".repeat(998) + "😂z"), "x".repeat(998) + "😂");
});

test("cleanThumb", async () => {
  const m = await mod;
  for (const ok of [THUMB, "https://lh3.googleusercontent.com/a", "https://yt3.ggpht.com/a"]) assert.equal(m.cleanThumb(ok), ok);
  for (const bad of ["http://i.ytimg.com/x", "https://ytimg.com.evil.example/x", "https://evilytimg.com/x", "https://i.ytimg.com:8/x", "data:image/png,x", "https://i.ytimg.com/a b", "https://i.ytimg.com/\u0000", "https://i.ytimg.com/\ud800", null])
    assert.equal(m.cleanThumb(bad), "", String(bad));
});

test("socialTrack", async () => {
  const m = await mod;
  assert.equal(m.socialTrack({ ...song(), id: "local:x" }), null);
  const t = m.socialTrack(song(1, { addedBy: { userId: UUID, name: "Bo" }, episode: true, title: "a\u0000b\ud800", thumb: "https://evil.example/p" }));
  assert.equal("addedBy" in t, false);
  assert.equal(m.socialTrack(song(1, { localPath: "C:/a.mp3" })), null);
  assert.equal(m.parseAttachment({ kind: "track", track: song(1, { localPath: "C:/a.mp3" }) }), null);
  assert.equal(t.episode, true);
  assert.equal(t.title, "ab\ufffd");
  assert.equal(t.thumb, "");
  // Over the server's 4096 bytes although every field is within its own limit.
  const wide = "界".repeat(300);
  assert.equal(m.socialTrack(song(2, { title: wide, artist: wide, album: wide, thumb: THUMB + "a".repeat(1900) })), null);
});

test("snapshotTracks", async () => {
  const m = await mod;
  const songs = Array.from({ length: 600 }, (_, i) => song(i));
  const locals = Array.from({ length: 3 }, (_, i) => ({ ...song(), id: `local:${i}` }));
  const r = m.snapshotTracks([...locals, ...songs]);
  assert.deepEqual([r.tracks.length, r.skippedLocal, r.overLimit], [500, 3, 100]);
  const downloaded = m.snapshotTracks([song(1, { localPath: "C:/a.mp3" }), song(2)]);
  assert.deepEqual([downloaded.tracks.map((s) => s.id), downloaded.skippedLocal], [[song(2).id], 1]);
  // Long titles hit the server's 262144 bytes before 500 songs.
  const big = m.snapshotTracks(songs.slice(0, 500).map((s) => ({ ...s, title: "界".repeat(300) })));
  assert.ok(big.tracks.length < 500);
  assert.equal(big.tracks.length + big.overLimit, 500);
  assert.ok(Buffer.byteLength(JSON.stringify(big.tracks)) <= 262144);
});

test("parseAttachment", async () => {
  const m = await mod;
  const all = [
    { kind: "track", track: song() },
    { kind: "album", browseId: "MPRE_1", title: "T", artist: "", year: "2020", thumb: THUMB },
    { kind: "artist", browseId: "UC1", name: "N", thumb: "" },
    { kind: "yt_playlist", browseId: "VL1", title: "T", subtitle: "S", thumb: THUMB },
    { kind: "playlist_snapshot", shareId: UUID, name: "N", trackCount: 2, totalDurationSec: 120, coverThumbs: [THUMB] },
    { kind: "podcast", browseId: "MPSP1", title: "T", author: "", thumb: THUMB },
    { kind: "room_invite", inviteId: UUID, code: "ABC234", title: null, hostName: "H", track: song(), expiresAtMs: 1 },
    { kind: "replay_snapshot", periodLabel: "2026", totalMs: 5, plays: 1, topTrack: { title: "T", artist: "A", thumb: THUMB }, topArtist: { name: "N", thumb: "" }, topAlbum: null },
  ];
  for (const a of all) assert.deepEqual(m.parseAttachment({ ...a, extra: 1 }), a, a.kind);
  assert.equal(m.parseAttachment({ kind: "nope" }), null);
  assert.equal(m.parseAttachment(null), null);
  assert.equal(m.parseAttachment({ ...all[1], browseId: undefined }), null);
  assert.equal(m.parseAttachment({ ...all[1], title: "x".repeat(301) }), null);
  assert.equal(m.parseAttachment({ ...all[1], title: "😂".repeat(300) })?.kind, "album");
  assert.equal(m.parseAttachment({ ...all[7], topArtist: { thumb: "" } }), null);
  assert.equal(m.parseAttachment({ ...all[7], plays: 2e9 }), null);
});

test("every reaction emoji is one the server accepts", async () => {
  const sql = readFileSync(new URL("../supabase/migrations/0011-friends-and-chat.sql", import.meta.url), "utf8");
  for (const e of (await mod).SOCIAL_EMOJIS) assert.ok(sql.includes(e), e);
});
