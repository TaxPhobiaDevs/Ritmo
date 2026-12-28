/**
 * Friends and chat against a fake Supabase (backend/services/social.ts): one channel per person that
 * comes back by itself, nothing of an account left after signing out, and nothing unchecked passing
 * in either direction.
 */
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

// For a browser and without externals: this fails if anything node-only gets in (the phone runs it too).
const bundle = build({
  entryPoints: [fileURLToPath(new URL("../backend/services/social.ts", import.meta.url))],
  bundle: true, platform: "browser", format: "cjs", write: false, logLevel: "silent", metafile: true,
});

const ME = "8d2f2a44-0000-4000-8000-00000000000a";
const SAM = "8d2f2a44-0000-4000-8000-00000000000b";
const CHAT = "8d2f2a44-0000-4000-8000-0000000000c1";
const CHAT2 = "8d2f2a44-0000-4000-8000-0000000000c2";
const MSG = "8d2f2a44-0000-4000-8000-0000000000d1";
const INVITE = "8d2f2a44-0000-4000-8000-0000000000e1";
const SHARE = "8d2f2a44-0000-4000-8000-0000000000f1";

const song = (extra = {}) => ({ id: "yt000000001", title: "Song", artist: "Artist", duration: 200, thumb: "", ...extra });
const person = (userId = SAM, extra = {}) => ({ userId, displayName: "Sam", handle: "sam_1", avatarUrl: null, ...extra });
const message = (extra = {}) => ({
  id: MSG, conversationId: CHAT, senderId: SAM, body: "hi", attachment: null, replyTo: null, reactions: {},
  createdAtMs: 1000, updatedAtMs: 1000, editedAtMs: null, deletedAtMs: null, ...extra,
});
const head = { id: CHAT, lastMessageId: MSG, lastMessagePreview: "hi", lastMessageAtMs: 1000, lastMessageSenderId: SAM };
const summary = { ...head, kind: "dm", peer: person(), canMessage: true, unreadCount: 1, peerLastReadAtMs: null };
const invite = { inviteId: INVITE, inviter: person(), roomCode: "ABC234", roomTitle: null, locked: true, expiresAtMs: 5000 };
const never = () => new Promise(() => undefined);

/** Like the real client: one channel per topic, and the old one comes back until it has left. */
function fakeSupabase() {
  const s = { calls: [], channels: [], open: [], sent: [], answers: {}, leaving: null };
  s.client = {
    async rpc(fn, args) {
      s.calls.push({ fn, args });
      const a = s.answers[fn];
      return typeof a === "function" ? a(args) : { data: a ?? null, error: null };
    },
    channel(topic, opts) {
      const there = s.open.find((c) => c.topic === topic);
      if (there) return there;
      const handlers = new Map();
      let onStatus = null;
      const ch = {
        topic, opts,
        on(_type, filter, cb) { handlers.set(filter.event, cb); return ch; },
        subscribe(cb) { onStatus ??= cb; return ch; },
        async send(msg) { s.sent.push({ topic, msg }); return "ok"; },
        emit: (event, payload) => handlers.get(event)?.({ payload }),
        status: (st) => onStatus?.(st),
      };
      s.channels.push(ch);
      s.open.push(ch);
      return ch;
    },
    realtime: { setAuth: async () => undefined },
    // The real one says CLOSED before removeChannel even returns.
    async removeChannel(ch) {
      if (s.leaving) await s.leaving();
      s.open = s.open.filter((c) => c !== ch);
      ch.status("CLOSED");
      return "ok";
    },
  };
  s.last = (topic) => s.channels.filter((c) => c.topic === topic).at(-1);
  s.count = (topic) => s.channels.filter((c) => c.topic === topic).length;
  return s;
}

/** Lets promises settle; setImmediate isn't faked. */
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const tick = async (ms) => { mock.timers.tick(ms); await settle(); };

