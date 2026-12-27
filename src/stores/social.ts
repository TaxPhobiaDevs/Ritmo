/**
 * Friends and chat as the server last told them (lib/social keeps this current), and the rules for
 * taking in what arrives. All of it can be read again from the server at any time; only messages
 * still being sent (`local`) exist here alone.
 */
import { create } from "zustand";
import type {
  ChatMessage,
  ConversationSummary,
  FriendEntry,
  FriendPresence,
  FriendRequest,
  MessagePage,
  RoomFriendInvite,
  SocialAttachment,
  SocialConnectionState,
  SocialEvent,
  SocialPerson,
  SocialProfile,
} from "../types";

export interface ThreadState {
  /** Oldest first; the ones still being sent, or that couldn't be, come last. */
  items: ChatMessage[];
  hasMore: boolean;
  loadingOlder: boolean;
}

export interface SocialState {
  /** The people and the chats were read at least once. */
  ready: boolean;
  connection: SocialConnectionState;
  /** Why the last thing done in the background failed. */
  error: string | null;
  profile: SocialProfile | null;
  friends: FriendEntry[];
  incoming: FriendRequest[];
  outgoing: FriendRequest[];
  blocked: SocialPerson[];
  roomInvites: RoomFriendInvite[];
  presence: Record<string, FriendPresence>;
  conversations: ConversationSummary[];
  threads: Record<string, ThreadState>;
  /** conversationId → when it ends */
  typing: Record<string, number>;
}

export const initialSocial: SocialState = {
  ready: false,
  connection: "offline",
  error: null,
  profile: null,
  friends: [],
  incoming: [],
  outgoing: [],
  blocked: [],
  roomInvites: [],
  presence: {},
  conversations: [],
  threads: {},
  typing: {},
};

export const useSocial = create<SocialState>(() => initialSocial);

const SHARED: Record<SocialAttachment["kind"], string> = {
  track: "Shared a song",
  album: "Shared an album",
  artist: "Shared an artist",
  yt_playlist: "Shared a playlist",
  playlist_snapshot: "Shared a playlist",
  podcast: "Shared a podcast",
  room_invite: "Room invite",
  replay_snapshot: "Shared a Replay",
};

/** A message in one line, as the server writes it (social_message_preview). */
export function messagePreview(m: ChatMessage): string {
  if (m.deletedAtMs !== null) return "Message deleted";
  if (m.body !== null) return [...m.body.replace(/\n/g, " ")].slice(0, 120).join("");
  return m.attachment ? SHARED[m.attachment.kind] : "";
}

/** In order, with every quote saying what the quoted message says now (`changed`: one that may not be listed). */
function arrange(items: ChatMessage[], changed?: ChatMessage): ChatMessage[] {
  const byId = new Map(items.map((m) => [m.id, m]));
  if (changed) byId.set(changed.id, changed);
  return items
    .map((m) => {
      const quoted = m.replyTo && byId.get(m.replyTo.id);
      const preview = quoted && messagePreview(quoted);
      return m.replyTo && preview && preview !== m.replyTo.preview ? { ...m, replyTo: { ...m.replyTo, preview } } : m;
    })
    .sort((a, b) => Number(!!a.local) - Number(!!b.local) || a.createdAtMs - b.createdAtMs);
}

/** Puts a message in its loaded chat: a new row, or a newer version of the one there. */
export function upsertMessage(s: SocialState, m: ChatMessage): Partial<SocialState> {
  const thread = s.threads[m.conversationId];
  const held = thread?.items.find((x) => x.id === m.id);
  // Once the server's version is here, nothing local or older replaces it.
  if (held && !held.local && (m.local || m.updatedAtMs <= held.updatedAtMs)) return {};
  const out: Partial<SocialState> = {};
  if (thread || m.local) {
    const { items, hasMore, loadingOlder } = thread ?? { items: [], hasMore: true, loadingOlder: false };
    const oldest = items.find((x) => !x.local);
    // An old message that isn't loaded stays out: a hole would follow it.
    const fits = m.local || !hasMore || !oldest || m.createdAtMs > oldest.createdAtMs;
    const next = held ? items.map((x) => (x === held ? m : x)) : fits ? [...items, m] : items;
    out.threads = { ...s.threads, [m.conversationId]: { items: arrange(next, m), hasMore, loadingOlder } };
  }
  const preview = m.local ? "" : messagePreview(m);
  if (preview && s.conversations.some((c) => c.lastMessageId === m.id && c.lastMessagePreview !== preview)) {
    out.conversations = s.conversations.map((c) => (c.lastMessageId === m.id ? { ...c, lastMessagePreview: preview } : c));
  }
  return out;
}

