/**
 * Friends and chat on the page: keeps stores/social current and does what the person asks for.
 *
 * What's on screen can always be read again: a new connection or a return to the foreground reads
 * it all, one pass at a time, so an event missed or an answer lost never leaves a lasting mistake.
 * Work nobody asked for (that reading, presence, the heartbeat) says what went wrong in `error`;
 * toasts are only for what the person just did.
 *
 * `generation` goes up whenever the account changes. Everything that waits for an answer compares
 * it before writing, so nothing of one account shows under the next.
 */
import { randomUuid } from "../../backend/runtime/iso-crypto";
import { hasBridge, requireBridge } from "./bridge";
import { joinRoom } from "./rooms";
import { useSession } from "./session";
import { cleanMessageBody, socialTrack } from "./socialValidation";
import { ipcMessage } from "./spotify";
import { isExpandedViewport } from "./viewport";
import { visibleActivity, visualActivity } from "./visualActivity";
import { usePlayer } from "../stores/player";
import { usePanelLayout } from "../stores/panelLayout";
import { useRoom } from "../stores/room";
import { applyMessageEvent, applyRead, initialSocial, mergePage, messagePreview, upsertMessage, useSocial, type SocialState } from "../stores/social";
import { friendsShown, useUI, type ShareDraft, type View } from "../stores/ui";
import type { ChatMessage, RoomFriendInvite, SocialAttachment, SocialConnectionState, SocialEvent } from "../types";

const PRESENCE_EVERY_MS = 45_000;
const HEARTBEAT_EVERY_MS = 60_000;
/** This long without touching Ritmo, and nothing playing, is idle. */
const IDLE_AFTER_MS = 10 * 60_000;
const SONG_SETTLES_MS = 3_000;
/** The other side says it again every 3 s while typing. */
const TYPING_LASTS_MS = 5_000;
const CANT_MESSAGE = "You can't message this person";

const store = useSocial;
const social = (): SocialState => store.getState();
const signedIn = (): boolean => useSession.getState().mode === "account";
const myId = (): string => social().profile?.userId ?? "";
const toast = (err: unknown, fallback: string): void => useUI.getState().toast(ipcMessage(err, fallback), "error");

let generation = 0;

/** Background work: a failure goes to `error`. False when it failed, or the account changed meanwhile. */
async function inBackground<T>(ask: () => Promise<T>, take: (answer: T, s: SocialState) => Partial<SocialState>): Promise<boolean> {
  const at = generation;
  try {
    const answer = await ask();
    if (at !== generation) return false;
    store.setState((s) => ({ ...(s.ready ? { error: null } : {}), ...take(answer, s) }));
    return true;
  } catch (err) {
    if (at === generation) store.setState({ error: ipcMessage(err, "Couldn't reach your friends") });
    return false;
  }
}

/** Something the person did: a failure is a toast. False when it failed, or the account changed meanwhile. */
async function byHand<T>(ask: () => Promise<T>, fallback: string, take: (answer: T, s: SocialState) => Partial<SocialState>): Promise<boolean> {
  const at = generation;
  try {
    const answer = await ask();
    if (at !== generation) return false;
    store.setState((s) => take(answer, s));
    return true;
  } catch (err) {
    if (at === generation) toast(err, fallback);
    return false;
  }
}

/**
 * One run at a time: asked for again meanwhile, it runs once more, for everyone who asked.
 * `stale`: something changed that an answer on its way may not have yet.
 */
function oneAtATime(job: () => Promise<boolean>) {
  let running: Promise<boolean> | null = null;
  let owner = -1;
  let again = false;
  const run = async (at: number): Promise<boolean> => {
    let ok: boolean;
    do {
      again = false;
      ok = await job();
    } while (at === generation && again);
    if (at === generation) running = null;
    return ok;
  };
  const stale = (): void => {
    if (owner === generation && running) again = true;
  };
  const ask = (): Promise<boolean> => {
    if (owner === generation && running) {
      again = true;
      return running;
    }
    owner = generation;
    return (running = run(generation));
  };
  return Object.assign(ask, { stale });
}

/* ---------------- reading it all again ---------------- */

const readPeople = oneAtATime(() =>
  inBackground(
    () => requireBridge().socialBootstrap(),
    (answer) => answer
  )
);