async function load() {
  const mod = { exports: {} };
  new Function("module", "exports", (await bundle).outputFiles[0].text)(mod, mod.exports);
  const social = mod.exports;
  const server = fakeSupabase();
  const h = { social, server, events: [], asked: [], account: { client: server.client, userId: ME } };
  h.states = () => h.events.filter((e) => e.kind === "connection").map((e) => e.state);
  h.resolve = async () => h.account;
  social.bindSocialAccount((opts) => { h.asked.push(opts.create); return h.resolve(opts); });
  social.onSocialEvent((e) => h.events.push(e));
  h.online = async () => {
    await social.connect(true);
    server.last(`user:${ME}`).status("SUBSCRIBED");
    await settle();
  };
  return h;
}

/** Timers set and not yet run or cleared. */
let live;
test.beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  live = new Set();
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  globalThis.setTimeout = (fn, ms) => {
    const t = set(() => { live.delete(t); fn(); }, ms);
    live.add(t);
    return t;
  };
  globalThis.clearTimeout = (t) => { live.delete(t); clear(t); };
  restore = () => { globalThis.setTimeout = set; globalThis.clearTimeout = clear; };
});
let restore;
test.afterEach(() => { restore(); mock.timers.reset(); });

test("connect opens one private channel user:<uid> and forwards each event kind", async () => {
  const h = await load();
  assert.equal(await h.social.connect(true), "connecting");
  assert.deepEqual(h.server.channels.map((c) => c.topic), [`user:${ME}`]);
  const ch = h.server.channels[0];
  assert.equal(ch.opts.config.private, true);
  ch.status("SUBSCRIBED");
  assert.deepEqual(h.states(), ["connecting", "connected"]);

  h.events.length = 0;
  ch.emit("message", { change: "new", message: message({ replyTo: { id: MSG, senderId: ME, preview: "before" }, reactions: { "🔥": [SAM] } }), conversation: head });
  ch.emit("read", { conversationId: CHAT, userId: SAM, lastReadAtMs: 1000, lastReadMessageId: MSG });
  ch.emit("room_invite", { invite });
  ch.emit("state_changed", {});
  assert.deepEqual(h.events, [
    { kind: "message", change: "new", message: message({ replyTo: { id: MSG, senderId: ME, preview: "before" }, reactions: { "🔥": [SAM] } }), conversation: head },
    { kind: "read", conversationId: CHAT, userId: SAM, lastReadAtMs: 1000, lastReadMessageId: MSG },
    { kind: "room_invite", invite },
    { kind: "state_changed" },
  ]);
});

test("malformed events are dropped, and what they carry is checked", async () => {
  const h = await load();
  await h.online();
  const ch = h.server.last(`user:${ME}`);
  h.events.length = 0;
  for (const bad of [undefined, null, "x", [], {}, { change: "new" }, { change: "new", message: message() },
    { change: "explode", message: message(), conversation: head }, { change: "new", message: message({ id: "1" }), conversation: head },
    { change: "new", message: message({ createdAtMs: "soon" }), conversation: head }]) ch.emit("message", bad);
  for (const bad of [null, {}, { conversationId: CHAT, userId: "x", lastReadAtMs: 1, lastReadMessageId: MSG }]) ch.emit("read", bad);
  for (const bad of [null, {}, { invite: { ...invite, inviter: null } }, { invite: { ...invite, roomCode: "<b>" } }]) ch.emit("room_invite", bad);
  assert.deepEqual(h.events, []);

  ch.emit("message", { change: "new", conversation: head, message: message({ attachment: { kind: "virus" }, body: { html: 1 }, reactions: { "🔥": [SAM, 4], nope: [SAM], "👍": "x" }, local: "failed" }) });
  assert.deepEqual(h.events.pop().message, message({ body: null, reactions: { "🔥": [SAM] } }));
  ch.emit("message", { change: "new", conversation: head, message: message({ body: null, attachment: { kind: "track", track: song({ thumb: "https://evil.example/pixel.gif" }) } }) });
  assert.equal(h.events.pop().message.attachment.track.thumb, "");
  ch.emit("room_invite", { invite: { ...invite, inviter: person(SAM, { avatarUrl: "https://evil.example/me.png" }) } });
  assert.equal(h.events.pop().invite.inviter.avatarUrl, null);
});

