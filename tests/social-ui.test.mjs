/**
 * The Social screen, Add friend and the shared mobile tab in jsdom, with the real stores and a fake main.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import React, { act } from "react";

/** What main answers, by method. */
let answers = {};
let calls = [];
const bridge = new Proxy({}, {
  get: (_, name) => {
    if (name === "platform") return "win32";
    if (typeof name !== "string" || name.startsWith("on")) return () => () => undefined;
    return async (...args) => {
      calls.push([name, ...args]);
      return typeof answers[name] === "function" ? answers[name](...args) : answers[name] ?? null;
    };
  },
});

// React DOM reads the environment when first loaded.
const environment = new JSDOM("<div></div>", { url: "http://localhost" });
globalThis.window = environment.window;
globalThis.document = environment.window.document;
globalThis.ritmo = window.ritmo = bridge;
const { createRoot } = await import("react-dom/client");

const require = createRequire(import.meta.url);
const { outputFiles } = await build({
  stdin: {
    contents: [
      `export { usePlayer } from "./src/stores/player";`,
      `export { SocialView, SocialRoomSwitch } from "./src/views/SocialView";`,
      `export { AddFriendModal } from "./src/components/social/AddFriendModal";`,
      `export { FriendsDockRail, FriendsDockExpanded } from "./src/components/social/FriendsDock";`,
      `export { BottomTabBar } from "./src/components/mobile/BottomTabBar";`,
      `export { useUI } from "./src/stores/ui";`,
      `export { useSocial, initialSocial } from "./src/stores/social";`,
      `export { useSession } from "./src/lib/session";`,
      `export { ChatThread, messageMenuItems } from "./src/components/social/ChatThread";`,
      `export { ChatAttachmentCard } from "./src/components/social/ChatAttachmentCard";`,
      `export { SharedPlaylistModal } from "./src/components/social/SharedPlaylistModal";`,
      `export { useLibrary } from "./src/stores/library";`,
      `export { useRoom } from "./src/stores/room";`,
      `export { openChat } from "./src/lib/social";`,
      `export { NoticeStack } from "./src/components/NoticeStack";`,
      `export { SocialInviteBanner } from "./src/components/social/SocialInviteBanner";`,
      `export { InRoomFriendAction } from "./src/components/social/InRoomFriendAction";`,
      `export { DiscordJoinRequestBanner } from "./src/components/DiscordJoinRequestBanner";`,
      `export { RoomInviteModal } from "./src/components/RoomInviteModal";`,
      `export { useDiscord } from "./src/stores/discord";`,
      `export { ShareToFriendModal } from "./src/components/social/ShareToFriendModal";`,
      `export { trackMenuItems, playlistOwnItems, shareItem, trackDraft, playlistDraft } from "./src/lib/trackActions";`,
    ].join("\n"),
    resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    loader: "tsx",
  },
  bundle: true, platform: "node", format: "cjs", write: false, logLevel: "silent",
  loader: { ".svg": "text" },
  external: ["react", "react/jsx-runtime", "react-dom", "lucide-react"],
});
const module = { exports: {} };
new Function("require", "module", "exports", outputFiles[0].text)(require, module, module.exports);
const { FriendsDockRail, FriendsDockExpanded, SocialView, SocialRoomSwitch, AddFriendModal, BottomTabBar, useUI, useSocial, initialSocial, useSession, ChatThread, messageMenuItems, ChatAttachmentCard, SharedPlaylistModal, useLibrary, useRoom, openChat, ShareToFriendModal, trackMenuItems, playlistOwnItems, shareItem, trackDraft, playlistDraft, NoticeStack, SocialInviteBanner, InRoomFriendAction, DiscordJoinRequestBanner, RoomInviteModal, useDiscord, usePlayer } = module.exports;

const SAM = { userId: "sam", displayName: "Sam", handle: "sam", avatarUrl: null };
const profile = { userId: "me", displayName: "Me", handle: null, avatarUrl: null, friendCode: "ABCD2345", suggestedHandle: null, showOnline: true, shareListening: true, allowRoomInvites: true };

async function mount(element, { mode = "account", social = {}, replies = {}, time } = {}) {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost", pretendToBeVisual: true });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  for (const name of ["HTMLElement", "Element", "Node"]) globalThis[name] = dom.window[name];
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.ritmo = bridge;
  time?.hold(window);
  calls = [];
  answers = { socialConnect: "connecting", ...replies };
  useSession.setState({ mode, userId: "acct" });
  useUI.setState({ view: { name: "social" }, navPast: [], navFuture: [], addFriend: null, shareDraft: null, socialTab: "chats" });
  useSocial.setState({ ...initialSocial, ready: true, connection: "connected", profile, ...social }, true);
  const root = createRoot(document.getElementById("root"));
  await act(async () => root.render(element));
  const $$ = (sel) => [...document.querySelectorAll(sel)];
  return {
    $$,
    text: () => document.body.textContent,
    button: (label) => $$("button").find((b) => b.textContent.trim() === label || b.getAttribute("aria-label") === label),
    press: (el) => act(async () => el.click()),
    run: (fn) => act(async () => fn()),
    close: async () => {
      await act(async () => root.unmount());
      dom.window.close();
    },
  };
}

test("five tabs, the last one Social, current on Social and Room; a tap returns to the one last shown", async () => {
  const h = await mount(React.createElement(BottomTabBar));
  try {
    const tabs = () => h.$$("nav button");
    assert.equal(tabs().length, 5);
    assert.match(tabs()[4].textContent, /Social$/);
    for (const name of ["social", "room"]) {
      await h.run(() => useUI.getState().navigate({ name }));
      assert.equal(tabs()[4].getAttribute("aria-current"), "page", name);
    }
    await h.run(() => useUI.getState().navigate({ name: "home" }));
    await h.press(tabs()[4]);
    assert.equal(useUI.getState().view.name, "room");
    await h.run(() => useUI.getState().navigate({ name: "social", param: "chat-1" }));
    await h.press(tabs()[4]);
    assert.deepEqual(useUI.getState().view, { name: "social" }, "from an open thread, to the list");
  } finally {
    await h.close();
  }
});

test("one switch goes between Chats, Friends and Room, with no history step", async () => {
  const h = await mount(React.createElement(SocialRoomSwitch));
  try {
    const past = useUI.getState().navPast;
    await h.press(h.button("Room"));
    assert.equal(useUI.getState().view.name, "room");
    await h.press(h.button("Friends"));
    assert.deepEqual(useUI.getState().view, { name: "social" });
    assert.equal(useUI.getState().socialTab, "friends");
    await h.press(h.button("Chats"));
    assert.equal(useUI.getState().socialTab, "chats");
    assert.deepEqual(useUI.getState().navPast, past);
  } finally {
    await h.close();
  }
});