/** Takes in a page: the newest messages of a chat, or (`older`) those before the first one held. */
export function mergePage(s: SocialState, conversationId: string, page: MessagePage, older: boolean): Partial<SocialState> {
  const thread = s.threads[conversationId];
  if (older && !thread) return {};
  const had = thread?.items ?? [];
  const byId = new Map(had.map((m) => [m.id, m]));
  const fresh = page.messages.map((m) => {
    const held = byId.get(m.id);
    return held && !held.local && held.updatedAtMs > m.updatedAtMs ? held : m;
  });
  const inPage = new Set(page.messages.map((m) => m.id));
  const first = page.messages[0];
  const last = page.messages[page.messages.length - 1];
  // Earlier ones stay only if the page starts at one of them. If it doesn't, some in between may be missing.
  const reaches = !!first && had.some((m) => m.id === first.id && !m.local);
  const kept = had.filter(
    (m) =>
      !inPage.has(m.id) &&
      (older || m.local || !last || m.createdAtMs > last.createdAtMs || (reaches && m.createdAtMs < first.createdAtMs))
  );
  const items = arrange([...fresh, ...kept]);
  const hasMore = thread && !older && first && items[0].id !== first.id ? thread.hasMore : page.hasMore;
  return {
    threads: { ...s.threads, [conversationId]: { items, hasMore, loadingOlder: older ? false : (thread?.loadingOlder ?? false) } },
  };
}

/** `reading`: the person is looking at the end of that chat right now. */
export function applyMessageEvent(
  s: SocialState,
  e: Extract<SocialEvent, { kind: "message" }>,
  me: string,
  reading: boolean
): Partial<SocialState> {
  const out = upsertMessage(s, e.message);
  const conversations = out.conversations ?? s.conversations;
  const held = conversations.find((c) => c.id === e.message.conversationId);
  if (!held) return out;
  const heldAt = held.lastMessageAtMs ?? 0;
  const at = e.conversation.lastMessageAtMs ?? 0;
  let next = held;
  if (at >= heldAt) {
    // The row held may be newer than this event.
    const row = (out.threads ?? s.threads)[held.id]?.items.find((m) => m.id === e.conversation.lastMessageId && !m.local);
    next = { ...held, ...e.conversation, lastMessagePreview: (row && messagePreview(row)) || e.conversation.lastMessagePreview };
  }
  // Every message is later than the one before it: one that isn't was counted already.
  if (e.change === "new" && !reading && e.message.senderId !== me && e.message.createdAtMs > heldAt) {
    next = { ...next, unreadCount: next.unreadCount + 1 };
  }
  out.conversations =
    at > heldAt ? [next, ...conversations.filter((c) => c !== held)] : conversations.map((c) => (c === held ? next : c));
  return out;
}

/** Somebody read a chat: this person on another device, or the other one. */
export function applyRead(s: SocialState, e: Extract<SocialEvent, { kind: "read" }>, me: string): Partial<SocialState> {
  const held = s.conversations.find((c) => c.id === e.conversationId);
  if (!held) return {};
  const mine = e.userId === me;
  // Read only in part, how many are left is for the server to say (lib/social asks).
  if (mine && (held.unreadCount === 0 || e.lastReadAtMs < (held.lastMessageAtMs ?? 0))) return {};
  if (!mine && e.lastReadAtMs <= (held.peerLastReadAtMs ?? 0)) return {};
  const next = mine ? { ...held, unreadCount: 0 } : { ...held, peerLastReadAtMs: e.lastReadAtMs };
  return { conversations: s.conversations.map((c) => (c === held ? next : c)) };
}

export const unreadMessages = (s: SocialState): number => s.conversations.reduce((n, c) => n + c.unreadCount, 0);

/** Unread messages and friend requests to answer. */
export const socialBadge = (s: SocialState): number => unreadMessages(s) + s.incoming.length;