test("connect(false) without a saved sign-in stays offline and opens nothing", async () => {
  const h = await load();
  h.resolve = async ({ create }) => (create ? h.account : null);
  assert.equal(await h.social.connect(false), "offline");
  assert.deepEqual([h.asked, h.events, h.server.channels, live.size], [[false], [], [], 0]);
  assert.equal(await h.social.connect(true), "connecting", "it can still be asked for");

  const guest = await load();
  guest.resolve = async () => { throw new Error("Rooms need an account: sign in first."); };
  assert.equal(await guest.social.connect(true), "offline");
  assert.equal(live.size, 0, "a guest isn't retried");
  await assert.rejects(guest.social.bootstrap(), { message: "Friends need an account: sign in first." });
});

test("connect(true) wins over a connect(false) still on its way", async () => {
  const h = await load();
  h.resolve = async ({ create }) => { await settle(); return create ? h.account : null; };
  assert.deepEqual(await Promise.all([h.social.connect(false), h.social.connect(true)]), ["connecting", "connecting"]);
  assert.deepEqual(h.states(), ["connecting"]);
  assert.equal(h.server.channels.length, 1);
});

test("connect twice opens one channel, also after a page reload", async () => {
  const h = await load();
  await Promise.all([h.social.connect(true), h.social.connect(false)]);
  assert.equal(await h.social.connect(false), "connecting");
  assert.equal(h.server.channels.length, 1);
  h.server.channels[0].status("SUBSCRIBED");
  assert.equal(await h.social.connect(false), "connected");
  assert.equal(h.server.channels.length, 1);
  assert.deepEqual(h.states(), ["connecting", "connected"]);
});

test("a dropped channel goes to reconnecting, backs off 1, 2, 4 … 30 s, and says connected again", async () => {
  const h = await load();
  await h.online();
  const topic = `user:${ME}`;
  for (const [i, wait] of [1, 2, 4, 8, 16, 30, 30].entries()) {
    h.server.last(topic).status(["CHANNEL_ERROR", "TIMED_OUT", "CLOSED"][i % 3]);
    await settle();
    await tick(wait * 1000 - 1);
    assert.equal(h.server.count(topic), i + 1, `nothing before ${wait} s`);
    await tick(1);
    assert.equal(h.server.count(topic), i + 2, `tried again after ${wait} s`);
  }
  assert.deepEqual(h.states(), ["connecting", "connected", "reconnecting"]);
  h.server.last(topic).status("SUBSCRIBED");
  assert.deepEqual(h.states(), ["connecting", "connected", "reconnecting", "connected"]);

  h.server.last(topic).status("CHANNEL_ERROR");
  const before = h.server.count(topic);
  assert.equal(await h.social.connect(false), "reconnecting");
  assert.equal(h.server.count(topic), before + 1, "asked for during the wait: at once");
  h.server.last(topic).status("SUBSCRIBED");
  assert.equal(live.size, 0, "the wait it replaced is gone");
  assert.equal(h.server.open.length, 1, "no channel left behind");
});

test("no connection while signing in: tried again, still allowed to sign in", async () => {
  const h = await load();
  h.resolve = async () => { throw new Error("fetch failed"); };
  const warned = mock.method(console, "warn", () => undefined);
  assert.equal(await h.social.connect(true), "reconnecting");
  assert.deepEqual(warned.mock.calls.map((c) => c.arguments), [["[ritmo] social channel:", "fetch failed"]]);
  warned.mock.restore();
  h.resolve = async () => h.account;
  await tick(1000);
  assert.deepEqual(h.asked, [true, true]);
  assert.equal(h.server.channels.length, 1);
});