const readChats = oneAtATime(async () => {
  const ok = await inBackground(
    () => requireBridge().socialListConversations(),
    (conversations) => ({ conversations })
  );
  if (ok) markReadIfReading();
  return ok;
});

/** The newest pages on their way, each with what was said in its chat meanwhile: the server may have read it before that. */
const loadingPages = new Set<{ conversationId: string; said: ChatMessage[] }>();

async function readNewest(conversationId: string, run: typeof inBackground): Promise<boolean> {
  const loading = { conversationId, said: [] as ChatMessage[] };
  loadingPages.add(loading);
  try {
    return await run(
      () => requireBridge().socialGetMessages(conversationId),
      (page, s) =>
        loading.said.reduce<Partial<SocialState>>(
          (out, m) => ({ ...out, ...upsertMessage({ ...s, ...out }, m) }),
          mergePage(s, conversationId, page, false)
        )
    );
  } finally {
    loadingPages.delete(loading);
  }
}

const resync = oneAtATime(async () => {
  const at = generation;
  const open = activeConversationId();
  // Of the other chats something may have been missed: they're read again when opened. Unsent messages stay.
  store.setState((s) => ({
    threads: Object.fromEntries(
      Object.entries(s.threads).flatMap(([id, t]) => {
        if (id === open) return [[id, t]];
        const items = t.items.filter((m) => m.local);
        return items.length ? [[id, { items, hasMore: true, loadingOlder: false }]] : [];
      })
    ),
  }));
  watchTyping(open);
  const [people, chats] = await Promise.all([
    readPeople(),
    readChats(),
    open && readNewest(open, inBackground),
    presenceWanted() && readPresence(),
  ]);
  if (at !== generation || !people || !chats) return false;
  if (!social().ready) store.setState({ ready: true, error: null });
  markReadIfReading();
  return true;
});

/** Everything on screen, from the server. Asked for while it runs, it runs once more. */
export async function resyncSocial(): Promise<void> {
  await resync();
}

/** Requests, friends, invites; the chats too when who is a friend or blocked changed (who can be written to). */
async function peopleChanged(): Promise<void> {
  const at = generation;
  const who = (): string => [social().friends, social().blocked].map((l) => l.map((p) => p.userId).sort().join()).join("|");
  const before = who();
  const { ready, incoming } = social();
  await readPeople();
  if (at === generation && ready) {
    for (const p of social().incoming) {
      if (!incoming.some((i) => i.userId === p.userId)) notify(p.displayName, "Wants to be your friend");
    }
  }
  if (at === generation && who() !== before) void readChats();
}

/** Tells the computer, unless this is the window in use: there it's on screen already. */
function notify(title: string, body: string, chat: string | null = null): void {
  if (visualActivity.getSnapshot()) return;
  void requireBridge().notify(title, body, chat).catch(() => undefined);
}

/* ---------------- the connection ---------------- */

/** Counts what the server side said about the connection: an answer from before that is old news. */
let connectionNews = 0;

/** Null: the account changed meanwhile. */
async function connect(create: boolean): Promise<SocialConnectionState | null> {
  const at = generation;
  const news = connectionNews;
  const connection = await requireBridge().socialConnect(create);
  if (at !== generation) return null;
  if (news !== connectionNews) return social().connection;
  store.setState({ connection });
  // Live updates may be the only thing that doesn't work, and otherwise nothing would say why.
  if (connection === "connected" || connection === "reconnecting") void resync();
  return connection;
}

/**
 * Connects again if this account uses friends already; never signs in for it. At start, on coming
 * back (to the app, online), and after a sign-in that didn't happen: main said goodbye before it.
 */
export function resumeSocial(): void {
  if (!signedIn() || !hasBridge()) return;
  const at = generation;
  void connect(false).catch((err) => {
    if (at === generation) store.setState({ error: ipcMessage(err, "Couldn't reach your friends") });
  });
}

/** Opening Social: allowed to sign in to the server. False for a guest, or when it didn't work (said in a toast). */
export async function ensureSocial(): Promise<boolean> {
  if (!signedIn()) return false;
  const at = generation;
  try {
    const connection = await connect(true);
    if (connection === "offline") throw new Error("Couldn't sign in to Ritmo's server");
    if (connection === "reconnecting" && !social().ready) {
      await resync();
      if (at === generation && !social().ready) throw new Error(social().error ?? "");
    }
    return at === generation;
  } catch (err) {
    if (at === generation) {
      store.setState({ error: ipcMessage(err, "Couldn't reach your friends") });
      toast(err, "Couldn't reach your friends");
    }
    return false;
  }
}

