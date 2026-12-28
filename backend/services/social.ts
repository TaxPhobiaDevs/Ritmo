/**
 * Friends and chat, the network side: the social_* functions of
 * supabase/migrations/0011-friends-and-chat.sql, and two private Realtime topics. "user:<id>" is
 * where the server tells this person what changed; "chat-live:<conversation>" carries "typing"
 * while a chat is open. The desktop sidecar and the phone's in-process backend both run it, so
 * nothing node-only may be imported here.
 *
 * A dropped "user:" channel comes back with backoff (1 s doubling to 30 s), and the page reads
 * everything again when it hears "connected". The typing channel isn't worth retrying: it is opened
 * again with the connection, or when a friendship changed. Both use the client's own socket, which
 * Rooms shares: only the channels made here are ever closed.
 *
 * Arguments are checked before they're sent, and everything the server or a friend sends is rebuilt
 * field by field before the page gets it.
 */
import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";
import { withTimeout } from "../runtime/iso";
import { normalizeRoomAvatarUrl } from "../../src/lib/avatar";
import { ROOM_CODE } from "../../src/lib/roomSync";
import {
  cleanMessageBody,
  friendQueryIn,
  handleProblem,
  isUuidText,
  normalizeHandle,
  parseAttachment,
  record,
  snapshotTracks,
  SOCIAL_EMOJIS,
  socialTrack,
} from "../../src/lib/socialValidation";
import type {
  ChatMessage,
  ConversationHead,
  ConversationSummary,
  FriendPresence,
  MessagePage,
  RoomFriendInvite,
  SharedPlaylistData,
  SocialAttachment,
  SocialBootstrap,
  SocialConnectionState,
  SocialEvent,
  SocialPerson,
  SocialProfile,
  SocialRelation,
  SocialUserLookup,
  Track,
} from "../../src/types";

const RPC_TIMEOUT_MS = 15_000;
const REALTIME_AUTH_TIMEOUT_MS = 4_000;
const GOODBYE_MS = 1_500;
const TYPING_EVERY_MS = 3_000;

const NOT_SET_UP = "Friends aren't set up on Ritmo's server yet.";
const GUEST = "Friends need an account: sign in first.";
const NO_ANSWER = "Ritmo's server didn't answer. Try again.";
const BAD_ANSWER = "Ritmo's server sent something unexpected. Try again.";
const ACCOUNT_CHANGED = "The account changed in the meantime.";

/** Who uses friends and chat here: the server client signed in for them, and their id on it. */
export interface SocialAccount {
  client: SupabaseClient;
  userId: string;
}
/** Null when nobody is signed in there. Only `create` allows a new sign-in to the server. */
export type SocialAccountResolver = (opts: { create: boolean }) => Promise<SocialAccount | null>;

let resolveAccount: SocialAccountResolver = async () => null;
let publish: (event: SocialEvent) => void = () => undefined;

let account: SocialAccount | null = null;
let signingIn: { create: boolean; found: Promise<SocialAccount | null> } | null = null;
/** Goes up when the account is forgotten: whatever was asked for before that no longer counts. */
let epoch = 0;

let connectionState: SocialConnectionState = "offline";
let channel: RealtimeChannel | null = null;
let listenGen = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryMs = 1000;
/** Signing in to the server for this was allowed once: retries may too, until the account is forgotten. */
let maySignIn = false;
/** The latest connect's attempt. */
let attempt: Promise<void> = Promise.resolve();

/** The chat to hear typing from, also while its channel is closed. */
let typingId: string | null = null;
let typingChannel: RealtimeChannel | null = null;
let typingJoined = false;
let typingGen = 0;
let typedAt = 0;

/** Done when every channel closed so far has left. */
let leaving: Promise<unknown> = Promise.resolve();

export function bindSocialAccount(resolve: SocialAccountResolver): void {
  resolveAccount = resolve;
}

