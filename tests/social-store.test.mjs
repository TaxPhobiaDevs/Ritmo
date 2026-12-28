/**
 * Friends and chat on the page (src/lib/social.ts, src/stores/social.ts) with the real session,
 * player, room and UI stores and a fake main: what is on screen can always be rebuilt from the
 * server, one message is one row whatever order its answer and its event come in, nothing runs
 * while there is nothing to do, and one account's answers never show under the next.
 */
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const code = build({
  stdin: {
    contents: `export * from "./src/lib/social"; export * from "./src/stores/social";
      export { usePlayer } from "./src/stores/player"; export { useRoom } from "./src/stores/room";
      export { useUI, friendsShown } from "./src/stores/ui"; export { usePanelLayout } from "./src/stores/panelLayout"; export { useSession } from "./src/lib/session";
      export { visibleActivity, visualActivity } from "./src/lib/visualActivity";`,
    resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    sourcefile: "social-store-entry.ts",
    loader: "ts",
  },
  bundle: true, platform: "node", format: "esm", write: false,
}).then((r) => r.outputFiles[0].text);

const NOW = 1_800_000_000_000;
const uuid = (n) => `8d2f2a44-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ME = uuid(1), SAM = uuid(2), KIM = uuid(3), CHAT = uuid(100), CHAT2 = uuid(200);
const song = (n, extra = {}) => ({ id: `yt00000000${n}`, title: `Song ${n}`, artist: "Artist", duration: 200, thumb: "", ...extra });
const person = (userId, displayName = "Sam") => ({ userId, displayName, handle: null, avatarUrl: null });
/** The n-th message of a chat, from Sam unless said otherwise. */
const msg = (n, extra = {}) => ({
  id: uuid(1000 + n), conversationId: CHAT, senderId: SAM, body: `text ${n}`, attachment: null, replyTo: null, reactions: {},
  createdAtMs: n * 1000, updatedAtMs: n * 1000, editedAtMs: null, deletedAtMs: null, ...extra,
});
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));
const headOf = (m, id = CHAT) => ({
  id, lastMessageId: m?.id ?? null, lastMessagePreview: m ? m.body ?? "Message deleted" : null, lastMessageAtMs: m?.createdAtMs ?? null, lastMessageSenderId: m?.senderId ?? null,
});
const chat = (last, extra = {}) => ({ ...headOf(last), kind: "dm", peer: person(SAM), canMessage: true, unreadCount: 0, peerLastReadAtMs: null, ...extra });
const event = (change, message, last = message) => ({ kind: "message", change, message, conversation: headOf(last, message.conversationId) });
const profile = { ...person(ME, "Me"), friendCode: "ABCD2345", suggestedHandle: null, showOnline: true, shareListening: true, allowRoomInvites: true };
const boot = (extra = {}) => ({ profile, friends: [{ ...person(SAM), sinceMs: 1 }, { ...person(KIM, "Kim"), sinceMs: 1 }], incoming: [], outgoing: [], blocked: [], roomInvites: [], ...extra });
const later = () => {
  let done, fail;
  const promise = new Promise((resolve, reject) => { done = resolve; fail = reject; });
  return { promise, done, fail };
};

/** Lets promises settle; setImmediate isn't faked. */
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const tick = async (ms) => { mock.timers.tick(ms); await settle(); };

let live, restore;
test.beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: NOW });
  // Timers and intervals set and not yet run or cleared.
  live = new Set();
  const { setTimeout: set, clearTimeout: clear, setInterval: every, clearInterval: stop } = globalThis;
  globalThis.setTimeout = (fn, ms) => {
    const t = set(() => { live.delete(t); fn(); }, ms);
    live.add(t);
    return t;
  };
  globalThis.clearTimeout = (t) => { live.delete(t); clear(t); };
  globalThis.setInterval = (fn, ms) => { const t = every(fn, ms); live.add(t); return t; };
  globalThis.clearInterval = (t) => { live.delete(t); stop(t); };
  restore = () => Object.assign(globalThis, { setTimeout: set, clearTimeout: clear, setInterval: every, clearInterval: stop });
});
test.afterEach(() => { restore(); mock.timers.reset(); });

async function setup({ session = { mode: "account", kind: "supabase", userId: "acct-a" }, state = "connecting", visible = true, heard = {} } = {}) {
  const calls = [];
  const on = { social: () => undefined, link: () => undefined, auth: () => undefined, online: new Set() };
  /** What main answers, by method; a function gets the arguments. */
  const answers = {
    readData: null, roomCurrent: { state: null, me: null, offsetMs: 0 },
    authGetSession: session, socialConnect: state, socialTakeFriendLink: null,
    socialBootstrap: boot(), socialListConversations: [chat(msg(1))], socialGetMessages: { messages: [msg(1)], hasMore: false },
    socialFriendsPresence: [], socialSendMessage: (m) => sent(m),
    roomUnstash: null, roomJoin: { state: null, me: null, offsetMs: 0 },
  };
  const sent = (m) => msg(500, { id: m.id, conversationId: m.conversationId, senderId: ME, body: m.body ?? null, attachment: m.attachment ?? null });
  const bridge = new Proxy({}, {
    get: (_, name) => {
      if (name === "platform") return "win32";
      if (name === "onSocialEvent") return (cb) => { on.social = cb; return () => { on.social = () => undefined; }; };
      if (name === "onNotificationClick") return (cb) => { on.click = cb; return () => undefined; };
      if (name === "onFriendLink") return (cb) => { on.link = cb; return () => undefined; };
      if (typeof name !== "string" || name.startsWith("on")) return () => () => undefined;
      return async (...args) => {
        calls.push([name, ...args]);
        const a = answers[name];
        return typeof a === "function" ? a(...args) : a;
      };
    },
  });
  globalThis.window = globalThis;
  globalThis.location ??= { search: "" };
  globalThis.addEventListener = (type, cb) => { if (type === "online") on.online.add(cb); else heard[type] = cb; };
  globalThis.removeEventListener = (type, cb) => { on.online.delete(cb); };
  globalThis.ritmo = bridge;
  const m = await import(`data:text/javascript;base64,${Buffer.from(`${await code}\n// ${Math.random()}`).toString("base64")}`);
  m.visibleActivity.setActive(visible);
  await m.useSession.getState().refresh();
  await settle();
  live.clear(); // the player's own saving isn't what these tests count
  const stop = m.listenForSocial();
  await settle();
  const h = {
    m, calls, answers, on, stop, bridge, sent,
    s: () => m.useSocial.getState(),
    count: (name) => calls.filter((c) => c[0] === name).length,
    last: (name) => calls.filter((c) => c[0] === name).at(-1)?.slice(1),
    emit: async (e) => { on.social(e); await settle(); },
    connected: () => h.emit({ kind: "connection", state: "connected" }),
    toasts: () => m.useUI.getState().toasts.map((t) => t.message),
    openThread: async (id = CHAT) => { m.useUI.getState().navigate({ name: "social", param: id }); await m.loadThread(id); await settle(); },
    rows: (id = CHAT) => h.s().threads[id]?.items ?? [],
    become: async (next) => { m.useSession.setState({ mode: null, userId: null, ...next }); await settle(); },
  };
  return h;
}

test("an optimistic message, its answer and its event make one row, in any order", async () => {
  for (const order of ["answer first", "event first"]) {
    const h = await setup();
    await h.connected();
    await h.openThread();
    const answer = later();
    h.answers.socialSendMessage = () => answer.promise;
    const sending = h.m.sendMessage(CHAT, { body: "  hello  ", replyTo: msg(1) });
    const row = h.rows().at(-1);
    assert.deepEqual([row.local, row.body, row.senderId, row.replyTo.preview], ["sending", "hello", ME, "text 1"], "on screen at once");
    assert.equal(h.last("socialSendMessage")[0].id, row.id);
    const stored = { ...h.sent({ id: row.id, conversationId: CHAT, body: "hello" }), replyTo: row.replyTo };
    if (order === "answer first") answer.done(stored);
    await settle();
    await h.emit(event("new", stored));
    answer.done(stored);
    assert.equal(await sending, true);
    await h.emit(event("new", stored));
    assert.deepEqual(h.rows().map((m) => [m.id, m.local]), [[msg(1).id, undefined], [row.id, undefined]], order);
    assert.equal(h.s().conversations[0].lastMessagePreview, "hello", order);
    h.stop();
  }
});

test("a failed send retried uses the same id; an answer lost after the event isn't a failure; discardMessage removes it", async () => {
  const h = await setup();
  await h.connected();
  await h.openThread();
  h.answers.socialSendMessage = () => { throw new Error("You can't message this person"); };
  assert.equal(await h.m.sendMessage(CHAT, { body: "hello" }), false);
  const failed = h.rows().at(-1);
  assert.equal(failed.local, "failed");
  assert.deepEqual(h.toasts(), ["You can't message this person"]);
  const lists = h.count("socialListConversations");
  await settle();
  assert.ok(lists >= 2, "whether the two can still write is asked again");

  h.answers.socialSendMessage = (m) => h.sent(m);
  assert.equal(await h.m.retryMessage(failed), true);
  assert.equal(h.last("socialSendMessage")[0].id, failed.id, "the same id: the server can't store it twice");
  assert.equal(await h.m.retryMessage(failed), false, "it's no longer a failed one");
  assert.equal(h.rows().filter((m) => m.id === failed.id).length, 1);

  // Stored, but the answer never came: the event already said so.
  const lost = later();
  h.answers.socialSendMessage = () => lost.promise;
  const sending = h.m.sendMessage(CHAT, { body: "second" });
  const id = h.rows().at(-1).id;
  await h.emit(event("new", msg(501, { id, senderId: ME, body: "second" })));
  lost.fail(new Error("Ritmo's server didn't answer. Try again."));
  assert.equal(await sending, true);
  assert.equal(h.rows().at(-1).local, undefined);

  h.answers.socialSendMessage = () => { throw new Error("no"); };
  await h.m.sendMessage(CHAT, { body: "third" });
  const third = h.rows().at(-1);
  assert.equal(third.local, "failed");
  h.m.discardMessage(third);
  assert.ok(!h.rows().some((m) => m.id === third.id));
  assert.equal(await h.m.sendMessage(CHAT, { body: "  " }), false, "nothing to send");
  h.stop();
});

test("an older event never overwrites a newer message", async () => {
  const h = await setup();
  await h.connected();
  await h.openThread();
  await h.emit(event("edit", msg(1, { body: "newest", updatedAtMs: 9000 })));
  await h.emit(event("edit", msg(1, { body: "older", updatedAtMs: 8000 })));
  assert.equal(h.rows()[0].body, "newest");
  assert.equal(h.s().conversations[0].lastMessagePreview, "newest");
  // Nor does a page that was read before the edit.
  h.m.useSocial.setState((s) => h.m.mergePage(s, CHAT, { messages: [msg(1)], hasMore: false }, false));
  assert.equal(h.rows()[0].body, "newest");
  // An old message that isn't loaded doesn't come in alone: a hole would follow it.
  h.m.useSocial.setState((s) => ({ threads: { ...s.threads, [CHAT]: { items: range(50, 60), hasMore: true, loadingOlder: false } } }));
  await h.emit(event("reaction", msg(3, { updatedAtMs: 99_000 }), msg(60)));
  assert.equal(h.rows()[0].id, msg(50).id);
  h.stop();
});

test("editing and deleting update the row, the preview when last, and every quote of it", async () => {
  const h = await setup();
  h.answers.socialGetMessages = { messages: [msg(1), msg(2, { senderId: ME })], hasMore: false };
  h.answers.socialListConversations = [chat(msg(2, { senderId: ME }))];
  await h.connected();
  await h.openThread();
  await h.emit(event("new", msg(3, { replyTo: { id: msg(2).id, senderId: ME, preview: "text 2" } })));
  const preview = () => h.s().conversations[0].lastMessagePreview;
  assert.equal(preview(), "text 3");

  h.answers.socialEditMessage = msg(2, { senderId: ME, body: "edited\nhere", updatedAtMs: 5000, editedAtMs: 5000 });
  assert.equal(await h.m.editMessage(h.rows()[1], "edited\nhere"), true);
  assert.equal(h.rows()[1].body, "edited\nhere");
  assert.equal(h.rows()[2].replyTo.preview, "edited here", "the quote too");
  assert.equal(preview(), "text 3", "it isn't the last one");

  h.answers.socialDeleteMessage = msg(2, { senderId: ME, body: null, updatedAtMs: 6000, deletedAtMs: 6000 });
  assert.equal(await h.m.deleteMessage(h.rows()[1]), true);
  assert.equal(h.rows()[2].replyTo.preview, "Message deleted");

  const gone = msg(3, { body: null, updatedAtMs: 7000, deletedAtMs: 7000 });
  const lists = h.count("socialListConversations");
  h.answers.socialListConversations = [chat(gone)];
  await h.emit(event("delete", gone));
  assert.equal(h.rows()[2].deletedAtMs, 7000);
  assert.equal(preview(), "Message deleted");
  assert.equal(h.count("socialListConversations"), lists + 1, "a deleted one may have been unread: the list is asked again");

  h.answers.socialToggleReaction = msg(1, { reactions: { "🔥": [ME] }, updatedAtMs: 8000 });
  await h.m.toggleReaction(h.rows()[0], "🔥");
  assert.deepEqual(h.rows()[0].reactions, { "🔥": [ME] });
  h.stop();
});

test("unread: only a new message from someone else, in a chat that isn't being read; the badge adds requests", async () => {
  const h = await setup();
  h.answers.socialBootstrap = boot({ incoming: [{ ...person(KIM), createdAtMs: 1 }] });
  h.answers.socialListConversations = [chat(msg(1)), { ...chat(null), id: CHAT2, peer: person(KIM, "Kim") }];
  await h.connected();
  await h.openThread();
  h.m.setThreadAtEnd(CHAT, true);
  await settle();
  const unread = (id) => h.s().conversations.find((c) => c.id === id).unreadCount;

  await h.emit(event("new", msg(2, { senderId: ME })));
  assert.equal(unread(CHAT), 0, "my own");
  await h.emit(event("new", msg(3)));
  assert.equal(unread(CHAT), 0, "being read");
  assert.deepEqual(h.last("socialMarkRead"), [CHAT, msg(3).id], "and the server knows");
  await h.emit(event("new", msg(4, { conversationId: CHAT2, senderId: KIM })));
  assert.equal(unread(CHAT2), 1);
  assert.deepEqual(h.s().conversations.map((c) => c.id), [CHAT2, CHAT], "the newest chat first");
  await h.emit(event("new", msg(4, { conversationId: CHAT2, senderId: KIM })));
  await h.emit(event("edit", msg(4, { conversationId: CHAT2, senderId: KIM, body: "x", updatedAtMs: 9000 })));
  assert.equal(unread(CHAT2), 1, "the same one again, or an edit, adds nothing");

  h.m.visibleActivity.setActive(false);
  await h.emit(event("new", msg(5)));
  assert.equal(unread(CHAT), 1, "the app is hidden");
  h.m.visibleActivity.setActive(true);
  await settle();
  h.m.setThreadAtEnd(CHAT, false);
  await h.emit(event("new", msg(6)));
  assert.equal(unread(CHAT), 1, "scrolled up");
  assert.equal(h.m.unreadMessages(h.s()) + 1, h.m.socialBadge(h.s()));
  h.stop();
});

test("a read event: mine from another device lowers unread, the other person's only moves forward", async () => {
  const h = await setup();
  h.answers.socialListConversations = [chat(msg(5), { unreadCount: 3, peerLastReadAtMs: 4000 })];
  await h.connected();
  const read = (userId, lastReadAtMs) => ({ kind: "read", conversationId: CHAT, userId, lastReadAtMs, lastReadMessageId: msg(5).id });
  await h.emit(read(SAM, 3000));
  assert.equal(h.s().conversations[0].peerLastReadAtMs, 4000);
  await h.emit(read(SAM, 5000));
  assert.deepEqual([h.s().conversations[0].peerLastReadAtMs, h.s().conversations[0].unreadCount], [5000, 3]);
  h.answers.socialListConversations = [chat(msg(5), { unreadCount: 1 })];
  await h.emit(read(ME, 4000));
  assert.equal(h.s().conversations[0].unreadCount, 1, "part of them: the server counts");
  await h.emit(read(ME, 5000));
  assert.equal(h.s().conversations[0].unreadCount, 0);
  h.stop();
});

test("returning to the foreground resyncs once; a failed message is still there", async () => {
  const h = await setup();
  await h.connected();
  await h.openThread();
  h.answers.socialSendMessage = () => { throw new Error("no"); };
  await h.m.sendMessage(CHAT, { body: "kept" });
  h.m.visibleActivity.setActive(false);
  await settle();
  const before = { boot: h.count("socialBootstrap"), list: h.count("socialListConversations"), page: h.count("socialGetMessages"), connect: h.count("socialConnect") };
  const slow = later();
  h.answers.socialBootstrap = () => slow.promise;
  h.answers.socialConnect = "connected";
  h.m.visibleActivity.setActive(true);
  await settle();
  assert.deepEqual(h.last("socialConnect"), [false]);
  await h.connected();
  h.m.visibleActivity.setActive(false);
  h.m.visibleActivity.setActive(true);
  await settle();
  assert.equal(h.count("socialBootstrap"), before.boot + 1, "one at a time");
  slow.done(boot());
  await settle();
  for (const [name, was] of [["socialBootstrap", before.boot], ["socialListConversations", before.list], ["socialGetMessages", before.page]]) {
    assert.equal(h.count(name), was + 2, `${name}: one more for everything asked meanwhile`);
  }
  assert.deepEqual(h.rows().map((m) => [m.body, m.local]), [["text 1", undefined], ["kept", "failed"]]);

  // Back online, and a sign-in given up while the account is still here: connected again, no dialog.
  for (const again of [() => h.on.online.forEach((cb) => cb()), () => h.m.resumeSocial()]) {
    const was = h.count("socialConnect");
    again();
    await settle();
    assert.equal(h.count("socialConnect"), was + 1);
    assert.deepEqual(h.last("socialConnect"), [false]);
  }
  h.stop();
  assert.equal(h.on.online.size, 0);
});

test("state_changed asks for the people only, and for the chats too when a friend came or went", async () => {
  const h = await setup();
  await h.connected();
  const [people, chats] = [h.count("socialBootstrap"), h.count("socialListConversations")];
  h.answers.socialBootstrap = boot({ incoming: [{ ...person(KIM), createdAtMs: 1 }] });
  await h.emit({ kind: "state_changed" });
  assert.deepEqual([h.count("socialBootstrap"), h.count("socialListConversations")], [people + 1, chats]);
  assert.equal(h.s().incoming.length, 1);
  h.answers.socialBootstrap = boot({ friends: [] });
  h.answers.socialListConversations = [chat(msg(1), { canMessage: false })];
  await h.emit({ kind: "state_changed" });
  assert.deepEqual([h.count("socialBootstrap"), h.count("socialListConversations")], [people + 2, chats + 1]);
  assert.equal(h.s().conversations[0].canMessage, false, "an open chat turns read-only");
  h.stop();
});

test("what happens while an answer is on its way isn't undone by it", async () => {
  const h = await setup();
  await h.connected();
  // A message and an invite come in between the server's reading and its answer.
  const old = { boot: later(), list: later() };
  h.answers.socialBootstrap = () => old.boot.promise;
  h.answers.socialListConversations = () => old.list.promise;
  const syncing = h.m.resyncSocial();
  await settle();
  const invite = { inviteId: uuid(701), inviter: person(SAM), roomCode: "ABC234", roomTitle: null, locked: false, expiresAtMs: NOW + 60_000 };
  await h.emit(event("new", msg(2)));
  await h.emit({ kind: "room_invite", invite });
  h.answers.socialBootstrap = boot({ roomInvites: [invite] });
  h.answers.socialListConversations = [chat(msg(2), { unreadCount: 1 })];
  old.boot.done(boot());
  old.list.done([chat(msg(1))]);
  await syncing;
  assert.deepEqual([h.s().conversations[0].lastMessagePreview, h.s().conversations[0].unreadCount, h.s().roomInvites.length], ["text 2", 1, 1]);

  // The connection came up before the answer that said it was still trying.
  const answer = later();
  h.answers.socialConnect = () => answer.promise;
  h.m.resumeSocial();
  await h.connected();
  answer.done("connecting");
  await settle();
  assert.equal(h.s().connection, "connected");

  // Older messages asked for before a gap: the chat no longer starts there.
  h.answers.socialGetMessages = { messages: range(50, 89), hasMore: true };
  await h.openThread();
  const older = later();
  h.answers.socialGetMessages = () => older.promise;
  const loading = h.m.loadOlder(CHAT);
  h.m.useSocial.setState((s) => h.m.mergePage(s, CHAT, { messages: range(101, 140), hasMore: true }, false));
  older.done({ messages: range(10, 49), hasMore: true });
  await loading;
  assert.deepEqual([h.rows()[0].id, h.s().threads[CHAT].loadingOlder], [msg(101).id, false]);
  h.stop();
});

test("what is said while a chat's first page loads shows in it", async () => {
  for (const how of ["opened", "resync"]) {
    const h = await setup();
    await h.connected();
    const page = later();
    h.answers.socialGetMessages = () => page.promise;
    h.m.useUI.getState().navigate({ name: "social", param: CHAT });
    const loading = how === "opened" ? h.m.loadThread(CHAT) : h.m.resyncSocial();
    await settle();
    await h.emit(event("new", msg(4)));
    await h.emit(event("edit", msg(1, { body: "edited", updatedAtMs: 9000 }), msg(4)));
    await h.emit(event("delete", msg(2, { body: null, updatedAtMs: 9000, deletedAtMs: 9000 }), msg(4)));
    assert.equal(h.s().threads[CHAT], undefined, "still loading");
    page.done({ messages: range(1, 3), hasMore: false });
    await loading;
    assert.deepEqual(h.rows().map((m) => m.body), ["edited", null, "text 3", "text 4"], how);
    h.stop();
  }
});

test("a gap of more than a page leaves no hole", async () => {
  const h = await setup();
  h.answers.socialGetMessages = { messages: range(1, 40), hasMore: false };
  await h.connected();
  await h.openThread();
  assert.equal(h.rows().length, 40);
  h.answers.socialGetMessages = { messages: range(35, 74), hasMore: true };
  await h.m.resyncSocial();
  assert.deepEqual([h.rows()[0].id, h.rows().length, h.s().threads[CHAT].hasMore], [msg(1).id, 74, false], "it reaches what was held");

  // 26 missed and one that came live while the page was on its way.
  const page = later();
  h.answers.socialGetMessages = () => page.promise;
  const syncing = h.m.resyncSocial();
  await settle();
  await h.emit(event("new", msg(141)));
  page.done({ messages: range(101, 140), hasMore: true });
  await syncing;
  assert.deepEqual([h.rows()[0].id, h.rows().at(-1).id, h.rows().length], [msg(101).id, msg(141).id, 41]);
  assert.equal(h.s().threads[CHAT].hasMore, true);

  // Loading back from there.
  h.answers.socialGetMessages = { messages: range(61, 100), hasMore: true };
  await h.m.loadOlder(CHAT);
  assert.deepEqual(h.last("socialGetMessages"), [CHAT, msg(101).id]);
  assert.deepEqual(h.rows().map((m) => m.id), range(61, 141).map((m) => m.id));
  assert.equal(h.s().threads[CHAT].loadingOlder, false);

  // Another chat's messages, held from before the gap, are read again when it's opened.
  h.m.useUI.getState().navigate({ name: "social" });
  await h.m.resyncSocial();
  assert.equal(h.s().threads[CHAT], undefined);
  h.stop();
});

test("presence is never asked for with Social closed or the app hidden", async () => {
  const h = await setup();
  await h.connected();
  const asked = () => h.count("socialFriendsPresence");
  await tick(200_000);
  assert.equal(asked(), 0, "nobody is looking");
  h.answers.socialFriendsPresence = [{ userId: SAM, status: "online", track: null, roomCode: null, roomTitle: null, updatedAtMs: 1 }];
  const quiet = live.size;
  const one = h.m.watchPresence();
  const two = h.m.watchPresence();
  await settle();
  assert.equal(asked(), 1, "at once");
  assert.equal(live.size, quiet + 1, "two watchers, one timer");
  assert.equal(h.s().presence[SAM].status, "online");
  await tick(45_000);
  assert.equal(asked(), 2);
  one();
  one();
  await tick(45_000);
  assert.equal(asked(), 3, "the other one still looks");
  h.m.visibleActivity.setActive(false);
  await tick(200_000);
  assert.equal(asked(), 3, "hidden");
  h.answers.socialConnect = "connected";
  h.m.visibleActivity.setActive(true);
  await settle();
  assert.ok(asked() > 3, "at once again");
  two();
  const total = asked();
  await tick(200_000);
  assert.equal(asked(), total);
  h.stop();
  assert.equal(live.size, 0, "no timer left");
});

test("heartbeat: only while connected and shown online; the song only while playing, never a local one, also when hidden", async () => {
  const h = await setup({ visible: false });
  const beats = () => h.calls.filter((c) => c[0] === "socialHeartbeat").map((c) => c[2]?.id ?? null);
  await tick(120_000);
  assert.deepEqual(beats(), [], "not connected yet");
  await h.connected();
  assert.deepEqual(beats(), [null]);
  h.m.usePlayer.setState({ queue: [song(1), song(2), song(3, { id: "local:x" })], index: 0, playing: true });
  h.m.usePlayer.setState({ index: 1 });
  await tick(2_999);
  assert.equal(beats().length, 1, "skipping through songs is one beat");
  await tick(1);
  assert.deepEqual(beats(), [null, song(2).id]);
  h.m.usePlayer.setState({ position: 30 });
  await tick(5_000);
  assert.equal(beats().length, 2);
  h.m.usePlayer.setState({ playing: false });
  await tick(3_000);
  h.m.usePlayer.setState({ index: 2, playing: true });
  await tick(3_000);
  assert.deepEqual(beats().slice(2), [null, null], "paused, then a song of this computer's");
  const n = beats().length;
  await tick(60_000);
  assert.equal(beats().length, n + 1);
  h.m.useSocial.setState((s) => ({ profile: { ...s.profile, showOnline: false } }));
  h.m.usePlayer.setState({ index: 0 });
  await tick(120_000);
  assert.equal(beats().length, n + 1, "hidden from friends: nothing is sent");
  h.stop();
  assert.equal(live.size, 0);
});

test("ten minutes untouched with nothing playing is idle; touching Ritmo says at once that you're back", async () => {
  const heard = {};
  const h = await setup({ heard });
  const beats = () => h.calls.filter((c) => c[0] === "socialHeartbeat").map((c) => c[3]);
  await h.connected();
  heard.pointermove();
  assert.deepEqual(beats(), [false], "moving about sends nothing by itself");
  await tick(540_000);
  assert.ok(beats().every((idle) => !idle));
  await tick(120_000);
  assert.equal(beats().at(-1), true);
  const n = beats().length;
  heard.keydown();
  assert.deepEqual(beats().slice(n), [false], "back, once");
  heard.keydown();
  assert.equal(beats().length, n + 1);
  h.m.usePlayer.setState({ queue: [song(1)], index: 0, playing: true });
  await tick(900_000);
  assert.equal(beats().at(-1), false, "listening is not idle");
  h.stop();
});

test("the desktop shell has no Social page: its links open the dock over the page before it", async () => {
  const h = await setup();
  await h.connected();
  windowWidth(1280);
  const ui = () => h.m.useUI.getState();
  ui().navigate({ name: "settings" });
  ui().navigate({ name: "social" });
  ui().socialToDock();
  assert.deepEqual([ui().view.name, h.m.friendsShown(), ui().dockChatId], ["settings", true, null]);
  ui().navigate({ name: "social", param: CHAT });
  ui().socialToDock();
  assert.deepEqual([ui().view.name, ui().dockChatId], ["settings", CHAT]);
  assert.deepEqual([...ui().navPast, ...ui().navFuture].filter((e) => e.view.name === "social"), [], "Back and Forward don't lead there");
  ui().socialToDock();
  assert.equal(ui().view.name, "settings", "elsewhere it does nothing");
  h.stop();
});

test("background work that fails sets error and shows no toast", async () => {
  const h = await setup();
  const text = "Friends aren't set up on Ritmo's server yet.";
  h.answers.socialBootstrap = () => { throw new Error(text); };
  await h.emit({ kind: "connection", state: "reconnecting" });
  assert.deepEqual([h.s().error, h.s().ready, h.toasts().length], [text, false, 0]);
  h.answers.socialConnect = "reconnecting";
  assert.equal(await h.m.ensureSocial(), false);
  assert.deepEqual(h.toasts(), [text], "said once the person asked for it");
  h.answers.socialBootstrap = boot();
  await h.connected();
  assert.deepEqual([h.s().error, h.s().ready], [null, true]);
  h.stop();
});

test("account A's late answer never lands in account B; signing out empties the store and drops the badge", async () => {
  const h = await setup();
  h.answers.socialListConversations = [chat(msg(1), { unreadCount: 4 })];
  await h.connected();
  await h.openThread();
  assert.equal(h.m.socialBadge(h.s()), 4);
  const draft = { kind: "playlist", label: "Mix", tracks: [song(1)] };
  h.answers.socialCreateSharedPlaylist = { kind: "playlist_snapshot", shareId: uuid(900), name: "Mix", trackCount: 1, totalDurationSec: 1, coverThumbs: [] };
  await h.m.shareToFriends([SAM], draft, "");
  const sharedAsA = h.last("socialSendMessage")[0].id;

  const late = { boot: later(), list: later(), page: later(), send: later(), older: later() };
  Object.assign(h.answers, {
    socialBootstrap: () => late.boot.promise, socialListConversations: () => late.list.promise,
    socialGetMessages: (_, before) => (before ? late.older : late.page).promise, socialSendMessage: () => late.send.promise,
  });
  h.m.useSocial.setState((s) => ({ threads: { ...s.threads, [CHAT]: { ...s.threads[CHAT], hasMore: true } } }));
  void h.m.resyncSocial();
  void h.m.loadOlder(CHAT);
  const edit = later();
  h.answers.socialEditMessage = () => edit.promise;
  const editing = h.m.editMessage(msg(1), "A's edit");
  const sending = h.m.sendMessage(CHAT, { body: "from A" });
  await settle();
  const B = { ...profile, userId: KIM, displayName: "B" };
  Object.assign(h.answers, { socialBootstrap: boot({ profile: B }), socialListConversations: [], socialGetMessages: { messages: [], hasMore: false } });
  h.m.useUI.getState().openShare(draft);
  h.m.useUI.getState().openAddFriend("@sam_1");
  await h.become({ mode: "account", userId: "acct-b" });
  assert.deepEqual([h.m.useUI.getState().shareDraft, h.m.useUI.getState().addFriend], [null, null], "nor A's windows");
  assert.equal(h.m.activeConversationId(), null, "A's chat isn't open for B");
  await h.connected();
  late.boot.done(boot());
  late.list.fail(new Error("The account changed in the meantime."));
  late.page.done({ messages: [msg(1)], hasMore: false });
  late.older.done({ messages: [msg(0)], hasMore: false });
  late.send.fail(new Error("The account changed in the meantime."));
  assert.equal(await sending, false);
  // The same chat, now B's: an answer to A must not touch it, nor an error of A's show.
  h.m.useSocial.setState((s) => h.m.mergePage(s, CHAT, { messages: [msg(1)], hasMore: false }, false));
  edit.done(msg(1, { body: "A's edit", updatedAtMs: 9000 }));
  assert.equal(await editing, false);
  assert.equal(h.rows()[0].body, "text 1");
  h.m.useSocial.setState({ threads: {} });
  await settle();
  assert.equal(h.s().profile.userId, KIM);
  assert.deepEqual([h.s().conversations, h.s().threads, h.s().error, h.toasts()], [[], {}, null, []]);

  h.answers.socialSendMessage = (m) => h.sent(m);
  h.answers.socialOpenDm = chat(null);
  const shares = h.count("socialCreateSharedPlaylist");
  await h.m.shareToFriends([SAM], draft, "");
  assert.equal(h.count("socialCreateSharedPlaylist"), shares + 1, "A's copy isn't B's to send");
  assert.notEqual(h.last("socialSendMessage")[0].id, sharedAsA);

  await h.become({ mode: "guest" });
  assert.deepEqual(h.s(), h.m.initialSocial);
  assert.equal(h.m.socialBadge(h.s()), 0);
  await h.emit(event("new", msg(9)));
  assert.deepEqual(h.s(), h.m.initialSocial, "nothing for a guest");
  await tick(300_000);
  assert.equal(live.size, 0);
  h.stop();
});

test("a guest or a Drive user who never used Social causes no connect(true)", async () => {
  const guest = await setup({ session: { mode: "guest", userId: null } });
  guest.on.online.forEach((cb) => cb());
  assert.equal(await guest.m.ensureSocial(), false);
  await tick(300_000);
  assert.deepEqual([guest.count("socialConnect"), guest.count("socialBootstrap"), guest.count("socialTakeFriendLink")], [0, 0, 0]);
  guest.stop();
  const drive = await setup({ session: { mode: "account", kind: "drive", userId: "google:1" }, state: "offline" });
  drive.m.usePlayer.setState({ queue: [song(1)], index: 0, playing: true });
  drive.m.visibleActivity.setActive(false);
  drive.m.visibleActivity.setActive(true);
  await tick(300_000);
  assert.ok(drive.calls.filter((c) => c[0] === "socialConnect").every((c) => c[1] === false));
  assert.deepEqual(drive.calls.filter((c) => /^social(?!Connect|TakeFriendLink)/.test(c[0])), [], "and asks the server nothing");
  drive.answers.socialConnect = "connecting";
  assert.equal(await drive.m.ensureSocial(), true);
  assert.deepEqual(drive.last("socialConnect"), [true], "opening Social is what allows it");
  drive.stop();
});

test("accepting an invite only calls joinRoom; an invite goes when its time or its room comes", async () => {
  const h = await setup();
  const invite = (n, extra = {}) => ({ inviteId: uuid(700 + n), inviter: person(SAM), roomCode: `ABC23${n}`, roomTitle: null, locked: true, expiresAtMs: NOW + 60_000 * n, ...extra });
  h.answers.socialBootstrap = boot({ roomInvites: [invite(4, { expiresAtMs: NOW - 1 }), invite(5)] });
  await h.connected();
  assert.deepEqual(h.s().roomInvites.map((i) => i.roomCode), ["ABC235"], "one past its time never shows");
  await h.emit({ kind: "room_invite", invite: invite(2) });
  await h.emit({ kind: "room_invite", invite: invite(2, { inviteId: uuid(799) }) });
  assert.deepEqual(h.s().roomInvites.map((i) => i.inviteId), [uuid(799), invite(5).inviteId], "invited again: one invite, the newest first");
  await tick(120_000);
  assert.deepEqual(h.s().roomInvites.map((i) => i.roomCode), ["ABC235"], "its time passed");

  const before = h.calls.length;
  await h.m.acceptRoomInvite(invite(5));
  assert.deepEqual(h.last("roomJoin"), ["ABC235"]);
  assert.deepEqual(h.calls.slice(before).filter((c) => c[0].startsWith("social")), [], "the server uses the invite up itself");
  h.m.useRoom.setState({ view: { state: { code: "ABC235", members: [], queue: [], track: null }, me: ME, offsetMs: 0 } });
  assert.deepEqual(h.s().roomInvites, [], "already in that room");

  await h.emit({ kind: "room_invite", invite: invite(6, { expiresAtMs: NOW + 900_000 }) });
  const reading = later();
  const stillThere = boot({ roomInvites: [...h.s().roomInvites] });
  h.answers.socialBootstrap = () => reading.promise;
  await h.emit({ kind: "state_changed" });
  await h.m.declineRoomInvite(h.s().roomInvites[0]);
  h.answers.socialBootstrap = boot();
  reading.done(stillThere);
  await settle();
  assert.deepEqual([h.last("socialDeclineRoomInvite"), h.s().roomInvites], [[invite(6).inviteId], []]);
  h.answers.socialInviteToRoom = () => { throw new Error("They're already in this room"); };
  assert.equal(await h.m.inviteFriend(SAM), false);
  assert.equal(h.toasts().at(-1), "They're already in this room");
  h.stop();
});

test("navigation: the open chat is a view like any other", async () => {
  const h = await setup();
  await h.connected();
  const ui = () => h.m.useUI.getState();
  ui().navigate({ name: "social" });
  assert.equal(h.m.activeConversationId(), null);
  await h.m.openChat(SAM);
  assert.equal(h.m.activeConversationId(), CHAT);
  assert.deepEqual([h.count("socialOpenDm"), h.last("socialWatchTyping")], [0, [CHAT]], "a chat that is already in the list isn't asked for");
  ui().goBack();
  assert.deepEqual(ui().view, { name: "social" });
  assert.deepEqual(h.last("socialWatchTyping"), [null]);
  ui().goBack();
  assert.deepEqual(ui().view, { name: "home" });
  h.answers.socialOpenDm = { ...chat(null), id: CHAT2, peer: person(KIM, "Kim") };
  await h.m.openChat(KIM);
  assert.deepEqual([h.m.activeConversationId(), h.s().conversations.length], [CHAT2, 2]);
  // Social ↔ Room: the right rail does what it does between Room and any other view.
  ui().navigate({ name: "room" });
  assert.equal(ui().rightRailHiddenInRoom, true);
  ui().toggleRightRailInRoom();
  ui().replaceView({ name: "social" });
  assert.equal(ui().rightRailHiddenInRoom, true);
  ui().replaceView({ name: "room" });
  assert.equal(ui().rightRailHiddenInRoom, true);
  h.stop();
});

test("typing shows for a while, and stops when the message comes", async () => {
  const h = await setup();
  await h.connected();
  const typing = { kind: "typing", conversationId: CHAT, userId: SAM };
  await h.emit(typing);
  assert.ok(h.s().typing[CHAT] > Date.now());
  await tick(3_000);
  await h.emit(typing);
  await tick(3_000);
  assert.ok(CHAT in h.s().typing, "still at it");
  await tick(5_000);
  assert.deepEqual(h.s().typing, {});
  await h.emit(typing);
  await h.emit(event("new", msg(4, { conversationId: CHAT2, senderId: KIM })));
  assert.ok(CHAT in h.s().typing, "a message in another chat changes nothing here");
  await h.emit(event("new", msg(2)));
  assert.deepEqual(h.s().typing, {});
  h.stop();
  assert.equal(live.size, 0);
});

test("sharing: one snapshot and one message per friend, however often Send is pressed", async () => {
  const h = await setup();
  await h.connected();
  const card = { kind: "playlist_snapshot", shareId: uuid(900), name: "Mix", trackCount: 1, totalDurationSec: 1, coverThumbs: [] };
  h.answers.socialCreateSharedPlaylist = card;
  h.answers.socialOpenDm = { ...chat(null), id: CHAT2, peer: person(KIM, "Kim") };
  h.answers.socialSendMessage = (m) => { if (m.conversationId === CHAT2) throw new Error("no luck"); return h.sent(m); };
  const draft = { kind: "playlist", label: "Mix", tracks: [song(1)] };
  assert.deepEqual(await h.m.shareToFriends([SAM, KIM], draft, "listen"), { sent: [SAM], failed: [KIM] });
  assert.deepEqual(h.last("socialCreateSharedPlaylist"), ["Mix", [song(1)]]);
  const first = h.calls.filter((c) => c[0] === "socialSendMessage").map((c) => c[1]);
  assert.deepEqual(first.map((m) => [m.body, m.attachment]), [["listen", card], ["listen", card]], "note and card in one message");
  assert.deepEqual(h.toasts(), ["no luck"]);
  h.answers.socialSendMessage = (m) => h.sent(m);
  assert.deepEqual(await h.m.shareToFriends([KIM], draft, "listen"), { sent: [KIM], failed: [] });
  assert.equal(h.last("socialSendMessage")[0].id, first.find((m) => m.conversationId === CHAT2).id, "the same message");
  assert.equal(h.count("socialCreateSharedPlaylist"), 1);

  h.answers.socialCreateSharedPlaylist = () => { throw new Error("You've shared too many playlists recently"); };
  const other = { kind: "playlist", label: "Other", tracks: [song(2)] };
  assert.deepEqual(await h.m.shareToFriends([SAM], other, ""), { sent: [], failed: [SAM] });
  h.answers.socialCreateSharedPlaylist = card;
  assert.deepEqual((await h.m.shareToFriends([SAM], other, "")).sent, [SAM], "a copy that failed is made again");
  h.stop();
});

test("a friend link opens Add friend with its text and asks for nothing; a guest's waits for the sign-in", async () => {
  const h = await setup({ session: { mode: "guest", userId: null } });
  h.answers.socialTakeFriendLink = "ABCD2345";
  h.on.link();
  await settle();
  assert.equal(h.count("socialTakeFriendLink"), 0);
  assert.equal(h.m.useUI.getState().addFriend, null);
  assert.equal(h.toasts().length, 1);
  await h.become({ mode: "account", userId: "acct-a" });
  assert.deepEqual(h.m.useUI.getState().addFriend, { query: "ABCD2345" });
  assert.deepEqual([h.count("socialSendFriendRequest"), h.count("socialLookupUser")], [0, 0]);
  h.m.useUI.getState().closeAddFriend();
  h.answers.socialTakeFriendLink = "@sam_1";
  h.on.link();
  await settle();
  assert.deepEqual(h.m.useUI.getState().addFriend, { query: "@sam_1" });
  h.stop();
});

test("joining a Room connects someone who never opened Social, without creating an account", async () => {
  const h = await setup({ state: "offline", session: { mode: "account", kind: "drive", userId: "google:1" } });
  const before = h.count("socialConnect");
  h.m.useRoom.setState({ view: { state: { code: "ABC235", members: [], queue: [], track: null }, me: ME, offsetMs: 0 } });
  await settle();
  assert.equal(h.count("socialConnect"), before + 1);
  assert.ok(h.calls.filter((c) => c[0] === "socialConnect").every((c) => c[1] !== true));
  h.stop();
});

test("another account finds no chat of the last one in history, and no dialog or menu", async () => {
  const h = await setup();
  const ui = () => h.m.useUI.getState();
  ui().navigate({ name: "social", param: CHAT });
  ui().navigate({ name: "home" });
  ui().navigate({ name: "social", param: CHAT2 });
  ui().goBack();
  ui().openDialog({ title: "Remove Sam?", body: "", confirmLabel: "Remove", onConfirm: () => {} });
  ui().openContextMenu(1, 1, [{ label: "Message", action: () => {} }]);
  await h.become({ mode: "account", userId: "acct-b" });
  assert.deepEqual([...ui().navPast, ...ui().navFuture].filter((e) => e.view.name === "social" && e.view.param), []);
  assert.deepEqual([ui().dialog, ui().contextMenu], [null, null]);
  h.stop();
});

/** The width openChat goes by; the window's own is unset here, which reads as a desktop's. */
const windowWidth = (width) => { globalThis.innerWidth = width; globalThis.innerHeight = 900; };
test.afterEach(() => { delete globalThis.innerWidth; delete globalThis.innerHeight; });

test("a chat opens in the friends panel on a wide window, on the page elsewhere or when Social is there", async () => {
  const h = await setup();
  await h.connected();
  const ui = () => h.m.useUI.getState();
  windowWidth(1280);
  await h.m.openChat(SAM);
  assert.deepEqual([ui().view, ui().dockChatId, h.m.friendsShown()], [{ name: "home" }, CHAT, true]);
  assert.equal(ui().navPast.length, 0, "the page stays where it was");
  // With Social on screen the chat is the page's, and only one is open.
  ui().navigate({ name: "social" });
  assert.equal(ui().dockChatId, null);
  await h.m.openChat(SAM);
  assert.deepEqual([ui().view, ui().dockChatId], [{ name: "social", param: CHAT }, null]);
  ui().navigate({ name: "home" });
  windowWidth(800);
  await h.m.openChat(SAM);
  assert.deepEqual([ui().view, ui().dockChatId], [{ name: "social", param: CHAT }, null]);
  h.stop();
});

test("a first message opens in the friends panel too", async () => {
  const h = await setup();
  await h.connected();
  windowWidth(1280);
  h.answers.socialOpenDm = { ...chat(null), id: CHAT2, peer: person(KIM, "Kim") };
  await h.m.openChat(KIM);
  assert.deepEqual([h.m.useUI.getState().view.name, h.m.activeConversationId()], ["home", CHAT2]);
  h.stop();
});

test("a chat in the friends panel is an open chat: read, typing, and kept when everything is read again", async () => {
  const h = await setup();
  h.answers.socialListConversations = [chat(msg(1), { unreadCount: 1 })];
  await h.connected();
  windowWidth(1280);
  await h.m.openChat(SAM);
  assert.equal(h.m.activeConversationId(), CHAT);
  assert.deepEqual(h.last("socialWatchTyping"), [CHAT]);
  await h.m.loadThread(CHAT);
  h.m.setThreadAtEnd(CHAT, true);
  await settle();
  assert.deepEqual(h.last("socialMarkRead"), [CHAT, msg(1).id]);
  assert.equal(h.s().conversations[0].unreadCount, 0);
  const pages = h.count("socialGetMessages");
  await h.m.resyncSocial();
  await settle();
  assert.deepEqual(h.rows().map((m) => m.body), ["text 1"]);
  assert.equal(h.count("socialGetMessages"), pages + 1, "its newest page is read again");

  // Behind the queue nobody reads it; closing the queue brings it back.
  h.m.useUI.getState().toggleQueue();
  assert.equal(h.m.activeConversationId(), null);
  assert.deepEqual(h.last("socialWatchTyping"), [null]);
  await h.emit(event("new", msg(2)));
  assert.equal(h.s().conversations[0].unreadCount, 1);
  h.m.useUI.getState().toggleQueue();
  assert.equal(h.m.activeConversationId(), CHAT);
  assert.deepEqual(h.last("socialWatchTyping"), [CHAT]);
  h.m.useUI.getState().closeFriends();
  assert.deepEqual([h.m.activeConversationId(), h.m.friendsShown()], [null, false]);
  assert.deepEqual(h.last("socialWatchTyping"), [null]);
  h.stop();
});

test("another account doesn't find the last one's chat in the friends panel", async () => {
  const h = await setup();
  await h.connected();
  windowWidth(1280);
  await h.m.openChat(SAM);
  await h.become({ mode: "account", userId: "acct-b" });
  assert.equal(h.m.useUI.getState().dockChatId, null);
  h.stop();
});

test("the friends panel gives way to the queue and to a Room, and comes back as it was left", async () => {
  const h = await setup();
  const ui = () => h.m.useUI.getState();
  const kept = () => h.m.usePanelLayout.getState().friendsOpen;
  ui().openFriends();
  assert.deepEqual([h.m.friendsShown(), kept()], [true, true]);
  ui().toggleQueue();
  assert.deepEqual([h.m.friendsShown(), kept()], [false, true]);
  ui().openFriends();
  assert.deepEqual([h.m.friendsShown(), ui().rightPanel], [true, "details"], "asked for over the queue, it takes its place");
  ui().navigate({ name: "room" });
  assert.deepEqual([h.m.friendsShown(), kept()], [false, true], "the Room gets the space");
  ui().openFriends();
  assert.equal(h.m.friendsShown(), true);
  ui().closeFriends();
  assert.deepEqual([h.m.friendsShown(), ui().rightRailHiddenInRoom, kept()], [false, true, true], "closed for the Room only");
  ui().navigate({ name: "home" });
  assert.equal(h.m.friendsShown(), true);
  ui().closeFriends();
  assert.deepEqual([h.m.friendsShown(), kept()], [false, false]);
  h.stop();
});

test("Rooms open small, on the right; the full page gives way to the small panel again", async () => {
  windowWidth(1440);
  const h = await setup();
  const ui = () => h.m.useUI.getState();
  ui().navigate({ name: "library" });
  ui().openRoom();
  assert.deepEqual([ui().view.name, ui().rightPanel], ["library", "room"]);
  ui().openRoom();
  assert.equal(ui().rightPanel, "room", "asking again doesn't close it");
  ui().navigate({ name: "room" });
  ui().openRoom();
  assert.equal(ui().view.name, "room", "already in front, in full");
  ui().toggleRoom();
  assert.deepEqual([ui().view.name, ui().rightPanel], ["library", "room"], "back where they were, with the small panel");

  // Whatever the right side showed before, and with no page to go back to.
  ui().toggleQueue();
  h.m.useUI.setState({ view: { name: "room" }, navPast: [], rightPanelBeforeRoom: "queue" });
  ui().toggleRoom();
  assert.deepEqual([ui().view.name, ui().rightPanel], ["home", "room"]);

  // Phones have no side panel: the page it is.
  windowWidth(390);
  h.m.useUI.setState({ rightPanel: "details" });
  ui().openRoom();
  assert.equal(ui().view.name, "room");
});

test("a friend who comes or goes shows at once, also when an older answer is on its way", async () => {
  const h = await setup();
  await h.connected();
  const at = (status) => [{ userId: SAM, status, track: null, roomCode: null, roomTitle: null, updatedAtMs: 1 }];
  await h.emit({ kind: "presence_changed" });
  assert.equal(h.count("socialFriendsPresence"), 0, "nobody is looking");
  const old = later();
  h.answers.socialFriendsPresence = () => old.promise;
  const stop = h.m.watchPresence();
  await settle();
  await h.emit({ kind: "presence_changed" });
  h.answers.socialFriendsPresence = at("online");
  old.done(at("offline"));
  await settle();
  assert.equal(h.s().presence[SAM].status, "online");
  h.answers.socialFriendsPresence = at("offline");
  await h.emit({ kind: "presence_changed" });
  assert.equal(h.s().presence[SAM].status, "offline");
  stop();
  h.stop();
});

test("the computer's notifications: messages, invites and requests, only while the window isn't in use", async () => {
  windowWidth(1440);
  const h = await setup();
  await h.connected();
  const told = () => h.calls.filter((c) => c[0] === "notify").map((c) => c.slice(1));
  await h.emit(event("new", msg(20, { body: "are you there?" })));
  assert.deepEqual(told().at(-1).slice(1), ["are you there?", CHAT]);
  await h.emit(event("new", msg(21, { senderId: ME })));
  await h.emit(event("edit", msg(20, { body: "edited", updatedAtMs: NOW + 1 })));
  assert.equal(told().length, 1, "not one's own, nor an edit");
  await h.emit({ kind: "room_invite", invite: { inviteId: uuid(701), inviter: person(SAM), roomCode: "ABC234", roomTitle: "Friday", locked: false, expiresAtMs: NOW + 60_000 } });
  assert.equal(told().at(-1)[1], "Invites you to Friday");
  h.answers.socialBootstrap = boot({ incoming: [{ ...person(KIM, "Kim"), createdAtMs: NOW }] });
  await h.emit({ kind: "state_changed" });
  await h.emit({ kind: "state_changed" });
  assert.deepEqual(told().slice(2), [["Kim", "Wants to be your friend", null]], "a request, once");
  h.m.visualActivity.setActive(true);
  await h.emit(event("new", msg(22)));
  assert.equal(told().length, 3, "in the window in use it's on screen");
  h.m.visualActivity.setActive(false);
  h.on.click(CHAT);
  assert.equal(h.m.activeConversationId(), CHAT, "a click opens the chat");
  h.stop();
});