/* ---------------- presence and heartbeat ---------------- */

let watchers = 0;
let presenceTimer = 0;
let presenceAsked: Promise<boolean> | null = null;

const presenceWanted = (): boolean => watchers > 0 && visibleActivity.getSnapshot() && social().connection !== "offline";

function readPresence(): Promise<boolean> {
  return (presenceAsked ??= inBackground(
    () => requireBridge().socialFriendsPresence(),
    (list) => ({ presence: Object.fromEntries(list.map((p) => [p.userId, p])) })
  ).finally(() => {
    presenceAsked = null;
  }));
}

function updatePresence(): void {
  if (!presenceWanted()) {
    window.clearInterval(presenceTimer);
    presenceTimer = 0;
  } else if (!presenceTimer) {
    presenceTimer = window.setInterval(() => void readPresence(), PRESENCE_EVERY_MS);
    void readPresence();
  }
}

/** Keeps friends' presence current until the returned function is called. */
export function watchPresence(): () => void {
  let watching = true;
  watchers++;
  updatePresence();
  return () => {
    if (!watching) return;
    watching = false;
    watchers--;
    updatePresence();
  };
}

let heartbeatTimer = 0;
let songTimer = 0;
let lastInput = Date.now();
let saidIdle = false;

function beat(): void {
  const { queue, index, playing } = usePlayer.getState();
  // Null for a song of this computer's.
  const track = playing && social().profile?.shareListening ? socialTrack(queue[index]) : null;
  saidIdle = !playing && Date.now() - lastInput >= IDLE_AFTER_MS;
  void inBackground(() => requireBridge().socialHeartbeat(true, track, saidIdle), () => ({}));
}

/** The person is there: friends hear at once that they're back. */
function touched(): void {
  lastInput = Date.now();
  if (saidIdle && heartbeatTimer) beat();
}

/** Also with the window hidden: listening in the background is still listening. */
function updateHeartbeat(): void {
  if (social().connection !== "connected" || !social().profile?.showOnline) {
    window.clearInterval(heartbeatTimer);
    window.clearTimeout(songTimer);
    heartbeatTimer = songTimer = 0;
  } else if (!heartbeatTimer) {
    heartbeatTimer = window.setInterval(beat, HEARTBEAT_EVERY_MS);
    beat();
  }
}

function songChanged(): void {
  lastInput = Date.now(); // also from the media keys, with the window untouched
  if (!heartbeatTimer) return;
  window.clearTimeout(songTimer);
  songTimer = window.setTimeout(beat, SONG_SETTLES_MS);
}

/* ---------------- chats ---------------- */

const conversationIn = (view: { name: string; param?: string }): string | null => (view.name === "social" && view.param) || null;

/** The chat that is open, on the Social page or in the desktop shell's friends panel, or null. */
export const activeConversationId = (): string | null => {
  const { view, dockChatId } = useUI.getState();
  return conversationIn(view) ?? (dockChatId && friendsShown() && isExpandedViewport() ? dockChatId : null);
};

/** The chat whose end is on screen (setThreadAtEnd). */
let atEndOf: string | null = null;
/** Per chat, the message the server was last told was read. */
const toldRead = new Map<string, string>();

const isReading = (conversationId: string): boolean =>
  atEndOf === conversationId && activeConversationId() === conversationId && visibleActivity.getSnapshot();

/** The open thread is scrolled to its end, or no longer (also when it closes). */
export function setThreadAtEnd(conversationId: string, atEnd: boolean): void {
  if (atEnd) atEndOf = conversationId;
  else if (atEndOf === conversationId) atEndOf = null;
  markReadIfReading();
}

function markReadIfReading(): void {
  if (atEndOf && isReading(atEndOf)) markRead(atEndOf);
}

