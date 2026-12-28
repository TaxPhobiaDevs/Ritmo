/** THROWAWAY: fake friends, chats and a song on, for comparing layouts in the browser preview. */
import type { RitmoApi } from "../shared/api";
import type { ChatMessage, ConversationSummary, FriendPresence, Track } from "../types";

const song = (id: string, title: string, artist: string, duration: number): Track => ({
  id, title, artist, duration, thumb: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
});
const SONGS = [
  song("Kr4EQDVETuA", "Billie Jean", "Michael Jackson", 294),
  song("dX3k_QDnzHE", "Midnight City", "M83", 244),
  song("4NRXx6U8ABQ", "Blinding Lights", "The Weeknd", 200),
  song("mrZRURcb1cM", "Dreams", "Fleetwood Mac", 257),
  song("a5uQMwRMHcs", "Instant Crush", "Daft Punk", 337),
];
SONGS[0].thumb = "https://yt3.googleusercontent.com/URvHCfI2iyGAlAwqqBFeaFhU9DeKk_iuX40OIIIj8Zp0wIT3BVsJ2JRMwLLbUB9EZS7t7oDlMrI2S3OvGA=w544-h544-l90-rj";
SONGS[0].artistId = "UCoIOOL7QKuBhQHVKL8y7BEQ";

const now = Date.now();
const person = (n: number, displayName: string, handle: string) => ({ userId: `u${n}`, displayName, handle, avatarUrl: null, sinceMs: now });
const friends = [
  person(1, "Giulia", "giulia"), person(2, "Marco", "marcobeats"), person(3, "Sofia", "sofi"),
  person(4, "Luca", "luca"), person(5, "Chiara", "chiara"), person(6, "Tommaso", "tommi"),
  person(7, "Elena", "elena"), person(8, "Davide", "dade"),
];
const at = (n: number, status: FriendPresence["status"], track: Track | null = null, room: string | null = null): FriendPresence => ({
  userId: `u${n}`, status, track, roomCode: room ? "PREVIEW" : null, roomTitle: room, updatedAtMs: now,
});
const presence = [
  at(1, "listening", SONGS[1]), at(2, "in_room", SONGS[2], "Friday night"), at(3, "listening", SONGS[3]),
  at(4, "listening", SONGS[4]), at(5, "online"), at(6, "online"), at(7, "offline"), at(8, "offline"),
];
const chat = (n: number, text: string, minutes: number, unread: number): ConversationSummary => ({
  id: `c${n}`, kind: "dm", peer: friends[n - 1], canMessage: true, unreadCount: unread, peerLastReadAtMs: now,
  lastMessageId: `c${n}-3`, lastMessagePreview: text, lastMessageAtMs: now - minutes * 60_000, lastMessageSenderId: `u${n}`,
});
const conversations = [
  chat(1, "this one is going in the playlist", 3, 2), chat(2, "come to the room!", 18, 1), chat(3, "ok, tomorrow then", 300, 0),
];
const messages = (id: string): ChatMessage[] => {
  const last = conversations.find((c) => c.id === id)!;
  const line = (n: number, senderId: string, body: string, minutes: number): ChatMessage => ({
    id: `${id}-${n}`, conversationId: id, senderId, body, attachment: null, replyTo: null, reactions: {},
    createdAtMs: last.lastMessageAtMs! - minutes * 60_000, updatedAtMs: now, editedAtMs: null, deletedAtMs: null,
  });
  return [line(1, last.peer.userId, "what are you listening to?", 6), line(2, "me", "Billie Jean, again", 4), line(3, last.peer.userId, last.lastMessagePreview!, 0)];
};

export function mockSocial(api: RitmoApi): void {
  const mode = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("social") : null;
  const isGuest = mode === "guest";
  const isNew = mode === "new";
  const isEmpty = mode === "empty";
  const isError = mode === "error";

  Object.assign(api, {
    authGetSession: async () =>
      isGuest
        ? { mode: "guest", kind: null, userId: null, email: null, username: null, displayName: "Guest", freshInstall: false }
        : { mode: "account", kind: "drive", userId: "me", email: null, username: null, displayName: "Preview", freshInstall: false },
    socialConnect: async (create: boolean) => {
      if (isError) throw new Error("Couldn't reach Ritmo's server");
      if (isNew && !create) return "offline";
      return "connected";
    },
    socialBootstrap: async () => ({
      profile: { ...person(0, "Preview", "preview"), userId: "me", friendCode: "PREVIEW1", suggestedHandle: null, showOnline: true, shareListening: true, allowRoomInvites: true },
      friends: isEmpty ? [] : friends,
      incoming: isEmpty ? [] : [{ ...person(9, "Nina", "nina"), createdAtMs: now }],
      outgoing: [],
      blocked: [],
      roomInvites: [],
    }),
    socialFriendsPresence: async () => (isEmpty ? [] : presence),
    socialListConversations: async () => (isEmpty ? [] : conversations),
    socialOpenDm: async (id: string) => conversations.find((c) => c.peer.userId === id) ?? conversations[0],
    socialGetMessages: async (id: string) => ({ messages: messages(id), hasMore: false }),
  } as Partial<RitmoApi>);
  if (typeof window !== "undefined" && new URLSearchParams(window.location.search).has("room")) {
    const member = (n: number, name: string) => ({ userId: n ? `u${n}` : "me", name, lastSeenMs: now, perms: 15 });
    const view = {
      state: {
        id: "r", code: "K7M2QP", hostId: "me", hostOnly: false, defaultPerms: 15, maxMembers: 10, title: "Friday night",
        track: SONGS[0], positionMs: 71_000, anchorMs: now, playing: false, queue: SONGS.slice(1), seq: 1,
        activity: [{ atMs: now, text: "Marco joined" }], members: [member(0, "Preview"), member(2, "Marco"), member(1, "Giulia")],
      },
      me: "me", offsetMs: 0, connectionState: "connected" as const,
    };
    Object.assign(api, { roomCurrent: async () => view, roomResync: async () => view, roomUpdate: async () => view, roomStash: async () => undefined });
    void import("../stores/room").then(({ useRoom }) => {
      setTimeout(() => useRoom.setState({ view, unreadChatCount: 2 }), 5000);
    });
  }
  void import("../stores/player").then(({ usePlayer }) => {
    const seed = (): void => { usePlayer.setState({ queue: SONGS, index: 0, position: 71, playing: false }); };
    if (usePlayer.persist.hasHydrated()) seed();
    else usePlayer.persist.onFinishHydration(seed);
  });
}