test("connect(false) while connect(true) waits to retry: still allowed to sign in, until the account is forgotten", async () => {
  const h = await load();
  const warned = mock.method(console, "warn", () => undefined);
  const offline = async ({ create }) => { if (create) throw new Error("fetch failed"); return null; };
  h.resolve = offline;
  assert.equal(await h.social.connect(true), "reconnecting");
  assert.equal(await h.social.connect(false), "reconnecting", "back in the foreground, still no network");
  assert.equal(live.size, 1);
  h.resolve = async ({ create }) => (create ? h.account : null);
  await tick(1000);
  warned.mock.restore();
  h.server.last(`user:${ME}`).status("SUBSCRIBED");
  assert.equal(h.states().at(-1), "connected");
  assert.deepEqual(h.asked, [true, true, true]);

  h.social.forgetAccount();
  assert.equal(await h.social.connect(false), "offline");
  assert.equal(h.asked.at(-1), false);
});

test("typing: one chat at a time, at most one every 3 s, never one's own", async () => {
  const h = await load();
  await h.online();
  h.social.sendTyping();
  await h.social.watchTyping(CHAT);
  const a = h.server.last(`chat-live:${CHAT}`);
  assert.deepEqual(a.opts.config, { private: true, broadcast: { self: false } });
  h.social.sendTyping();
  assert.equal(h.server.sent.length, 0, "not before the channel is joined");
  a.status("SUBSCRIBED");
  h.social.sendTyping();
  h.social.sendTyping();
  assert.deepEqual(h.server.sent, [{ topic: `chat-live:${CHAT}`, msg: { type: "broadcast", event: "typing", payload: { userId: ME } } }]);
  await tick(3000);
  h.social.sendTyping();
  assert.equal(h.server.sent.length, 2);

  h.events.length = 0;
  for (const bad of [{ userId: ME }, { userId: "x" }, null, {}]) a.emit("typing", bad);
  a.emit("typing", { userId: SAM });
  assert.deepEqual(h.events, [{ kind: "typing", conversationId: CHAT, userId: SAM }]);

  await h.social.watchTyping(CHAT);
  assert.equal(h.server.count(`chat-live:${CHAT}`), 1, "already open");
  await h.social.watchTyping(CHAT2);
  await settle();
  assert.deepEqual(h.server.open.map((c) => c.topic), [`user:${ME}`, `chat-live:${CHAT2}`]);
  a.emit("typing", { userId: SAM });
  assert.equal(h.events.length, 1, "the closed one is silent");
  await h.social.watchTyping(null);
  await settle();
  assert.deepEqual(h.server.open.map((c) => c.topic), [`user:${ME}`]);
});

test("state_changed re-creates the typing channel; a refused one stays closed, quietly", async () => {
  const h = await load();
  await h.online();
  const topic = `chat-live:${CHAT}`;
  const user = h.server.last(`user:${ME}`);
  user.emit("state_changed", {});
  await settle();
  assert.equal(h.server.channels.length, 1, "none open, none made");

  await h.social.watchTyping(CHAT);
  h.server.last(topic).status("SUBSCRIBED");
  const old = h.server.last(topic);
  h.events.length = 0;
  user.emit("state_changed", {});
  await settle();
  assert.equal(h.server.count(topic), 2);
  assert.notEqual(h.server.last(topic), old, "joined anew, so the server asks again who may");

  h.server.last(topic).status("CHANNEL_ERROR");
  await settle();
  await tick(120_000);
  h.social.sendTyping();
  assert.equal(h.server.count(topic), 2, "not tried again");
  assert.deepEqual(h.server.open.map((c) => c.topic), [`user:${ME}`]);
  assert.equal(h.server.sent.length, 0);
  assert.deepEqual(h.events, [{ kind: "state_changed" }]);
});

test("typing comes back with the connection", async () => {
  const h = await load();
  await h.online();
  await h.social.watchTyping(CHAT);
  h.server.last(`chat-live:${CHAT}`).status("SUBSCRIBED");
  for (const ch of [...h.server.open]) ch.status("CHANNEL_ERROR"); // the socket dropped
  await settle();
  await tick(1000);
  h.server.last(`user:${ME}`).status("SUBSCRIBED");
  await settle();
  assert.deepEqual(h.server.open.map((c) => c.topic), [`user:${ME}`, `chat-live:${CHAT}`]);
});