/** Everything held of that chat has been read. */
export function markRead(conversationId: string): void {
  const items = social().threads[conversationId]?.items.filter((m) => !m.local) ?? [];
  const last = items[items.length - 1];
  if (!last) return;
  const me = myId();
  store.setState((s) =>
    applyRead(s, { kind: "read", conversationId, userId: me, lastReadAtMs: last.createdAtMs, lastReadMessageId: last.id }, me)
  );
  // Only what somebody else wrote is news to them.
  const theirs = items.reverse().find((m) => m.senderId !== me);
  if (!theirs || toldRead.get(conversationId) === theirs.id) return;
  toldRead.set(conversationId, theirs.id);
  const at = generation;
  void requireBridge()
    .socialMarkRead(conversationId, theirs.id)
    .catch(() => {
      // Said again the next time there is something to read, or on the next resync.
      if (at === generation && toldRead.get(conversationId) === theirs.id) toldRead.delete(conversationId);
    });
}

/** Hears "typing" in the open chat. A chat works without it. */
function watchTyping(conversationId: string | null): void {
  if (social().connection !== "offline") void requireBridge().socialWatchTyping(conversationId).catch(() => undefined);
}

let typingTimer = 0;
/** In that chat, or everywhere. */
function stopTyping(conversationId?: string): void {
  const typing = Object.fromEntries(Object.entries(social().typing).filter(([id]) => conversationId && id !== conversationId));
  if (!Object.keys(typing).length) {
    window.clearTimeout(typingTimer);
    typingTimer = 0;
  }
  store.setState({ typing });
}

/** Opens the chat with a friend, making it the first time. */
export async function openChat(friendId: string): Promise<void> {
  const conversationId = await chatWith(friendId, (err) => toast(err, "Couldn't open the chat"));
  if (conversationId) showChat(conversationId);
}

/** Shows a chat beside the page in the desktop shell; on the Social page when that is open, or there is no room beside. */
export function showChat(conversationId: string): void {
  const ui = useUI.getState();
  if (ui.view.name !== "social" && isExpandedViewport()) ui.setDockChatId(conversationId);
  // From one open chat to another is not a step of history.
  else (conversationIn(ui.view) ? ui.replaceView : ui.navigate)({ name: "social", param: conversationId });
}

/** Null when it can't be opened, or the account changed meanwhile. */
async function chatWith(friendId: string, failed: (err: unknown) => void): Promise<string | null> {
  const held = social().conversations.find((c) => c.peer.userId === friendId);
  if (held) return held.id;
  const at = generation;
  try {
    const made = await requireBridge().socialOpenDm(friendId);
    if (at !== generation) return null;
    readChats.stale();
    store.setState((s) => (s.conversations.some((c) => c.id === made.id) ? {} : { conversations: [made, ...s.conversations] }));
    return made.id;
  } catch (err) {
    if (at === generation) failed(err);
    return null;
  }
}

/** The newest messages of a chat. */
export async function loadThread(conversationId: string): Promise<void> {
  const ok = await readNewest(conversationId, (ask, take) => byHand(ask, "Couldn't load the chat", take));
  if (ok) markReadIfReading();
}

/** The messages before the first one held. */
export async function loadOlder(conversationId: string): Promise<void> {
  const oldest = (): ChatMessage | undefined => social().threads[conversationId]?.items.find((m) => !m.local);
  const thread = social().threads[conversationId];
  const before = oldest();
  if (!thread?.hasMore || thread.loadingOlder || !before) return;
  const loading = (loadingOlder: boolean) => (s: SocialState) => {
    const t = s.threads[conversationId];
    return t ? { threads: { ...s.threads, [conversationId]: { ...t, loadingOlder } } } : {};
  };
  store.setState(loading(true));
  const at = generation;
  await byHand(
    () => requireBridge().socialGetMessages(conversationId, before.id),
    "Couldn't load older messages",
    // Read again from the server meanwhile, the chat may start somewhere else now.
    (page, s) => (oldest()?.id === before.id ? mergePage(s, conversationId, page, true) : {})
  );
  if (at === generation) store.setState(loading(false));
}