test("a name is only ever text", async () => {
  const bad = "<img src=x onerror=alert(1)>";
  const conversations = [{ id: "c1", kind: "dm", peer: { ...SAM, displayName: bad }, canMessage: true, unreadCount: 2, peerLastReadAtMs: null, lastMessageId: "m", lastMessagePreview: "hi", lastMessageAtMs: 1, lastMessageSenderId: "sam" }];
  const h = await mount(React.createElement(SocialView, {}), { social: { conversations } });
  try {
    assert.ok(h.text().includes(bad));
    assert.equal(h.$$("img").length, 0);
  } finally {
    await h.close();
  }
});

test("a guest sees the sign-in card, and nothing signs in to the server", async () => {
  const h = await mount(React.createElement(SocialView, {}), { mode: "guest", social: { ready: false, profile: null, connection: "offline" } });
  try {
    assert.ok(h.button("Sign in with Google"));
    assert.ok(!calls.some(([name, create]) => name === "socialConnect" && create));
  } finally {
    await h.close();
  }
});

test("a pasted link looks the person up and sends nothing until the button is pressed", async () => {
  const h = await mount(React.createElement(AddFriendModal));
  try {
    answers.socialLookupUser = { ...SAM, relation: "none" };
    answers.socialSendFriendRequest = { relation: "pending_out" };
    await h.run(() => useUI.getState().openAddFriend());
    assert.ok(h.text().includes("ABCD-2345"), "own code");
    const input = h.$$("input")[0];
    const paste = new window.Event("paste", { bubbles: true, cancelable: true });
    paste.clipboardData = { getData: () => "ritmo://friend/WXYZ6789" };
    await h.run(() => input.dispatchEvent(paste));
    assert.deepEqual(calls.filter(([n]) => n === "socialLookupUser"), [["socialLookupUser", "WXYZ6789"]]);
    assert.ok(h.text().includes("Sam"));
    assert.ok(!calls.some(([n]) => n === "socialSendFriendRequest"));
    await h.press(h.button("Add friend"));
    assert.deepEqual(calls.find(([n]) => n === "socialSendFriendRequest"), ["socialSendFriendRequest", "sam"]);
    assert.ok(h.text().includes("Request sent"));
  } finally {
    await h.close();
  }
});

test("Join shows only when the friend's room has a code to give", async () => {
  const friends = [{ ...SAM, sinceMs: 1 }];
  const inRoom = (roomCode) => ({ sam: { userId: "sam", status: "in_room", track: null, roomCode, roomTitle: "Late night", updatedAtMs: 1 } });
  const h = await mount(React.createElement(SocialView, {}), { social: { friends, presence: inRoom(null) } });
  try {
    await h.press(h.$$('[role="tab"]').find((b) => b.textContent.startsWith("Friends")));
    assert.ok(h.text().includes("In a Room"));
    assert.ok(!h.button("Join"));
    await h.run(() => useSocial.setState({ presence: inRoom("ABC123") }));
    assert.ok(h.button("Join"));
  } finally {
    await h.close();
  }
});

const message = (over = {}) => ({ id: "m1", conversationId: "c1", senderId: "sam", body: "hi", attachment: null, replyTo: null, reactions: {}, createdAtMs: 1, updatedAtMs: 1, editedAtMs: null, deletedAtMs: null, ...over });
const chat = (over = {}) => ({ id: "c1", kind: "dm", peer: SAM, canMessage: true, unreadCount: 0, peerLastReadAtMs: null, lastMessageId: null, lastMessagePreview: null, lastMessageAtMs: null, lastMessageSenderId: null, ...over });
const threadOf = (...items) => ({ threads: { c1: { items, hasMore: false, loadingOlder: false } }, conversations: [chat()] });
const track = { id: "dQw4w9WgXcQ", title: "Song", artist: "Band", thumb: "", duration: 100 };

test("the message menu: own, someone else's, deleted", () => {
  const labels = (m, mine) => messageMenuItems(m, { mine, canMessage: true, onReply() {}, onEdit() {} }).map((i) => i.label);
  assert.deepEqual(labels(message(), true), ["Reply", "React", "Copy text", "Edit", "Delete"]);
  assert.deepEqual(labels(message(), false), ["Reply", "React", "Copy text"]);
  assert.deepEqual(labels(message({ deletedAtMs: 2, body: null }), true), []);
});

test("message text and names are only ever text", async () => {
  const bad = "<img src=x onerror=alert(1)>";
  const social = threadOf(message({ body: bad, replyTo: { id: "m0", senderId: "sam", preview: bad } }));
  const conversation = chat({ peer: { ...SAM, displayName: bad } });
  const h = await mount(React.createElement(ChatThread, { conversation }), { social });
  try {
    assert.ok(h.text().includes(bad));
    assert.equal(h.$$("img").length, 0);
  } finally {
    await h.close();
  }
});