export function onSocialEvent(send: (event: SocialEvent) => void): void {
  publish = send;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/* ---------------- account and calls ---------------- */

/** The account, asked for once and then kept until forgetAccount. Null for a guest. */
async function signedIn(create: boolean): Promise<SocialAccount | null> {
  if (account) return account;
  const at = epoch;
  if (!signingIn || (create && !signingIn.create)) {
    const mine = {
      create,
      found: withTimeout(resolveAccount({ create }), RPC_TIMEOUT_MS, "sign-in")
        .catch((err) => {
          if (/need an account/i.test(message(err))) return null;
          throw message(err) === "sign-in timed out" ? new Error(NO_ANSWER) : err;
        })
        .finally(() => {
          if (signingIn === mine) signingIn = null;
        }),
    };
    signingIn = mine;
  }
  const found = await signingIn.found;
  if (at !== epoch) throw new Error(ACCOUNT_CHANGED);
  account ??= found;
  return account;
}

/** One of the social functions. Its own errors read as they are ("You can't message this person"). */
async function rpc(fn: string, args?: Record<string, unknown>, timeoutMs = RPC_TIMEOUT_MS): Promise<unknown> {
  const at = epoch;
  const who = await signedIn(true);
  if (!who) throw new Error(GUEST);
  const { data, error } = await withTimeout(Promise.resolve(who.client.rpc(fn, args)), timeoutMs, fn).catch(() => {
    throw new Error(NO_ANSWER);
  });
  // An answer for an account that is gone must not show up under the next one.
  if (at !== epoch) throw new Error(ACCOUNT_CHANGED);
  if (!error) return data;
  // Postgres and PostgREST give a code; without one it's a failed connection or a proxy's error page.
  if (!error.code) throw new Error(NO_ANSWER);
  // The migration isn't on the server yet: PostgREST can't find the function.
  if (/schema cache|could not find the function|does not exist/i.test(error.message)) throw new Error(NOT_SET_UP);
  throw new Error(error.message);
}

/* ---------------- what comes in ---------------- */

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const id = (v: unknown): string | null => (isUuidText(v) ? v : null);
const roomCode = (v: unknown): string | null => (typeof v === "string" && ROOM_CODE.test(v) ? v : null);

/** An answer that must be there. */
function need<T>(v: T | null): T {
  if (v === null) throw new Error(BAD_ANSWER);
  return v;
}

/** The items that read well. No list at all is an error: taken for an empty one, it would clear the page. */
const list = <T extends object>(raw: unknown, read: (item: unknown) => T | null): T[] =>
  need(Array.isArray(raw) ? raw : null).flatMap((item) => read(item) ?? []);

function person(raw: unknown): SocialPerson | null {
  const o = record(raw);
  if (!o || !isUuidText(o.userId)) return null;
  return {
    userId: o.userId,
    displayName: str(o.displayName) ?? "Someone",
    handle: str(o.handle),
    avatarUrl: normalizeRoomAvatarUrl(o.avatarUrl),
  };
}

function profile(raw: unknown): SocialProfile | null {
  const o = record(raw);
  const who = person(raw);
  const friendCode = str(o?.friendCode);
  if (!o || !who || !friendCode) return null;
  return {
    ...who,
    friendCode,
    suggestedHandle: str(o.suggestedHandle),
    showOnline: o.showOnline === true,
    shareListening: o.shareListening === true,
    allowRoomInvites: o.allowRoomInvites === true,
  };
}

const RELATIONS: readonly SocialRelation[] = ["none", "friends", "pending_in", "pending_out", "self"];
const relation = (raw: unknown): SocialRelation | null => RELATIONS.find((r) => r === record(raw)?.relation) ?? null;

function chatMessage(raw: unknown): ChatMessage | null {
  const o = record(raw);
  const createdAtMs = num(o?.createdAtMs);
  const updatedAtMs = num(o?.updatedAtMs);
  if (!o || !isUuidText(o.id) || !isUuidText(o.conversationId) || !isUuidText(o.senderId)) return null;
  if (createdAtMs === null || updatedAtMs === null) return null;
  const quote = record(o.replyTo);
  const given = record(o.reactions);
  const reactions: Record<string, string[]> = {};
  for (const emoji of SOCIAL_EMOJIS) {
    const users = given?.[emoji];
    if (Array.isArray(users)) reactions[emoji] = users.filter(isUuidText);
  }
  return {
    id: o.id,
    conversationId: o.conversationId,
    senderId: o.senderId,
    body: str(o.body),
    attachment: parseAttachment(o.attachment),
    replyTo:
      quote && isUuidText(quote.id) && isUuidText(quote.senderId)
        ? { id: quote.id, senderId: quote.senderId, preview: str(quote.preview) ?? "" }
        : null,
    reactions,
    createdAtMs,
    updatedAtMs,
    editedAtMs: num(o.editedAtMs),
    deletedAtMs: num(o.deletedAtMs),
  };
}

function conversationHead(raw: unknown): ConversationHead | null {
  const o = record(raw);
  if (!o || !isUuidText(o.id)) return null;
  return {
    id: o.id,
    lastMessageId: id(o.lastMessageId),
    lastMessagePreview: str(o.lastMessagePreview),
    lastMessageAtMs: num(o.lastMessageAtMs),
    lastMessageSenderId: id(o.lastMessageSenderId),
  };
}

function conversation(raw: unknown): ConversationSummary | null {
  const o = record(raw);
  const head = conversationHead(raw);
  const peer = person(o?.peer);
  if (!o || !head || !peer || o.kind !== "dm") return null;
  return {
    ...head,
    kind: "dm",
    peer,
    canMessage: o.canMessage === true,
    unreadCount: num(o.unreadCount) ?? 0,
    peerLastReadAtMs: num(o.peerLastReadAtMs),
  };
}

function roomInvite(raw: unknown): RoomFriendInvite | null {
  const o = record(raw);
  const inviter = person(o?.inviter);
  const code = roomCode(o?.roomCode);
  const expiresAtMs = num(o?.expiresAtMs);
  if (!o || !isUuidText(o.inviteId) || !inviter || !code || expiresAtMs === null) return null;
  return { inviteId: o.inviteId, inviter, roomCode: code, roomTitle: str(o.roomTitle), locked: o.locked === true, expiresAtMs };
}

const STATUSES: readonly FriendPresence["status"][] = ["offline", "online", "listening", "in_room"];

function presence(raw: unknown): FriendPresence | null {
  const o = record(raw);
  const status = STATUSES.find((s) => s === o?.status);
  if (!o || !isUuidText(o.userId) || !status) return null;
  return {
    userId: o.userId,
    status,
    idle: o.idle === true,
    track: socialTrack(o.track),
    roomCode: roomCode(o.roomCode),
    roomTitle: str(o.roomTitle),
    updatedAtMs: num(o.updatedAtMs) ?? 0,
  };
}

type SnapshotCard = Extract<SocialAttachment, { kind: "playlist_snapshot" }>;

function snapshotCard(raw: unknown): SnapshotCard | null {
  const card = parseAttachment({ ...record(raw), kind: "playlist_snapshot" });
  return card?.kind === "playlist_snapshot" ? card : null;
}

const CHANGES = ["new", "edit", "delete", "reaction"] as const;

/** What the server sends on "user:<id>", by the name it is sent under. Null: malformed. */
const EVENTS: Record<string, (payload: unknown) => SocialEvent | null> = {
  message: (payload) => {
    const o = record(payload);
    const change = CHANGES.find((c) => c === o?.change);
    const msg = chatMessage(o?.message);
    const head = conversationHead(o?.conversation);
    return change && msg && head ? { kind: "message", change, message: msg, conversation: head } : null;
  },
  read: (payload) => {
    const o = record(payload);
    const lastReadAtMs = num(o?.lastReadAtMs);
    if (!o || !isUuidText(o.conversationId) || !isUuidText(o.userId) || !isUuidText(o.lastReadMessageId) || lastReadAtMs === null) return null;
    return { kind: "read", conversationId: o.conversationId, userId: o.userId, lastReadAtMs, lastReadMessageId: o.lastReadMessageId };
  },
  room_invite: (payload) => {
    const invite = roomInvite(record(payload)?.invite);
    return invite && { kind: "room_invite", invite };
  },
  state_changed: () => ({ kind: "state_changed" }),
  presence_changed: () => ({ kind: "presence_changed" }),
};

/* ---------------- connection ---------------- */

function setState(next: SocialConnectionState): void {
  if (next === connectionState) return;
  connectionState = next;
  publish({ kind: "connection", state: next });
}

/**
 * Closes a channel made here, once it's no longer the current one: the client says CLOSED before
 * this returns, and that must not count as a drop. Until it has left, the client gives the old
 * channel back for its topic, so nothing is opened before `leaving` is done.
 */
function leave(client: SupabaseClient, ch: RealtimeChannel): void {
  leaving = Promise.all([leaving, client.removeChannel(ch).catch(() => undefined)]);
}

function stopRetry(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

/** Opens "user:<id>", or arranges for another try. Never rejects. */
async function listen(): Promise<void> {
  const gen = ++listenGen;
  try {
    const who = await signedIn(maySignIn);
    if (gen !== listenGen) return;
    if (!who) {
      setState("offline");
      return;
    }
    if (connectionState === "offline") setState("connecting");
    await leaving;
    // Private channels authorize with the signed-in user's token (the realtime.messages policies).
    await withTimeout(who.client.realtime.setAuth(), REALTIME_AUTH_TIMEOUT_MS, "realtime.setAuth");
    if (gen !== listenGen) return;
    const ch = who.client.channel(`user:${who.userId}`, { config: { private: true } });
    for (const [name, read] of Object.entries(EVENTS)) {
      ch.on("broadcast", { event: name }, (msg) => {
        if (channel !== ch) return;
        const event = read(msg.payload);
        if (!event) return;
        publish(event);
        // Unfriended or blocked, the server refuses a new join but keeps the old one: join again.
        if (event.kind === "state_changed") void openTyping();
      });
    }
    channel = ch;
    ch.subscribe((status) => {
      if (channel !== ch) return; // an old channel closing
      if (status === "SUBSCRIBED") {
        retryMs = 1000;
        setState("connected");
        if (!typingChannel) void openTyping();
      } else {
        // Closed for good, or the client would also retry it on its own.
        channel = null;
        leave(who.client, ch);
        reconnect();
      }
    });
  } catch (err) {
    if (gen !== listenGen) return;
    console.warn("[ritmo] social channel:", message(err));
    reconnect();
  }
}

function reconnect(): void {
  setState("reconnecting");
  stopRetry();
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void listen();
  }, retryMs);
  retryMs = Math.min(retryMs * 2, 30_000);
}