/** Shows the message as being sent, and sends it. Its id is chosen here, so sending it again can't store it twice. */
async function deliver(message: ChatMessage): Promise<boolean> {
  const at = generation;
  store.setState((s) => upsertMessage(s, { ...message, local: "sending" }));
  try {
    const stored = await requireBridge().socialSendMessage({
      id: message.id,
      conversationId: message.conversationId,
      body: message.body,
      attachment: message.attachment,
      replyToId: message.replyTo?.id ?? null,
    });
    if (at !== generation) return false;
    store.setState((s) => upsertMessage(s, stored));
    return true;
  } catch (err) {
    if (at !== generation) return false;
    store.setState((s) => upsertMessage(s, { ...message, local: "failed" }));
    // The answer got lost, but the message itself already came back as an event.
    if (!heldMessage(message)?.local) return true;
    toast(err, "Couldn't send the message");
    if (ipcMessage(err, "") === CANT_MESSAGE) void readChats(); // the chat turns read-only
    return false;
  }
}

const heldMessage = (m: ChatMessage): ChatMessage | undefined => social().threads[m.conversationId]?.items.find((x) => x.id === m.id);

/** False when there's nothing to send, or it failed: it then stays in the chat as `failed`. */
export async function sendMessage(
  conversationId: string,
  input: { body?: string; attachment?: SocialAttachment; replyTo?: ChatMessage }
): Promise<boolean> {
  const body = cleanMessageBody(input.body ?? "") || null;
  const attachment = input.attachment ?? null;
  if (!body && !attachment) return false;
  const { replyTo } = input;
  const now = Date.now();
  return deliver({
    id: randomUuid(),
    conversationId,
    senderId: myId(),
    body,
    attachment,
    replyTo: replyTo ? { id: replyTo.id, senderId: replyTo.senderId, preview: messagePreview(replyTo) } : null,
    reactions: {},
    createdAtMs: now,
    updatedAtMs: now,
    editedAtMs: null,
    deletedAtMs: null,
  });
}

export async function retryMessage(message: ChatMessage): Promise<boolean> {
  const held = heldMessage(message);
  return held?.local === "failed" ? deliver(held) : false;
}

/** Gives up on a message that couldn't be sent. */
export function discardMessage(message: ChatMessage): void {
  if (heldMessage(message)?.local !== "failed") return;
  store.setState((s) => {
    const thread = s.threads[message.conversationId];
    return { threads: { ...s.threads, [message.conversationId]: { ...thread, items: thread.items.filter((m) => m.id !== message.id) } } };
  });
}

const takeMessage = (answer: ChatMessage, s: SocialState): Partial<SocialState> => upsertMessage(s, answer);

export async function editMessage(message: ChatMessage, body: string): Promise<boolean> {
  const text = cleanMessageBody(body);
  if (!text) return false;
  return byHand(() => requireBridge().socialEditMessage(message.id, text), "Couldn't edit the message", takeMessage);
}

export function deleteMessage(message: ChatMessage): Promise<boolean> {
  return byHand(() => requireBridge().socialDeleteMessage(message.id), "Couldn't delete the message", takeMessage);
}

export async function toggleReaction(message: ChatMessage, emoji: string): Promise<void> {
  await byHand(() => requireBridge().socialToggleReaction(message.id, emoji), "Couldn't react to the message", takeMessage);
}

/* ---------------- sharing ---------------- */

interface Share {
  attachment: Promise<SocialAttachment> | null;
  /** friend → the id of the one message they get */
  messageIds: Map<string, string>;
}
/** What was made for each draft, so pressing Send again makes nothing twice. New for every account. */
let shares = new WeakMap<ShareDraft, Share>();

/** Sends one message, note and attachment together, to each friend. A failure is said once, whatever it hit. */
export async function shareToFriends(friendIds: string[], draft: ShareDraft, note: string): Promise<{ sent: string[]; failed: string[] }> {
  const at = generation;
  const share: Share = shares.get(draft) ?? { attachment: null, messageIds: new Map() };
  shares.set(draft, share);
  const errors: unknown[] = [];
  const send = async (friendId: string, attachment: SocialAttachment): Promise<boolean> => {
    const conversationId = await chatWith(friendId, (err) => errors.push(err));
    if (!conversationId || at !== generation) return false;
    const id = share.messageIds.get(friendId) ?? randomUuid();
    share.messageIds.set(friendId, id);
    try {
      const stored = await requireBridge().socialSendMessage({ id, conversationId, body: note, attachment });
      if (at !== generation) return false;
      store.setState((s) => upsertMessage(s, stored));
      return true;
    } catch (err) {
      errors.push(err);
      return false;
    }
  };
  let results = friendIds.map(() => false);
  try {
    share.attachment ??=
      draft.kind === "attachment"
        ? Promise.resolve(draft.attachment)
        : requireBridge().socialCreateSharedPlaylist([...draft.label].slice(0, 100).join(""), draft.tracks);
    const attachment = await share.attachment;
    if (at === generation) results = await Promise.all(friendIds.map((id) => send(id, attachment)));
  } catch (err) {
    share.attachment = null; // made again the next time
    errors.push(err);
  }
  if (errors.length && at === generation) toast(errors[0], "Couldn't send it");
  return { sent: friendIds.filter((_, i) => results[i]), failed: friendIds.filter((_, i) => !results[i]) };
}