test("Enter while an IME is composing sends nothing", async () => {
  const h = await mount(React.createElement(ChatThread, { conversation: chat() }), { social: threadOf(), replies: { socialSendMessage: message({ senderId: "me" }) } });
  try {
    const field = h.$$("textarea")[0];
    await h.run(() => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set.call(field, "nihon");
      field.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    const enter = (isComposing) => h.run(() => field.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", isComposing, bubbles: true, cancelable: true })));
    const sends = () => calls.filter(([n]) => n === "socialSendMessage").length;
    await enter(true);
    assert.equal(sends(), 0);
    await enter(false);
    assert.equal(sends(), 1);
  } finally {
    await h.close();
  }
});

test("losing canMessage hides the composer and keeps the history", async () => {
  function Live() {
    const conversation = useSocial((s) => s.conversations[0]);
    return React.createElement(ChatThread, { conversation });
  }
  const h = await mount(React.createElement(Live), { social: threadOf(message({ body: "old words" })) });
  try {
    assert.equal(h.$$("textarea").length, 1);
    await h.run(() => useSocial.setState({ conversations: [chat({ canMessage: false })] }));
    assert.equal(h.$$("textarea").length, 0);
    assert.ok(h.text().includes("You can't message this person"));
    assert.ok(h.text().includes("old words"));
  } finally {
    await h.close();
  }
});

const invite = (expiresAtMs) => ({ kind: "room_invite", inviteId: "i", code: "ABC123", title: "Late night", hostName: "Sam", track: null, expiresAtMs });

/** Time moves only when told: a slow machine can't make an invite expire early. Waits under a second stay real. */
function holdTime() {
  const { now } = Date;
  let at = now();
  const due = [];
  Date.now = () => at;
  return {
    hold(win) {
      const wait = win.setTimeout;
      win.setTimeout = (fn, ms, ...rest) => (ms >= 1000 ? (due.push({ fn, at: at + ms }), 0) : wait.call(win, fn, ms, ...rest));
    },
    pass(ms) {
      at += ms;
      for (const d of due.splice(0)) d.at <= at ? d.fn() : due.push(d);
    },
    release() {
      Date.now = now;
    },
  };
}

test("an expired invite has no Join, and one expires on its own", async () => {
  const h = await mount(React.createElement(ChatAttachmentCard, { attachment: invite(Date.now() - 1), mine: false }));
  try {
    assert.ok(h.text().includes("Expired"));
    assert.ok(!h.button("Join"));
  } finally {
    await h.close();
  }
  const time = holdTime();
  const soon = await mount(React.createElement(ChatAttachmentCard, { attachment: invite(Date.now() + 60_000), mine: false }), { time });
  try {
    assert.ok(soon.button("Join"));
    await act(async () => time.pass(60_000));
    assert.ok(!soon.button("Join"));
  } finally {
    time.release();
    await soon.close();
  }
});

test("every kind of attachment renders, and an empty message says so", async () => {
  const kinds = [
    [{ kind: "track", track }, "Song"],
    [{ kind: "album", browseId: "b1", title: "The Album", artist: "Band", thumb: "" }, "The Album"],
    [{ kind: "artist", browseId: "b2", name: "The Artist", thumb: "" }, "The Artist"],
    [{ kind: "yt_playlist", browseId: "b3", title: "Mix", thumb: "" }, "Mix"],
    [{ kind: "playlist_snapshot", shareId: "s", name: "Road trip", trackCount: 2, totalDurationSec: 200, coverThumbs: [] }, "Road trip"],
    [{ kind: "podcast", browseId: "b4", title: "Talk", author: "Host", thumb: "" }, "Talk"],
    [invite(Date.now() + 60_000), "Late night"],
    [{ kind: "replay_snapshot", periodLabel: "December", totalMs: 3_600_000, plays: 3, topTrack: null, topArtist: null, topAlbum: null }, "December"],
  ];
  const items = kinds.map(([attachment], i) => message({ id: `m${i}`, body: null, attachment }));
  items.push(message({ id: "none", body: null }));
  const h = await mount(React.createElement(ChatThread, { conversation: chat() }), { social: threadOf(...items) });
  try {
    for (const [, words] of kinds) assert.ok(h.text().includes(words), words);
    assert.ok(h.text().includes("Can't show this message"));
  } finally {
    await h.close();
  }
});

test("a playlist that is gone says so", async () => {
  const h = await mount(React.createElement(SharedPlaylistModal, { shareId: "s", onClose() {} }));
  try {
    assert.ok(h.text().includes("This playlist is no longer available"));
  } finally {
    await h.close();
  }
});

test("pressing Save twice saves one playlist", async () => {
  const data = { shareId: "s", name: "Road trip", tracks: [track], coverThumbs: [], trackCount: 1, totalDurationSec: 100 };
  const h = await mount(React.createElement(SharedPlaylistModal, { shareId: "s", onClose() {} }), { replies: { socialGetSharedPlaylist: data } });
  try {
    const before = useLibrary.getState().playlists.length;
    const save = h.button("Save to library");
    await h.run(() => {
      save.click();
      save.click();
    });
    assert.equal(useLibrary.getState().playlists.length, before + 1);
  } finally {
    await h.close();
  }
});

const local = { ...track, id: "local:a", localPath: "C:/a.mp3" };

test("a song of this computer has no Send to friend row, and a playlist's own rows are unchanged", () => {
  const rows = (items) => items.map((i) => i.label).filter(Boolean);
  assert.ok(rows(trackMenuItems(track)).includes("Send to friend"));
  assert.ok(!rows(trackMenuItems(local)).includes("Send to friend"));
  assert.equal(trackDraft(local), null);
  assert.equal(playlistDraft("Mine", [local]), null);
  assert.deepEqual(shareItem(null), []);
  assert.ok(!rows(playlistOwnItems({ id: "p", name: "Mine", tracks: [track] })).includes("Send to friend"));
});

const friend = (i) => ({ userId: `f${i}`, displayName: `Friend ${String(i).padStart(2, "0")}`, handle: null, avatarUrl: null, sinceMs: 1 });
const sharing = (count, replies) => ({
  social: { friends: Array.from({ length: count }, (_, i) => friend(i)), conversations: Array.from({ length: count }, (_, i) => chat({ id: `c${i}`, peer: friend(i) })) },
  replies,
});
const boxes = (h) => h.$$('[role="checkbox"]');

test("one of three fails: it stays selected, and the second press repeats its id without a second snapshot", async () => {
  let fails = 1;
  const card = { kind: "playlist_snapshot", shareId: "s", name: "Mix", trackCount: 1, totalDurationSec: 100, coverThumbs: [] };
  const h = await mount(React.createElement(ShareToFriendModal), sharing(3, {
    socialCreateSharedPlaylist: card,
    socialSendMessage: (input) => {
      if (input.conversationId === "c2" && fails-- > 0) throw new Error("offline");
      return message({ id: input.id, conversationId: input.conversationId, senderId: "me" });
    },
  }));
  try {
    await h.run(() => useUI.getState().openShare(playlistDraft("Mix", [track])));
    for (let i = 0; i < 3; i++) await h.press(boxes(h)[i]);
    await h.press(h.button("Send"));
    assert.deepEqual(boxes(h).map((b) => b.getAttribute("aria-checked")), ["false", "false", "true"]);
    const sends = () => calls.filter(([n]) => n === "socialSendMessage").map(([, m]) => m);
    assert.equal(sends().length, 3);
    await h.press(h.button("Send"));
    assert.equal(sends().length, 4);
    assert.equal(sends()[3].id, sends().find((m) => m.conversationId === "c2").id);
    assert.equal(calls.filter(([n]) => n === "socialCreateSharedPlaylist").length, 1);
    assert.equal(useUI.getState().shareDraft, null);
  } finally {
    await h.close();
  }
});

test("songs of this computer are counted out loud", async () => {
  const h = await mount(React.createElement(ShareToFriendModal), sharing(1));
  try {
    const locals = [1, 2, 3].map((i) => ({ ...local, id: `local:${i}` }));
    await h.run(() => useUI.getState().openShare(playlistDraft("Mix", [...locals, track, { ...track, id: "aaaaaaaaaaa" }])));
    assert.ok(h.text().includes("2 songs"));
    assert.ok(h.text().includes("3 songs on this computer can't be sent"));
    await h.press(boxes(h)[0]);
    await h.press(h.button("Send"));
    const sentTracks = calls.find(([n]) => n === "socialCreateSharedPlaylist")[2];
    assert.equal(sentTracks.filter((t) => !t.id.startsWith("local:")).length, 2);
    assert.equal(calls.filter(([n]) => n === "socialSendMessage").length, 1);
  } finally {
    await h.close();
  }
});

test("the 11th friend cannot be selected", async () => {
  const h = await mount(React.createElement(ShareToFriendModal), sharing(11));
  try {
    await h.run(() => useUI.getState().openShare(trackDraft(track)));
    for (let i = 0; i < 11; i++) await h.press(boxes(h)[i]);
    assert.equal(boxes(h).filter((b) => b.getAttribute("aria-checked") === "true").length, 10);
    assert.ok(boxes(h)[10].disabled);
  } finally {
    await h.close();
  }
});

test("a guest or a person with no friends gets one button", async () => {
  for (const [options, label] of [[{ mode: "guest" }, "Sign in with Google"], [{}, "Add friend"]]) {
    const h = await mount(React.createElement(ShareToFriendModal), options);
    try {
      await h.run(() => useUI.getState().openShare(trackDraft(track)));
      assert.ok(h.button(label), label);
      assert.ok(!h.button("Send"));
    } finally {
      await h.close();
    }
  }
});

/* ---- thread fixes ---- */

const type = (h, words) =>
  h.run(() => {
    const field = h.$$("textarea")[0];
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set.call(field, words);
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
const openThread = (items, more = {}) =>
  mount(React.createElement(ChatThread, { conversation: chat() }), { social: { ...threadOf(...items), ...more } });
const setItems = (h, items) => h.run(() => useSocial.setState({ threads: { c1: { items, hasMore: false, loadingOlder: false } } }));
const rows = (h) => h.$$("[data-thread-scroll] li");
const menuAction = async (h, row, label) => {
  await h.run(() => row.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
  await h.run(() => useUI.getState().contextMenu.items.find((i) => i.label === label).action());
};
/** jsdom has no layout: the list is as tall as `box.height`, in a 100px window. */
function scrollBox(h) {
  const el = h.$$("[data-thread-scroll]")[0];
  const box = { height: 500, top: 0, el };
  Object.defineProperties(el, {
    scrollHeight: { get: () => box.height },
    clientHeight: { get: () => 100 },
    scrollTop: { get: () => box.top, set: (v) => { box.top = v; } },
  });
  box.scrollTo = (top) => h.run(() => {
    box.top = top;
    el.dispatchEvent(new window.Event("scroll", { bubbles: true }));
  });
  return box;
}
const at = (n, over = {}) => message({ id: `m${n}`, body: `words ${n}`, createdAtMs: n * 1000, updatedAtMs: n * 1000, ...over });

test("Invite to Room and Cancel reply don't send what is being written", async () => {
  useRoom.setState((s) => ({ view: { ...s.view, state: { code: "ABC123", members: [] } } }));
  const h = await openThread([at(1)]);
  try {
    await type(h, "not yet");
    await h.press(h.button("Add to message"));
    await h.run(() => useUI.getState().contextMenu.items.find((i) => i.label === "Invite to Room").action());
    await menuAction(h, rows(h)[0], "Reply");
    await h.press(h.button("Cancel reply"));
    assert.ok(!calls.some(([n]) => n === "socialSendMessage"));
    assert.equal(h.$$("textarea")[0].value, "not yet");
    await type(h, ""); // drafts outlive the test
  } finally {
    await h.close();
    useRoom.setState((s) => ({ view: { ...s.view, state: null } }));
  }
});

test("follows new messages at the end, offers them when scrolled up, keeps the place on older ones", async () => {
  const h = await openThread([at(5)]);
  try {
    const box = scrollBox(h);
    await setItems(h, [at(5), at(6)]);
    assert.equal(box.top, 500, "followed");
    box.height = 600;
    await setItems(h, [at(5), at(6, { reactions: { "🔥": ["sam"] } })]);
    assert.equal(box.top, 600, "growth with no new message");
    await box.scrollTo(100);
    await setItems(h, [at(5), at(6), at(7)]);
    assert.equal(box.top, 100);
    assert.ok(h.button("New messages"));
    box.height = 900;
    await setItems(h, [at(4), at(5), at(6), at(7)]);
    assert.equal(box.top, 400, "what was on screen stays");
  } finally {
    await h.close();
  }
});

test("with a failed message at the bottom, an incoming one is still followed and announced", async () => {
  const stuck = at(9, { senderId: "me", local: "failed" });
  const h = await openThread([at(1), stuck]);
  try {
    const box = scrollBox(h);
    await setItems(h, [at(1), at(2), stuck]);
    assert.equal(box.top, 500);
    assert.ok(h.$$('[aria-live="polite"]').some((e) => e.textContent === "Sam: words 2"));
    await box.scrollTo(100);
    await setItems(h, [at(1), at(2), at(3), stuck]);
    assert.ok(h.button("New messages"));
  } finally {
    await h.close();
  }
});

test("a reply or edit is dropped when its message is deleted, and survives a change to it", async () => {
  const h = await openThread([at(1, { senderId: "me", body: "secret" })]);
  try {
    await menuAction(h, rows(h)[0], "Edit");
    await type(h, "my new text");
    await setItems(h, [at(1, { senderId: "me", body: "secret", reactions: { "🔥": ["sam"] } })]);
    assert.equal(h.$$("textarea")[0].value, "my new text", "a reaction doesn't undo the typing");
    await setItems(h, [at(1, { senderId: "me", body: null, deletedAtMs: 2 })]);
    assert.ok(!h.button("Cancel edit"));
    assert.equal(h.$$("textarea")[0].value, "");
    await setItems(h, [at(2, { body: "gone soon" })]);
    await menuAction(h, rows(h)[0], "Reply");
    await setItems(h, [at(2, { body: null, deletedAtMs: 3 })]);
    assert.ok(!h.text().includes("Replying to"));
    assert.ok(!h.button("Cancel reply"));
  } finally {
    await h.close();
  }
});

test("a late answer to an edit leaves a newer reply alone", async () => {
  let answer;
  const h = await openThread([at(1, { senderId: "me" }), at(2)]);
  try {
    answers.socialEditMessage = new Promise((r) => { answer = r; });
    await menuAction(h, rows(h)[0], "Edit");
    await h.press(h.button("Save edit"));
    await menuAction(h, rows(h)[1], "Reply");
    await act(async () => answer(at(1, { senderId: "me", updatedAtMs: 5000 })));
    assert.ok(h.button("Cancel reply"));
  } finally {
    await h.close();
  }
});

test("a draft stays with the person who wrote it", async () => {
  const conversation = chat({ id: "shared" });
  const social = { threads: { shared: { items: [], hasMore: false, loadingOlder: false } }, conversations: [conversation] };
  for (const [userId, write, expected] of [["me", "private words", ""], ["sam", null, ""], ["me", null, "private words"]]) {
    const h = await mount(React.createElement(ChatThread, { conversation }), { social: { ...social, profile: { ...profile, userId } } });
    try {
      assert.equal(h.$$("textarea")[0].value, expected, userId);
      if (write) await type(h, write);
    } finally {
      await h.close();
    }
  }
});

test("a failed load of older messages is asked again only after leaving the top", async () => {
  const h = await openThread([at(5)], { threads: { c1: { items: [at(5)], hasMore: true, loadingOlder: false } } });
  try {
    const box = scrollBox(h);
    const asked = () => calls.filter(([n, , before]) => n === "socialGetMessages" && before).length;
    await box.scrollTo(10);
    await box.scrollTo(5);
    assert.equal(asked(), 1);
    await box.scrollTo(200);
    await box.scrollTo(10);
    assert.equal(asked(), 2);
  } finally {
    await h.close();
  }
});

test("Seen under the last own message, grouping, and Retry or Discard on a failed one", async () => {
  const items = [at(1, { senderId: "me" }), at(2, { senderId: "me" }), at(400, { senderId: "me" }), at(401, { senderId: "me", local: "failed" })];
  const h = await mount(React.createElement(ChatThread, { conversation: chat({ peerLastReadAtMs: 400_000 }) }), { social: threadOf(...items) });
  try {
    assert.deepEqual(rows(h).map((li) => li.textContent.includes("Seen")), [false, false, true, false]);
    assert.deepEqual(rows(h).map((li) => li.classList.contains("mt-0.5")), [false, true, false, true]);
    answers.socialSendMessage = new Promise(() => {});
    await h.press(h.button("Retry"));
    assert.equal(calls.find(([n]) => n === "socialSendMessage")[1].id, "m401");
    assert.ok(h.text().includes("Sending"));
    await setItems(h, items);
    await h.press(h.button("Discard"));
    assert.equal(rows(h).length, 3);
  } finally {
    await h.close();
  }
});

test("opening a chat from an open one adds no history step", async () => {
  const h = await mount(React.createElement(SocialView, { conversationId: "c1" }), { social: { conversations: [chat(), chat({ id: "c2", peer: { ...SAM, userId: "ann" } })] } });
  try {
    await h.run(() => useUI.setState({ view: { name: "social", param: "c1" }, navPast: [] }));
    await h.run(() => openChat("ann"));
    assert.equal(useUI.getState().view.param, "c2");
    assert.equal(useUI.getState().navPast.length, 0);
  } finally {
    await h.close();
  }
});

test("Try again shows loading while it asks", async () => {
  const h = await mount(React.createElement(SocialView, {}), { social: { ready: false, error: "no network" } });
  try {
    answers.socialConnect = new Promise(() => {});
    await h.press(h.button("Try again"));
    assert.equal(h.$$('[aria-label="Loading friends"]').length, 1);
  } finally {
    await h.close();
  }
});

test("a friend's row is read with the status, not only Message", async () => {
  const friends = [{ ...SAM, sinceMs: 1 }];
  const h = await mount(React.createElement(SocialView, {}), { social: { friends } });
  try {
    await h.press(h.$$('[role="tab"]').find((b) => b.textContent.startsWith("Friends")));
    const row = h.$$("button").find((b) => b.textContent.startsWith("Message "));
    assert.ok(row && !row.hasAttribute("aria-label") && row.textContent.includes("@sam"));
  } finally {
    await h.close();
  }
});

const roomInvite = (id, ms, code = "ABC234") => ({ inviteId: id, inviter: SAM, roomCode: code, roomTitle: `Room ${id}`, locked: true, expiresAtMs: Date.now() + ms });
const member = (userId, name) => ({ userId, name, role: "listener", avatarUrl: null, lastSeenMs: Date.now() });
const inARoom = (patch = {}, me = "me") => ({ view: { me, state: { code: "ZZZ999", title: "Here", hostId: "host", locked: false, maxMembers: 10, members: [member("host", "Host"), member("me", "Me")], ...patch } } });
const noRoom = () => useRoom.setState({ view: { me: null, state: null } });

test("both banners sit inside one stack, and App puts them there", async () => {
  const h = await mount(React.createElement(NoticeStack, null, React.createElement(DiscordJoinRequestBanner), React.createElement(SocialInviteBanner)), { social: { roomInvites: [roomInvite("a", 60_000)] } });
  try {
    await h.run(() => {
      useRoom.setState(inARoom());
      useDiscord.setState({ joinRequests: [{ userId: "d", username: "dee", displayName: "Dee", avatarUrl: null, receivedAt: Date.now() }] });
    });
    const stack = document.querySelector("#root > .z-banner");
    assert.equal(stack.querySelectorAll(":scope > [role=status]").length, 2);
    assert.equal(document.querySelectorAll(".z-banner").length, 1);
    const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
    assert.match(app, /<NoticeStack>\s*<DiscordJoinRequestBanner \/>\s*<SocialInviteBanner \/>\s*<\/NoticeStack>/);
  } finally {
    useDiscord.setState({ joinRequests: [] });
    noRoom();
    await h.close();
  }
});

test("the newest invite shows first, and one disappears when its time passes", async () => {
  noRoom();
  const time = holdTime();
  const h = await mount(React.createElement(SocialInviteBanner), { time, social: { roomInvites: [roomInvite("old", 30_000), roomInvite("new", 60_000)] } });
  try {
    assert.ok(h.text().includes("Room new"));
    assert.ok(h.text().includes("1/2"));
    await act(async () => time.pass(30_000));
    assert.ok(!h.text().includes("1/2"));
    await h.run(() => useSocial.setState({ roomInvites: [roomInvite("gone", -1)] }));
    assert.equal(h.text(), "");
  } finally {
    time.release();
    await h.close();
  }
});

test("Join joins the room and nothing else; from another room it asks first", async () => {
  noRoom();
  const h = await mount(React.createElement(SocialInviteBanner), { social: { roomInvites: [roomInvite("a", 60_000)] }, replies: { roomJoin: () => { throw new Error("full"); } } });
  try {
    await h.press(h.button("Join"));
    assert.deepEqual(calls.filter(([n]) => n === "roomJoin"), [["roomJoin", "ABC234"]]);
    assert.equal(calls.filter(([n]) => n.startsWith("social")).length, 0);
    await h.run(() => useRoom.setState(inARoom()));
    calls = [];
    await h.press(h.button("Join"));
    assert.equal(calls.length, 0);
    assert.equal(useUI.getState().dialog.title, "Join room ABC234?");
  } finally {
    useUI.setState({ dialog: null });
    noRoom();
    await h.close();
  }
});

test("friends are invited from the room's invite window, those inside are not listed", async () => {
  const friends = ["sam", "ann", "host"].map((id) => ({ ...SAM, userId: id, displayName: id, sinceMs: 0 }));
  const h = await mount(React.createElement(RoomInviteModal, { open: true, code: "ZZZ999", locked: false, onClose: () => {} }), {
    social: { friends },
    replies: { socialFriendsPresence: [{ userId: "sam", status: "online" }], socialInviteToRoom: message({ id: "inv", conversationId: "c1", senderId: "me" }) },
  });
  try {
    await h.run(() => useRoom.setState(inARoom()));
    const invites = () => h.$$("button").filter((b) => b.textContent === "Invite");
    assert.deepEqual(invites().map((b) => b.getAttribute("aria-label")), ["Invite sam", "Invite ann"], "online first");
    await h.press(invites()[0]);
    assert.deepEqual(calls.find(([n]) => n === "socialInviteToRoom"), ["socialInviteToRoom", "sam"]);
    assert.ok(h.button("Invited sam"));
  } finally {
    noRoom();
    await h.close();
  }
});

test("in a locked room only the host can invite", async () => {
  const friends = [{ ...SAM, sinceMs: 0 }];
  for (const [me, words, disabled] of [["me", "Only the host can invite people.", true], ["host", "Friends you invite here can still get in.", false]]) {
    const h = await mount(React.createElement(RoomInviteModal, { open: true, code: "ZZZ999", locked: true, onClose: () => {} }), { social: { friends } });
    try {
      await h.run(() => useRoom.setState(inARoom({ locked: true, members: [member("host", "Host")] }, me)));
      assert.ok(h.text().includes(`The room is locked. ${words}`));
      assert.equal(h.button("Invite Sam").disabled, disabled);
    } finally {
      noRoom();
      await h.close();
    }
  }
});

test("a member row shows the action for the relation, and presence doesn't redraw it", async () => {
  const sam = { ...SAM, sinceMs: 0, createdAtMs: 0 };
  let renders = 0;
  const h = await mount(
    React.createElement(React.Profiler, { id: "row", onRender: () => renders++ }, React.createElement(InRoomFriendAction, { userId: "sam", name: "Sam" }))
  );
  try {
    assert.ok(h.button("Add Sam as a friend"));
    await h.press(h.button("Add Sam as a friend"));
    assert.deepEqual(calls.find(([n]) => n === "socialSendFriendRequest"), ["socialSendFriendRequest", "sam"]);
    await h.run(() => useSocial.setState({ outgoing: [sam] }));
    assert.ok(h.button("Friend request to Sam sent").disabled);
    await h.run(() => useSocial.setState({ outgoing: [], incoming: [sam] }));
    await h.press(h.button("Accept Sam's friend request"));
    assert.deepEqual(calls.find(([n]) => n === "socialRespondFriendRequest"), ["socialRespondFriendRequest", "sam", true]);
    await h.run(() => useSocial.setState({ incoming: [], friends: [sam] }));
    assert.ok(h.button("Message Sam"));
    const before = renders;
    await h.run(() => useSocial.setState({ presence: { sam: { userId: "sam", status: "online" } }, typing: { c: 1 } }));
    assert.equal(renders, before);
    await h.run(() => useSocial.setState({ friends: [], blocked: [sam] }));
    assert.equal(h.$$("button").length, 0);
    await h.run(() => useSocial.setState({ blocked: [], ready: false }));
    assert.equal(h.$$("button").length, 0);
  } finally {
    await h.close();
  }
});

test("Join on a card only goes to the room you're in, asks from another one, and fails with one toast", async () => {
  const card = () => React.createElement(ChatAttachmentCard, { attachment: invite(Date.now() + 60_000), mine: false });
  const code = invite(0).code;
  const h = await mount(card(), { replies: { roomJoin: () => { throw new Error("Room is full"); } } });
  try {
    await h.run(() => useRoom.setState(inARoom({ code })));
    await h.press(h.button("Join"));
    assert.equal(calls.filter(([n]) => n === "roomJoin").length, 0);
    assert.equal(useUI.getState().rightPanel, "room");
    await h.run(() => useRoom.setState(inARoom()));
    await h.press(h.button("Join"));
    assert.equal(calls.filter(([n]) => n === "roomJoin").length, 0);
    assert.equal(useUI.getState().dialog.title, `Join room ${code}?`);
    noRoom();
    useUI.setState({ toasts: [], dialog: null });
    await h.press(h.button("Join"));
    assert.equal(calls.filter(([n]) => n === "roomJoin").length, 1);
    assert.equal(useUI.getState().toasts.length, 1);
  } finally {
    useUI.setState({ dialog: null, toasts: [] });
    noRoom();
    await h.close();
  }
});

test("Hide puts an invite away here without declining it", async () => {
  noRoom();
  const h = await mount(React.createElement(SocialInviteBanner), { social: { roomInvites: [roomInvite("a", 60_000)] } });
  try {
    await h.press(h.button("Hide invite"));
    assert.equal(h.text(), "");
    assert.equal(useSocial.getState().roomInvites.length, 1);
    assert.equal(calls.filter(([n]) => n.startsWith("social")).length, 0);
  } finally {
    await h.close();
  }
});

test("Invite to Room waits for its own answer", async () => {
  const h = await mount(React.createElement(ChatThread, { conversation: chat() }), { social: threadOf(), replies: { socialInviteToRoom: () => new Promise(() => {}) } });
  try {
    await h.run(() => useRoom.setState(inARoom()));
    const item = async () => {
      await h.press(h.button("Add to message"));
      return useUI.getState().contextMenu.items.find((i) => i.label === "Invite to Room");
    };
    const first = await item();
    await h.run(() => first.action());
    assert.ok((await item()).disabled);
    assert.equal(calls.filter(([n]) => n === "socialInviteToRoom").length, 1);
  } finally {
    noRoom();
    await h.close();
  }
});

test("the + beside the field sends the song playing or a playlist", async () => {
  const { playlists } = useLibrary.getState();
  const h = await mount(React.createElement(ChatThread, { conversation: chat() }), { social: threadOf() });
  const menu = async () => {
    await h.press(h.button("Add to message"));
    return useUI.getState().contextMenu.items;
  };
  try {
    await h.run(() => useLibrary.setState({ playlists: [] }));
    assert.deepEqual((await menu()).map((i) => [i.label, i.disabled]), [["Send this song", true], ["Send a playlist", true]]);
    await h.run(() => {
      useLibrary.setState({ playlists: [{ id: "p1", name: "Mix", tracks: [track] }] });
      usePlayer.setState({ queue: [track], index: 0 });
    });
    const [song, list] = await menu();
    assert.deepEqual([song.note, song.disabled, list.children.map((c) => c.label)], [track.title, false, ["Mix"]]);
    await h.run(() => song.action());
    assert.equal(calls.find(([n]) => n === "socialSendMessage")[1].attachment.kind, "track");
    await h.run(() => list.children[0].action());
    assert.equal(calls.find(([n]) => n === "socialCreateSharedPlaylist")[1], "Mix");
    assert.ok(!h.button("Share now playing") && !h.button("Share a playlist"));
  } finally {
    useLibrary.setState({ playlists });
    usePlayer.setState({ queue: [], index: 0 });
    useUI.setState({ contextMenu: null });
    await h.close();
  }
});

test("Send to friend and Add friend have the same width", () => {
  const width = (file) => readFileSync(new URL(`../src/components/social/${file}.tsx`, import.meta.url), "utf8").match(/title="(?:Send to friend|Add friend)"[^>]*className="(w-[^"]+)"/)[1];
  assert.equal(width("ShareToFriendModal"), width("AddFriendModal"));
});

// The dock's scrolling titles measure themselves; jsdom has no layout to measure.
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);
globalThis.cancelAnimationFrame ??= clearTimeout;

test("the friends dock never signs in to the server on its own, open or closed", async () => {
  for (const dock of [FriendsDockRail, FriendsDockExpanded]) {
    for (const mode of ["guest", "account"]) {
      const h = await mount(React.createElement(dock), { mode, social: { ...initialSocial, ready: false, connection: "offline", profile: null } });
      try {
        await h.run(() => new Promise((r) => setTimeout(r, 20)));
        assert.deepEqual(calls.filter(([name]) => name.startsWith("social")), [], `${dock.name}, ${mode}`);
      } finally { await h.close(); }
    }
  }
});

test("friends dock states open and closed: guest, never-used (Get started calls socialConnect(true)), loading, error, reconnecting, empty", async () => {
  // Guest (open + closed)
  for (const dock of [FriendsDockRail, FriendsDockExpanded]) {
    const h = await mount(React.createElement(dock), { mode: "guest", social: { ...initialSocial, ready: false, connection: "offline", profile: null } });
    try {
      if (dock === FriendsDockExpanded) assert.ok(h.button("Sign in with Google"));
      else assert.ok(h.button("Sign in to see friends"));
    } finally { await h.close(); }
  }

  // Never used: Get started calls socialConnect(true) and goes busy while connecting
  let resolveConnect;
  const neverUsed = await mount(React.createElement(FriendsDockExpanded), {
    social: { ...initialSocial, ready: false, connection: "offline", error: null, profile: null },
    replies: {
      socialConnect: () => new Promise((r) => { resolveConnect = r; }),
      socialBootstrap: { profile, friends: [], incoming: [], outgoing: [], blocked: [], roomInvites: [] },
      socialListConversations: [],
    },
  });
  try {
    const btn = neverUsed.button("Get started");
    assert.ok(btn);
    assert.equal(calls.filter(([n]) => n === "socialConnect").length, 0);
    await neverUsed.press(btn);
    assert.deepEqual(calls.find(([n]) => n === "socialConnect"), ["socialConnect", true]);
    assert.equal(neverUsed.button("Connecting…")?.disabled, true);
    await neverUsed.run(() => resolveConnect("connected"));
  } finally { await neverUsed.close(); }

  const railNew = await mount(React.createElement(FriendsDockRail), {
    social: { ...initialSocial, ready: false, connection: "offline", error: null, profile: null },
  });
  try {
    assert.ok(railNew.button("Get started with Friends"));
  } finally { await railNew.close(); }

  // Loading (open + closed)
  for (const dock of [FriendsDockRail, FriendsDockExpanded]) {
    const h = await mount(React.createElement(dock), { social: { ...initialSocial, ready: false, connection: "connecting", error: null, profile: null } });
    try {
      assert.ok(h.$$('[aria-busy="true"]').length > 0, `${dock.name} loading`);
    } finally { await h.close(); }
  }

  // Error with Try again (open + closed)
  const errOpen = await mount(React.createElement(FriendsDockExpanded), {
    social: { ...initialSocial, ready: false, connection: "offline", error: "Offline", profile: null },
  });
  try {
    assert.ok(errOpen.text().includes("Couldn't reach your friends"));
    await errOpen.press(errOpen.button("Try again"));
    assert.deepEqual(calls.find(([n]) => n === "socialConnect"), ["socialConnect", true]);
  } finally { await errOpen.close(); }

  const errClosed = await mount(React.createElement(FriendsDockRail), {
    social: { ...initialSocial, ready: false, connection: "offline", error: "Offline", profile: null },
  });
  try {
    assert.ok(errClosed.button("Couldn't reach your friends"));
  } finally { await errClosed.close(); }

  // Reconnecting bar (open + closed)
  for (const dock of [FriendsDockRail, FriendsDockExpanded]) {
    const h = await mount(React.createElement(dock), { social: { connection: "reconnecting" } });
    try {
      assert.ok(h.$$('[role="status"]').some((el) => el.textContent.includes("Reconnecting")), `${dock.name} reconnecting`);
    } finally { await h.close(); }
  }

  // Empty (no friends yet, open + closed)
  const emptyOpen = await mount(React.createElement(FriendsDockExpanded), { social: { friends: [], incoming: [] } });
  try {
    assert.ok(emptyOpen.text().includes("No friends yet"));
    assert.ok(emptyOpen.button("Add friend"));
  } finally { await emptyOpen.close(); }

  const emptyClosed = await mount(React.createElement(FriendsDockRail), { social: { friends: [], incoming: [] } });
  try {
    assert.ok(emptyClosed.button("No friends yet"));
  } finally { await emptyClosed.close(); }
});

test("friends dock shows Join only when the room has a code and has no nested interactive elements", async () => {
  const friends = [{ ...SAM, sinceMs: 1 }];
  const inRoom = (roomCode) => ({ sam: { userId: "sam", status: "in_room", track, roomCode, roomTitle: "Late night", updatedAtMs: 1 } });
  const h = await mount(React.createElement(FriendsDockExpanded), {
    social: { friends, incoming: [{ ...SAM, userId: "nina", displayName: "Nina", createdAtMs: 1 }], presence: inRoom(null), conversations: [chat({ unreadCount: 2, lastMessagePreview: "hey" })] },
  });
  try {
    assert.ok(!h.button("Join"), "no Join without roomCode");
    await h.run(() => useSocial.setState({ presence: inRoom("ABC123") }));
    assert.ok(h.button("Join"), "Join shown with roomCode");
    assert.deepEqual(h.$$("button button, button [role=button], [role=button] button"), [], "no nested interactive elements in expanded dock");
  } finally { await h.close(); }

  const rail = await mount(React.createElement(FriendsDockRail), {
    social: { friends, presence: inRoom("ABC123"), conversations: [chat({ unreadCount: 1, lastMessagePreview: "hey" })] },
  });
  try {
    assert.deepEqual(rail.$$("button button, button [role=button], [role=button] button"), [], "no nested interactive elements in dock rail");
  } finally { await rail.close(); }
});

test("Remove friend and Block work from the dock menu (row button and rail context menu)", async () => {
  const friends = [{ ...SAM, sinceMs: 1 }];
  const presence = { sam: { userId: "sam", status: "in_room", track: null, roomCode: "ABC123", roomTitle: "Late night", updatedAtMs: 1 } };

  // Via "..." button in expanded dock: Remove friend
  const h = await mount(React.createElement(FriendsDockExpanded), { social: { friends, presence } });
  try {
    await h.press(h.button("More for Sam"));
    const menu = useUI.getState().contextMenu;
    assert.ok(menu);
    assert.ok(menu.items.some((i) => i.label === "Join"), "Join in menu when room has code");
    const remove = menu.items.find((i) => i.label === "Remove friend");
    assert.ok(remove);
    await h.run(() => remove.action());
    assert.equal(useUI.getState().dialog?.title, "Remove friend");
    await h.run(() => useUI.getState().dialog.onConfirm(""));
    assert.deepEqual(calls.find(([n]) => n === "socialRemoveFriend"), ["socialRemoveFriend", "sam"]);
  } finally {
    useUI.setState({ contextMenu: null, dialog: null });
    await h.close();
  }

  // Via right-click on slim dock avatar: Block
  const rail = await mount(React.createElement(FriendsDockRail), { social: { friends, presence } });
  try {
    const avatarBtn = rail.$$('[data-dock-friend="sam"]')[0];
    assert.ok(avatarBtn);
    await rail.run(() => avatarBtn.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 100, clientY: 100 })));
    const menu = useUI.getState().contextMenu;
    assert.ok(menu);
    const block = menu.items.find((i) => i.label === "Block");
    assert.ok(block);
    await rail.run(() => block.action());
    assert.equal(useUI.getState().dialog?.title, "Block");
    await rail.run(() => useUI.getState().dialog.onConfirm(""));
    assert.deepEqual(calls.find(([n]) => n === "socialBlockUser"), ["socialBlockUser", "sam"]);
  } finally {
    useUI.setState({ contextMenu: null, dialog: null });
    await rail.close();
  }
});