/**
 * Starts live updates, or tries again at once when they're waiting to. Unless `create`
 * was true at some point, nobody is signed in to the server for it: without a saved sign-in this
 * answers "offline".
 */
export async function connect(create: boolean): Promise<SocialConnectionState> {
  maySignIn ||= create;
  if (!channel) {
    stopRetry();
    retryMs = 1000;
    attempt = listen();
    // Overtaken by another connect: that one's result is the current state.
    for (let mine; mine !== attempt; ) await (mine = attempt);
  }
  return connectionState;
}

/** The account changed (sign-in, sign-out, a move to Drive): nothing of it is left here. */
export function forgetAccount(): void {
  epoch++;
  listenGen++;
  typingGen++;
  stopRetry();
  retryMs = 1000;
  const ch = channel;
  channel = null;
  if (account && ch) leave(account.client, ch);
  closeTyping();
  typingId = null;
  typedAt = 0;
  account = null;
  signingIn = null;
  maySignIn = false;
  setState("offline");
}

/** Ritmo is closing, or signing out: friends see this person go offline, if the server answers in time. */
export async function shutdown(): Promise<void> {
  const at = epoch;
  if (account) await rpc("social_heartbeat", { p_online: false, p_track: null }, GOODBYE_MS).catch(() => undefined);
  if (at === epoch) forgetAccount(); // or the next account is already here
}

