/**
 * The Social screen, Add friend and the shared mobile tab in jsdom, with the real stores and a fake main.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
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
      return answers[name] ?? null;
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
      `export { SocialView, SocialRoomSwitch } from "./src/views/SocialView";`,
      `export { AddFriendModal } from "./src/components/social/AddFriendModal";`,
      `export { BottomTabBar } from "./src/components/mobile/BottomTabBar";`,
      `export { useUI } from "./src/stores/ui";`,
      `export { useSocial, initialSocial } from "./src/stores/social";`,
      `export { useSession } from "./src/lib/session";`,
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
const { SocialView, SocialRoomSwitch, AddFriendModal, BottomTabBar, useUI, useSocial, initialSocial, useSession } = module.exports;

const SAM = { userId: "sam", displayName: "Sam", handle: "sam", avatarUrl: null };
const profile = { userId: "me", displayName: "Me", handle: null, avatarUrl: null, friendCode: "ABCD2345", suggestedHandle: null, showOnline: true, shareListening: true, allowRoomInvites: true };

async function mount(element, { mode = "account", social = {} } = {}) {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost", pretendToBeVisual: true });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  for (const name of ["HTMLElement", "Element", "Node"]) globalThis[name] = dom.window[name];
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.ritmo = bridge;
  calls = [];
  answers = { socialConnect: "connecting" };
  useSession.setState({ mode, userId: "acct" });
  useUI.setState({ view: { name: "social" }, navPast: [], navFuture: [], addFriend: null });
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

test("switching between Friends & Chat and Room adds no history step", async () => {
  const h = await mount(React.createElement(SocialRoomSwitch));
  try {
    const past = useUI.getState().navPast;
    await h.press(h.button("Room"));
    assert.equal(useUI.getState().view.name, "room");
    await h.press(h.button("Friends & Chat"));
    assert.equal(useUI.getState().view.name, "social");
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