test("after forgetAccount, a late subscribe callback, event or RPC answer emits nothing", async () => {
  const h = await load();
  await h.online();
  await h.social.watchTyping(CHAT);
  const user = h.server.last(`user:${ME}`);
  const typing = h.server.last(`chat-live:${CHAT}`);
  typing.status("SUBSCRIBED");
  let answer;
  h.server.answers.social_list_conversations = () => new Promise((r) => { answer = r; });
  const late = assert.rejects(h.social.listConversations(), /account/i);
  await settle();

  h.social.forgetAccount();
  assert.equal(h.events.at(-1).state, "offline");
  const count = h.events.length;
  user.status("SUBSCRIBED");
  user.status("CHANNEL_ERROR");
  user.emit("state_changed", {});
  user.emit("message", { change: "new", message: message(), conversation: head });
  typing.emit("typing", { userId: SAM });
  typing.status("CHANNEL_ERROR");
  answer({ data: [summary], error: null });
  await late;
  h.social.sendTyping();
  await h.social.heartbeat(true, null);
  assert.deepEqual(await h.social.friendsPresence(), []);
  await settle();
  assert.equal(h.events.length, count);
  assert.deepEqual([live.size, h.server.open.length, h.server.sent.length, h.server.calls.length], [0, 0, 0, 1]);
  h.social.forgetAccount();
  assert.equal(h.events.length, count, "already offline");
});

test("forgetAccount while connecting, waiting to retry or signing in: nothing comes of it", async () => {
  const h = await load();
  let signIn;
  h.resolve = () => new Promise((r) => { signIn = r; });
  const connecting = h.social.connect(true);
  const sending = assert.rejects(h.social.openDm(SAM), /account/i);
  h.social.forgetAccount();
  signIn(h.account);
  assert.equal(await connecting, "offline");
  await sending;
  assert.deepEqual([h.events, h.server.channels, h.server.calls, live.size], [[], [], [], 0]);

  // The next account gets its own sign-in, not the late one's.
  h.resolve = async () => ({ client: h.server.client, userId: SAM });
  await h.online().catch(() => undefined);
  assert.deepEqual(h.server.channels.map((c) => c.topic), [`user:${SAM}`]);
  h.server.last(`user:${SAM}`).status("CHANNEL_ERROR");
  assert.equal(live.size, 1);
  h.social.forgetAccount();
  assert.equal(live.size, 0);
  await tick(60_000);
  assert.equal(h.server.channels.length, 1);
});

test("signing in again as the same person waits for the old channel to leave", async () => {
  const h = await load();
  await h.online();
  let left;
  h.server.leaving = () => new Promise((r) => { left = r; });
  h.social.forgetAccount();
  const again = h.social.connect(true);
  await settle();
  assert.equal(h.server.count(`user:${ME}`), 1);
  left();
  await again;
  h.server.last(`user:${ME}`).status("SUBSCRIBED");
  assert.equal(h.server.count(`user:${ME}`), 2);
  assert.equal(h.states().at(-1), "connected");
});

test("shutdown says goodbye, and resolves within 2 s even when the server never answers", async () => {
  const h = await load();
  await h.social.shutdown();
  assert.equal(h.server.calls.length, 0, "nobody to say goodbye for");
  await h.online();
  h.server.answers.social_heartbeat = never;
  let done = false;
  const bye = h.social.shutdown().then(() => { done = true; });
  await settle();
  assert.deepEqual(h.server.calls, [{ fn: "social_heartbeat", args: { p_online: false, p_track: null } }]);
  assert.equal(done, false);
  await tick(1500);
  await bye;
  assert.deepEqual([h.states().at(-1), live.size, h.server.open.length], ["offline", 0, 0]);
});

test("a late shutdown leaves the next account alone", async () => {
  const h = await load();
  await h.online();
  h.server.answers.social_heartbeat = never;
  const bye = h.social.shutdown();
  await settle();
  h.social.forgetAccount();
  h.account = { client: h.server.client, userId: SAM };
  await h.social.connect(true);
  h.server.last(`user:${SAM}`).status("SUBSCRIBED");
  await tick(1500);
  await bye;
  assert.equal(h.states().at(-1), "connected");
  assert.deepEqual(h.server.open.map((c) => c.topic), [`user:${SAM}`]);
});