/* ---------------- typing ---------------- */

function closeTyping(): void {
  const ch = typingChannel;
  typingChannel = null;
  typingJoined = false;
  if (account && ch) leave(account.client, ch);
}

/** (Re)opens the typing channel of the chat being watched. Never rejects: a chat works without it. */
async function openTyping(): Promise<void> {
  const gen = ++typingGen;
  closeTyping();
  const chat = typingId;
  if (!chat) return;
  try {
    const who = await signedIn(true);
    if (!who) return;
    await leaving;
    await withTimeout(who.client.realtime.setAuth(), REALTIME_AUTH_TIMEOUT_MS, "realtime.setAuth");
    if (gen !== typingGen) return;
    const ch = who.client.channel(`chat-live:${chat}`, { config: { private: true, broadcast: { self: false } } });
    ch.on("broadcast", { event: "typing" }, (msg) => {
      const userId = record(msg.payload)?.userId;
      if (typingChannel !== ch || !isUuidText(userId) || userId === who.userId) return;
      publish({ kind: "typing", conversationId: chat, userId });
    });
    typingChannel = ch;
    ch.subscribe((status) => {
      if (typingChannel !== ch) return;
      typingJoined = status === "SUBSCRIBED";
      if (typingJoined) return;
      typingChannel = null;
      leave(who.client, ch);
    });
  } catch (err) {
    if (gen === typingGen) console.warn("[ritmo] typing channel:", message(err));
  }
}