test("the dock has one list: friends and chats together, each friend with a status tag", async () => {
  const at = (userId, status, more = {}) => ({ userId, status, idle: false, track: null, roomCode: null, roomTitle: null, updatedAtMs: 1, ...more });
  const people = ["sam", "ida", "lea", "ron", "off"].map((userId) => ({ userId, displayName: userId.toUpperCase(), handle: null, avatarUrl: null, sinceMs: 1 }));
  const stranger = { userId: "old", displayName: "OLD", handle: null, avatarUrl: null };
  const h = await mount(React.createElement(FriendsDockExpanded), {
    social: {
      friends: people,
      outgoing: [{ ...stranger, userId: "ask", displayName: "ASK", createdAtMs: 1 }],
      presence: { sam: at("sam", "online"), ida: at("ida", "online", { idle: true }), lea: at("lea", "listening", { track, idle: true }), ron: at("ron", "in_room", { roomTitle: "Late night" }) },
      conversations: [
        chat({ id: "c1", peer: people[4], unreadCount: 2, lastMessagePreview: "unread from off" }),
        chat({ id: "c2", peer: stranger, unreadCount: 0, lastMessagePreview: "long ago" }),
      ],
    },
  });
  try {
    await h.run(() => useUI.setState({ view: { name: "home" }, dockChatId: null }));
    const tags = Object.fromEntries(h.$$("[data-status]").map((el) => [el.previousElementSibling.textContent, el.textContent]));
    assert.deepEqual(tags, { OFF: "Offline", SAM: "Online", IDA: "Idle", LEA: "Listening", RON: "In a Room" });
    assert.match(h.$$('ul[aria-label="Friends and chats"] li')[0].textContent, /OFF.*unread from off.*2/, "unread comes first");
    assert.ok(h.text().includes("long ago"), "a chat with someone who isn't a friend any more is still there");
    assert.ok(!h.button("More for OLD"));
    assert.ok(!h.button("Activity") && !h.button("Chats"));
    for (const gone of ["Collapse friends to dock", "Collapse to dock", "Open Friends page", "Open in Social"]) assert.ok(!h.button(gone), gone);
    assert.ok(h.button("Expand Now Playing"));
    await h.press(h.button("Cancel"));
    assert.deepEqual(calls.find(([n]) => n === "socialRemoveFriend"), ["socialRemoveFriend", "ask"]);
  } finally { await h.close(); }
});

test("Rooms is the last thing in the dock, outside what scrolls: open, in a chat and closed", async () => {
  const h = await mount(React.createElement(FriendsDockExpanded), { social: threadOf() });
  try {
    for (const dockChatId of [null, "c1"]) {
      await h.run(() => useUI.setState({ view: { name: "home" }, dockChatId }));
      const rooms = h.button("Start a Room");
      assert.equal(rooms.closest("aside").lastElementChild, rooms.parentElement);
      assert.equal(rooms.closest(".overflow-y-auto"), null);
    }
  } finally {
    useUI.setState({ dockChatId: null });
    await h.close();
  }
  const rail = await mount(React.createElement(FriendsDockRail));
  try {
    const rooms = rail.$$("[data-dock-rooms]")[0];
    assert.ok(rail.$$("#friends-dock")[0].lastElementChild.contains(rooms));
  } finally { await rail.close(); }
});