test("the account is resolved once for ten messages", async () => {
  const h = await load();
  h.server.answers.social_send_message = (a) => ({ data: message({ id: a.p_message_id, senderId: ME, body: a.p_body }), error: null });
  const send = (n) => h.social.sendMessage({ id: `8d2f2a44-0000-4000-8000-0000000001${String(n).padStart(2, "0")}`, conversationId: CHAT, body: ` text ${n} ` });
  const sent = [...(await Promise.all([0, 1, 2, 3, 4].map(send)))];
  for (const n of [5, 6, 7, 8, 9]) sent.push(await send(n));
  assert.deepEqual(h.asked, [true]);
  assert.deepEqual(sent.map((m) => m.body), Array.from({ length: 10 }, (_, n) => `text ${n}`));
  assert.deepEqual(h.server.calls[0].args, {
    p_message_id: "8d2f2a44-0000-4000-8000-000000000100", p_conversation: CHAT, p_body: "text 0", p_attachment: null, p_reply_to: null,
  });
});

test("bad uuids, empty messages and local tracks are refused before any network call", async () => {
  const h = await load();
  const s = h.social;
  const local = song({ id: "local:1" });
  const refused = [
    ...[undefined, null, "", "x", 7, `${SAM}'`].flatMap((bad) => [
      () => s.sendFriendRequest(bad), () => s.respondFriendRequest(bad, true), () => s.removeFriend(bad), () => s.blockUser(bad), () => s.unblockUser(bad),
      () => s.openDm(bad), () => s.getMessages(bad), () => s.editMessage(bad, "x"), () => s.deleteMessage(bad), () => s.toggleReaction(bad, "🔥"),
      () => s.markRead(CHAT, bad), () => s.markRead(bad, MSG), () => s.getSharedPlaylist(bad), () => s.inviteToRoom(bad), () => s.declineRoomInvite(bad),
      () => s.sendMessage({ id: bad, conversationId: CHAT, body: "x" }), () => s.sendMessage({ id: MSG, conversationId: bad, body: "x" }),
    ]),
    () => s.watchTyping("x"),
    () => s.getMessages(CHAT, "x"),
    () => s.sendMessage({ id: MSG, conversationId: CHAT, body: "x", replyToId: "x" }),
    () => s.sendMessage({ id: MSG, conversationId: CHAT }),
    () => s.sendMessage({ id: MSG, conversationId: CHAT, body: " \n " }),
    () => s.sendMessage({ id: MSG, conversationId: CHAT, body: "listen", attachment: { kind: "track", track: local } }),
    () => s.sendMessage({ id: MSG, conversationId: CHAT, attachment: { kind: "track", track: song({ localPath: "C:/a.mp3" }) } }),
    () => s.editMessage(MSG, "  "),
    () => s.toggleReaction(MSG, "💩"),
    () => s.updateProfile({ handle: "no spaces" }),
    () => s.updateProfile({ handle: "@" }),
    () => s.createSharedPlaylist("Mix", [local, null]),
    () => s.createSharedPlaylist("Mix", null),
    () => s.createSharedPlaylist("  ", [song()]),
    () => s.createSharedPlaylist("x".repeat(101), [song()]),
  ];
  for (const [i, call] of refused.entries()) await assert.rejects(call(), Error, `call ${i}`);
  assert.equal(await s.lookupUser("no%"), null);
  assert.equal(await s.lookupUser("https://x.com/friend/abc"), null);
  assert.deepEqual([h.server.calls, h.asked, h.server.channels], [[], [], []]);
});