/** The chat that is open on the page (null: none). */
export async function watchTyping(conversationId: string | null): Promise<void> {
  const next = conversationId === null ? null : uuid(conversationId);
  if (next === typingId && typingChannel) return;
  typingId = next;
  await openTyping();
}

export function sendTyping(): void {
  // Before the channel is joined, the client would send it over HTTP instead.
  if (!account || !typingChannel || !typingJoined || Date.now() - typedAt < TYPING_EVERY_MS) return;
  typedAt = Date.now();
  void typingChannel.send({ type: "broadcast", event: "typing", payload: { userId: account.userId } }).catch(() => undefined);
}

/* ---------------- what the page asks for ---------------- */

function uuid(v: unknown): string {
  if (!isUuidText(v)) throw new Error("That isn't a valid id.");
  return v;
}

const EMPTY_MESSAGE = "A message is 1 to 1000 characters";
const NOT_SHAREABLE = "That can't be shared";

const bodyText = (v: unknown): string | null => (typeof v === "string" && cleanMessageBody(v)) || null;
const flag = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);

export async function bootstrap(): Promise<SocialBootstrap> {
  const o = need(record(await rpc("social_bootstrap")));
  const request = (raw: unknown) => {
    const who = person(raw);
    return who && { ...who, createdAtMs: num(record(raw)?.createdAtMs) ?? 0 };
  };
  return {
    profile: need(profile(o.profile)),
    friends: list(o.friends, (raw) => {
      const who = person(raw);
      return who && { ...who, sinceMs: num(record(raw)?.sinceMs) ?? 0 };
    }),
    incoming: list(o.incoming, request),
    outgoing: list(o.outgoing, request),
    blocked: list(o.blocked, person),
    roomInvites: list(o.roomInvites, roomInvite),
  };
}

/** What isn't in the patch stays as it is; an empty handle clears it. */
export async function updateProfile(patch: {
  handle?: string;
  showOnline?: boolean;
  shareListening?: boolean;
  allowRoomInvites?: boolean;
}): Promise<SocialProfile> {
  if (!record(patch)) throw new Error("Nothing to change.");
  const handle = str(patch.handle);
  const problem = handle?.trim() ? handleProblem(handle) : null;
  if (problem) throw new Error(problem);
  return need(
    profile(
      await rpc("social_update_profile", {
        p_handle: handle === null ? null : normalizeHandle(handle),
        p_show_online: flag(patch.showOnline),
        p_share_listening: flag(patch.shareListening),
        p_allow_room_invites: flag(patch.allowRoomInvites),
      })
    )
  );
}

/** Finds one person by friend code, @handle or friend link; null when there's no such person. */
export async function lookupUser(query: string): Promise<SocialUserLookup | null> {
  if (typeof query !== "string") throw new Error("That isn't a friend code or handle.");
  const text = friendQueryIn(query);
  const raw = text && (await rpc("social_lookup_user", { p_query: text }));
  if (!raw) return null;
  return { ...need(person(raw)), relation: need(relation(raw)) };
}

export async function sendFriendRequest(userId: string): Promise<{ relation: SocialRelation }> {
  return { relation: need(relation(await rpc("social_send_friend_request", { p_target: uuid(userId) }))) };
}

export async function respondFriendRequest(userId: string, accept: boolean): Promise<void> {
  await rpc("social_respond_friend_request", { p_requester: uuid(userId), p_accept: accept === true });
}

export async function removeFriend(userId: string): Promise<void> {
  await rpc("social_remove_friend", { p_other: uuid(userId) });
}

export async function blockUser(userId: string): Promise<void> {
  await rpc("social_block_user", { p_target: uuid(userId) });
}

export async function unblockUser(userId: string): Promise<void> {
  await rpc("social_unblock_user", { p_target: uuid(userId) });
}

/** "I'm here, and this is playing" (a song of this computer's is left out). Nothing without an account in use. */
export async function heartbeat(online: boolean, track: Track | null, idle = false): Promise<void> {
  if (!account) return;
  await rpc("social_heartbeat", {
    p_online: online === true,
    p_track: online === true ? socialTrack(track) : null,
    // Left out unless true: a server without 0013 doesn't know it.
    ...(idle ? { p_idle: true } : {}),
  });
}