/* ---------------- Room invites ---------------- */

/** Invites a friend to the room this person is in. */
export function inviteFriend(friendId: string): Promise<boolean> {
  return byHand(() => requireBridge().socialInviteToRoom(friendId), "Couldn't invite them", takeMessage);
}

/** Only joins: the server uses the invite up, and it is what opens a locked room. */
export async function acceptRoomInvite(invite: RoomFriendInvite): Promise<void> {
  await joinRoom(invite.roomCode);
}

export async function declineRoomInvite(invite: RoomFriendInvite): Promise<void> {
  await byHand(
    () => requireBridge().socialDeclineRoomInvite(invite.inviteId),
    "Couldn't decline the invite",
    (_, s) => {
      readPeople.stale();
      return { roomInvites: s.roomInvites.filter((i) => i.inviteId !== invite.inviteId) };
    }
  );
}

let inviteTimer = 0;
/** Drops the invites past their time and those to the room this person is in, now and when the next one ends. */
function updateInvites(): void {
  window.clearTimeout(inviteTimer);
  inviteTimer = 0;
  const { roomInvites } = social();
  const here = useRoom.getState().view.state?.code;
  const live = roomInvites.filter((i) => i.expiresAtMs > Date.now() && i.roomCode !== here);
  // The store's listener brings this back here.
  if (live.length < roomInvites.length) store.setState({ roomInvites: live });
  else if (live.length) inviteTimer = window.setTimeout(updateInvites, Math.min(...live.map((i) => i.expiresAtMs)) - Date.now());
}

/* ---------------- friend links ---------------- */

/** A ritmo://friend/ link: opens Add friend with its text. A guest's waits in main until there is an account. */
export async function takeFriendLink(): Promise<void> {
  if (!signedIn()) {
    if (useSession.getState().mode === "guest") useUI.getState().toast("Sign in to add friends");
    return;
  }
  const at = generation;
  const query = await requireBridge().socialTakeFriendLink().catch(() => null);
  if (query && at === generation) useUI.getState().openAddFriend(query);
}

/* ---------------- what the server says ---------------- */

function received(e: SocialEvent): void {
  if (!signedIn()) return;
  switch (e.kind) {
    case "connection":
      connectionNews++;
      store.setState({ connection: e.state });
      if (e.state === "connected" || (e.state === "reconnecting" && !social().ready)) void resync();
      return;
    case "message": {
      const { conversationId, senderId } = e.message;
      const known = social().conversations.some((c) => c.id === conversationId);
      for (const page of loadingPages) if (page.conversationId === conversationId) page.said.push(e.message);
      store.setState((s) => applyMessageEvent(s, e, myId(), isReading(conversationId)));
      if (e.change === "new" && senderId !== myId()) {
        const from = social().friends.find((f) => f.userId === senderId);
        notify(from?.displayName ?? "New message", messagePreview(e.message), conversationId);
      }
      if (e.change === "new" && senderId !== myId()) stopTyping(conversationId);
      markReadIfReading();
      // A deleted one may have been unread.
      if (!known || e.change === "delete") void readChats();
      else readChats.stale();
      return;
    }
    case "read":
      store.setState((s) => applyRead(s, e, myId()));
      if (e.userId === myId() && social().conversations.some((c) => c.id === e.conversationId && c.unreadCount > 0)) void readChats();
      else readChats.stale();
      return;
    case "room_invite": {
      const { invite } = e;
      // A new invite from the same person to the same room takes the place of the one before.
      const others = social().roomInvites.filter((i) => i.roomCode !== invite.roomCode || i.inviter.userId !== invite.inviter.userId);
      store.setState({ roomInvites: [invite, ...others] });
      notify(invite.inviter.displayName, `Invites you to ${invite.roomTitle || "their Room"}`);
      readPeople.stale();
      return;
    }
    case "state_changed":
      void peopleChanged();
      return;
    case "presence_changed":
      // An answer already on its way may be from before this.
      if (presenceWanted()) void Promise.resolve(presenceAsked).then(readPresence);
      return;
    case "typing":
      store.setState((s) => ({ typing: { ...s.typing, [e.conversationId]: Date.now() + TYPING_LASTS_MS } }));
      window.clearTimeout(typingTimer);
      typingTimer = window.setTimeout(() => stopTyping(), TYPING_LASTS_MS);
  }
}