test("each call reaches its function with checked arguments, and its answer is checked", async () => {
  const h = await load();
  const s = h.social;
  await h.online();
  const profile = { ...person(ME), friendCode: "K7M39P2X", suggestedHandle: null, showOnline: true, shareListening: false, allowRoomInvites: true };
  const card = { shareId: SHARE, name: "Mix", trackCount: 1, totalDurationSec: 200, coverThumbs: [] };
  const presence = { userId: SAM, status: "listening", idle: false, track: song(), roomCode: null, roomTitle: null, updatedAtMs: 1000 };
  Object.assign(h.server.answers, {
    social_bootstrap: { profile, friends: [{ ...person(), sinceMs: 1 }, { userId: "x" }], incoming: [{ ...person(), createdAtMs: 2 }], outgoing: [], blocked: [person()], roomInvites: [invite, {}] },
    social_update_profile: profile,
    social_lookup_user: { ...person(), relation: "none" },
    social_send_friend_request: { relation: "pending_out" },
    social_friends_presence: [presence, { ...presence, status: "dancing" }, { ...presence, track: song({ addedBy: { userId: SAM } }), roomCode: "nope" }],
    social_open_dm: summary,
    social_list_conversations: [summary, { ...summary, kind: "group" }],
    social_get_messages: { messages: [message(), { id: 1 }], hasMore: true },
    social_edit_message: message(), social_delete_message: message({ body: null, deletedAtMs: 3 }), social_toggle_reaction: message(),
    social_create_shared_playlist: { kind: "playlist_snapshot", ...card },
    social_get_shared_playlist: { ...card, tracks: [song(), { id: "local:1" }] },
    social_invite_to_room: message({ body: null, attachment: { kind: "room_invite", inviteId: INVITE, code: "ABC234", title: null, hostName: "Me", track: null, expiresAtMs: 5000 } }),
  });
  const calls = [
    [() => s.bootstrap(), "social_bootstrap", undefined, { profile, friends: [{ ...person(), sinceMs: 1 }], incoming: [{ ...person(), createdAtMs: 2 }], outgoing: [], blocked: [person()], roomInvites: [invite] }],
    [() => s.updateProfile({ handle: "@Rocco_1", showOnline: false }), "social_update_profile", { p_handle: "rocco_1", p_show_online: false, p_share_listening: null, p_allow_room_invites: null }, profile],
    [() => s.updateProfile({ handle: "" }), "social_update_profile", { p_handle: "", p_show_online: null, p_share_listening: null, p_allow_room_invites: null }, profile],
    [() => s.lookupUser("k7m3-9p2x"), "social_lookup_user", { p_query: "K7M39P2X" }, { ...person(), relation: "none" }],
    [() => s.sendFriendRequest(SAM), "social_send_friend_request", { p_target: SAM }, { relation: "pending_out" }],
    [() => s.respondFriendRequest(SAM, false), "social_respond_friend_request", { p_requester: SAM, p_accept: false }, undefined],
    [() => s.removeFriend(SAM), "social_remove_friend", { p_other: SAM }, undefined],
    [() => s.blockUser(SAM), "social_block_user", { p_target: SAM }, undefined],
    [() => s.unblockUser(SAM), "social_unblock_user", { p_target: SAM }, undefined],
    [() => s.heartbeat(true, song({ addedBy: { userId: ME } })), "social_heartbeat", { p_online: true, p_track: song() }, undefined],
    [() => s.heartbeat(true, null, true), "social_heartbeat", { p_online: true, p_track: null, p_idle: true }, undefined],
    [() => s.heartbeat(true, song({ id: "local:1" })), "social_heartbeat", { p_online: true, p_track: null }, undefined],
    [() => s.friendsPresence(), "social_friends_presence", undefined, [presence, presence]],
    [() => s.openDm(SAM), "social_open_dm", { p_friend: SAM }, summary],
    [() => s.listConversations(), "social_list_conversations", undefined, [summary]],
    [() => s.getMessages(CHAT, MSG), "social_get_messages", { p_conversation: CHAT, p_before_id: MSG }, { messages: [message()], hasMore: true }],
    [() => s.editMessage(MSG, " new "), "social_edit_message", { p_message_id: MSG, p_body: "new" }, message()],
    [() => s.deleteMessage(MSG), "social_delete_message", { p_message_id: MSG }, message({ body: null, deletedAtMs: 3 })],
    [() => s.toggleReaction(MSG, "🔥"), "social_toggle_reaction", { p_message_id: MSG, p_emoji: "🔥" }, message()],
    [() => s.markRead(CHAT, MSG), "social_mark_read", { p_conversation: CHAT, p_message_id: MSG }, undefined],
    [() => s.createSharedPlaylist(" Mix ", [song(), song({ id: "local:1" })]), "social_create_shared_playlist", { p_name: "Mix", p_tracks: [song()] }, { kind: "playlist_snapshot", ...card }],
    [() => s.getSharedPlaylist(SHARE), "social_get_shared_playlist", { p_share_id: SHARE }, { ...card, tracks: [song()] }],
    [() => s.inviteToRoom(SAM), "social_invite_to_room", { p_friend: SAM }, h.server.answers.social_invite_to_room],
    [() => s.declineRoomInvite(INVITE), "social_decline_room_invite", { p_invite_id: INVITE }, undefined],
  ];
  for (const [call, fn, args, expected] of calls) {
    assert.deepEqual(await call(), expected, fn);
    assert.deepEqual(h.server.calls.at(-1), { fn, args });
  }
  h.server.answers.social_lookup_user = h.server.answers.social_get_shared_playlist = null;
  assert.equal(await s.lookupUser("@sam_1"), null);
  assert.equal(await s.getSharedPlaylist(SHARE), null);
  h.server.answers.social_list_conversations = { oops: 1 };
  await assert.rejects(s.listConversations(), /Try again/, "not an empty list, which would clear the chats");
});