export async function friendsPresence(): Promise<FriendPresence[]> {
  return account ? list(await rpc("social_friends_presence"), presence) : [];
}

export async function openDm(friendId: string): Promise<ConversationSummary> {
  return need(conversation(await rpc("social_open_dm", { p_friend: uuid(friendId) })));
}

export async function listConversations(): Promise<ConversationSummary[]> {
  return list(await rpc("social_list_conversations"), conversation);
}

export async function getMessages(conversationId: string, beforeId?: string | null): Promise<MessagePage> {
  const args = { p_conversation: uuid(conversationId), p_before_id: beforeId == null ? null : uuid(beforeId) };
  const page = need(record(await rpc("social_get_messages", args)));
  return { messages: list(page.messages, chatMessage), hasMore: page.hasMore === true };
}

/** Sending the same id again (the answer got lost) gives back the message already stored. */
export async function sendMessage(input: {
  id: string;
  conversationId: string;
  body?: string | null;
  attachment?: SocialAttachment | null;
  replyToId?: string | null;
}): Promise<ChatMessage> {
  if (!record(input)) throw new Error(EMPTY_MESSAGE);
  const attachment = input.attachment == null ? null : parseAttachment(input.attachment);
  if (input.attachment != null && !attachment) throw new Error(NOT_SHAREABLE);
  const body = bodyText(input.body);
  if (!body && !attachment) throw new Error(EMPTY_MESSAGE);
  const args = {
    p_message_id: uuid(input.id),
    p_conversation: uuid(input.conversationId),
    p_body: body,
    p_attachment: attachment,
    p_reply_to: input.replyToId == null ? null : uuid(input.replyToId),
  };
  return need(chatMessage(await rpc("social_send_message", args)));
}

export async function editMessage(messageId: string, body: string): Promise<ChatMessage> {
  const text = bodyText(body);
  if (!text) throw new Error(EMPTY_MESSAGE);
  return need(chatMessage(await rpc("social_edit_message", { p_message_id: uuid(messageId), p_body: text })));
}

export async function deleteMessage(messageId: string): Promise<ChatMessage> {
  return need(chatMessage(await rpc("social_delete_message", { p_message_id: uuid(messageId) })));
}

export async function toggleReaction(messageId: string, emoji: string): Promise<ChatMessage> {
  if (!SOCIAL_EMOJIS.some((e) => e === emoji)) throw new Error("Not a reaction");
  return need(chatMessage(await rpc("social_toggle_reaction", { p_message_id: uuid(messageId), p_emoji: emoji })));
}

export async function markRead(conversationId: string, messageId: string): Promise<void> {
  await rpc("social_mark_read", { p_conversation: uuid(conversationId), p_message_id: uuid(messageId) });
}

/** Stores a copy of a playlist, without this computer's own songs, and gives back its card to send. */
export async function createSharedPlaylist(name: string, tracks: Track[]): Promise<SnapshotCard> {
  const title = bodyText(name);
  if (!title || [...title].length > 100) throw new Error("A playlist name is 1 to 100 characters");
  const songs = snapshotTracks(Array.isArray(tracks) ? tracks.filter(record) : []).tracks;
  if (songs.length === 0) throw new Error(NOT_SHAREABLE);
  return need(snapshotCard(await rpc("social_create_shared_playlist", { p_name: title, p_tracks: songs })));
}

/** Null when it isn't there, or isn't for this person. */
export async function getSharedPlaylist(shareId: string): Promise<SharedPlaylistData | null> {
  const raw = await rpc("social_get_shared_playlist", { p_share_id: uuid(shareId) });
  if (!raw) return null;
  const { kind: _, ...card } = need(snapshotCard(raw));
  return { ...card, tracks: list(record(raw)?.tracks, socialTrack) };
}

export async function inviteToRoom(friendId: string): Promise<ChatMessage> {
  return need(chatMessage(await rpc("social_invite_to_room", { p_friend: uuid(friendId) })));
}

export async function declineRoomInvite(inviteId: string): Promise<void> {
  await rpc("social_decline_room_invite", { p_invite_id: uuid(inviteId) });
}