/** Nothing of the account is left, and no answer still on its way counts. */
function forget(): void {
  generation++;
  atEndOf = null;
  toldRead.clear();
  shares = new WeakMap();
  presenceAsked = null;
  window.clearTimeout(typingTimer);
  typingTimer = 0;
  store.setState(initialSocial);
}

/** Starts the page's side of friends and chat: once, at app start. */
export function listenForSocial(): () => void {
  if (!hasBridge()) return () => undefined;
  const bridge = requireBridge();
  let account = "";
  const followAccount = (): void => {
    const { mode, userId } = useSession.getState();
    const now = `${mode}:${userId}`;
    if (now === account) return;
    const leaving = account.startsWith("account:");
    account = now;
    forget();
    // The chat and the windows that were open are the previous account's.
    useUI.setState({ shareDraft: null, addFriend: null, dockChatId: null });
    if (activeConversationId()) useUI.getState().replaceView({ name: "social" });
    if (leaving) {
      const keep = (e: { view: View }): boolean => e.view.name !== "social" || !e.view.param;
      const { navPast, navFuture } = useUI.getState();
      useUI.setState({ navPast: navPast.filter(keep), navFuture: navFuture.filter(keep), dialog: null, contextMenu: null });
    }
    if (mode !== "account") return;
    resumeSocial();
    void takeFriendLink();
  };
  let open = activeConversationId();
  const followOpenChat = (): void => {
    // On the Social page the chat is the page's: only one is open at a time.
    if (useUI.getState().view.name === "social" && useUI.getState().dockChatId) useUI.setState({ dockChatId: null });
    const now = activeConversationId();
    if (now !== open) watchTyping((open = now));
  };
  const stops = [
    store.subscribe((s, prev) => {
      if (s.connection !== prev.connection) updatePresence();
      if (s.connection !== prev.connection || s.profile !== prev.profile) updateHeartbeat();
      if (s.roomInvites !== prev.roomInvites) updateInvites();
    }),
    useSession.subscribe(followAccount),
    usePlayer.subscribe((p, prev) => {
      if (p.playing !== prev.playing || p.queue[p.index]?.id !== prev.queue[prev.index]?.id) songChanged();
    }),
    useRoom.subscribe((r, prev) => {
      const code = r.view.state?.code;
      if (code === prev.view.state?.code) return;
      updateInvites();
      // Joining signed this account in to the server: friends can connect now, still without creating one.
      if (code && social().connection === "offline") resumeSocial();
    }),
    useUI.subscribe(followOpenChat),
    usePanelLayout.subscribe(followOpenChat),
    visibleActivity.subscribe(() => {
      updatePresence();
      markReadIfReading();
      if (visibleActivity.getSnapshot()) resumeSocial();
    }),
    bridge.onSocialEvent(received),
    bridge.onFriendLink(() => void takeFriendLink()),
    bridge.onNotificationClick((chat) => {
      if (chat && social().conversations.some((c) => c.id === chat)) showChat(chat);
      else if (isExpandedViewport()) useUI.getState().openFriends();
      else useUI.getState().navigate({ name: "social" });
    }),
    () => window.removeEventListener("online", resumeSocial),
    ...(["pointermove", "pointerdown", "keydown", "wheel"] as const).map((type) => {
      window.addEventListener(type, touched, { capture: true, passive: true });
      return () => window.removeEventListener(type, touched, { capture: true });
    }),
  ];
  window.addEventListener("online", resumeSocial);
  followAccount();
  return () => {
    forget(); // while the listeners are there: they stop the timers
    for (const stop of stops) stop();
  };
}