test("errors: the server's own read as they are, the rest in plain words", async () => {
  const h = await load();
  const fails = (msg, code) => { h.server.answers.social_open_dm = () => ({ data: null, error: { message: msg, code } }); };
  const noAnswer = { message: "Ritmo's server didn't answer. Try again." };
  fails("You can't message this person", "P0001");
  await assert.rejects(h.social.openDm(SAM), { message: "You can't message this person" });
  fails("Could not find the function public.social_open_dm(p_friend) in the schema cache", "PGRST202");
  await assert.rejects(h.social.openDm(SAM), { message: "Friends aren't set up on Ritmo's server yet." });
  fails("TypeError: fetch failed", ""); // offline
  await assert.rejects(h.social.openDm(SAM), noAnswer);
  fails("<html>502 Bad Gateway</html>"); // a proxy's page
  await assert.rejects(h.social.openDm(SAM), noAnswer);
  h.server.answers.social_open_dm = never;
  const slow = assert.rejects(h.social.openDm(SAM), noAnswer);
  await settle();
  await tick(15_000);
  await slow;

  const hung = await load();
  hung.resolve = never;
  const signIn = assert.rejects(hung.social.openDm(SAM), noAnswer);
  await tick(15_000);
  await signIn;
  hung.resolve = async () => { throw new Error("Couldn't reach Ritmo's Rooms server."); };
  await assert.rejects(hung.social.openDm(SAM), { message: "Couldn't reach Ritmo's Rooms server." });
});

test("the module has no node import, and brings no other service with it", async () => {
  const { metafile } = await bundle;
  const inputs = Object.keys(metafile.inputs);
  assert.deepEqual(Object.values(metafile.outputs)[0].imports, []);
  assert.deepEqual(inputs.filter((f) => /node_modules|backend\/services\/(?!social\.ts)/.test(f)), []);
});

test("a call with the wrong kind of argument is refused in plain words, before the server", async () => {
  const h = await load();
  await assert.rejects(h.social.updateProfile(null), { message: "Nothing to change." });
  await assert.rejects(h.social.sendMessage(null), { message: "A message is 1 to 1000 characters" });
  for (const query of [null, 42, { toString: null }]) {
    await assert.rejects(h.social.lookupUser(query), { message: "That isn't a friend code or handle." });
  }
  assert.deepEqual(h.server.calls, []);
});
