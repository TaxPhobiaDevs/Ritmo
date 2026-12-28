/**
 * FriendsDock — Direction C ("Dock") for desktop (>= 1000px).
 *
 * Two states:
 * 1. Slim rail (72px) on the far right edge, mirroring the folded Library rail:
 *    expand control at top, active-first friend avatars with status dots, mini
 *    playing song cover on the corner, unread badges, hover/focus preview card
 *    with Message / Join, and an Add Friend button at the bottom.
 * 2. Expanded column (~300px) replacing the right-panel + dock pair without
 *    squeezing the centre page: Now Playing folds into a slim compact card at
 *    the top, and the full Friends & Chats list (with inline ChatThread) fills
 *    the space below.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  Disc3,
  ExternalLink,
  MessageCircle,
  PanelRightClose,
  PanelRightOpen,
  Pause,
  Play,
  Radio,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import { ensureSocial, openChat, watchPresence } from "../../lib/social";
import { requireBridge } from "../../lib/bridge";
import { useSession } from "../../lib/session";
import { shortTitle } from "../../lib/format";
import { playSource } from "../../lib/recs/playback";
import { shownTrack, usePlayer } from "../../stores/player";
import { socialBadge, unreadMessages, useSocial } from "../../stores/social";
import { useUI } from "../../stores/ui";
import type { ConversationSummary, FriendEntry, FriendPresence, Track } from "../../types";
import { Artwork, Btn, EqBars, IconBtn } from "../primitives";
import { FitText } from "../FitText";
import { GlassBackdrop, useGlassDrawn } from "../GlassBackdrop";
import { SegmentedControl } from "../ui/SegmentedControl";
import { Tooltip } from "../Tooltip";
import { ChatThread } from "./ChatThread";
import { friendAction, join, SocialAvatar } from "./FriendsPanel";

const STATUS_RANK: Record<FriendPresence["status"], number> = {
  in_room: 0,
  listening: 1,
  online: 2,
  offline: 3,
};

const START_SONG: Track = {
  id: "Kr4EQDVETuA",
  title: "Billie Jean",
  artist: "Michael Jackson",
  artistId: "UCoIOOL7QKuBhQHVKL8y7BEQ",
  album: "Thriller",
  albumId: "MPREb_dqWTncCjkSp",
  duration: 0,
  thumb:
    "https://yt3.googleusercontent.com/URvHCfI2iyGAlAwqqBFeaFhU9DeKk_iuX40OIIIj8Zp0wIT3BVsJ2JRMwLLbUB9EZS7t7oDlMrI2S3OvGA=w544-h544-l90-rj",
};

/** Keeps friends bootstrap + presence polling active while the dock is mounted. */
function useDockSocialData() {
  const signedIn = useSession((s) => s.mode) === "account";
  const account = useSession((s) => s.userId);
  const ready = useSocial((s) => s.ready);
  const error = useSocial((s) => s.error);
  const friends = useSocial((s) => s.friends);
  const incoming = useSocial((s) => s.incoming);
  const presence = useSocial((s) => s.presence);
  const conversations = useSocial((s) => s.conversations);
  const badge = useSocial(socialBadge);
  const unreadTotal = useSocial(unreadMessages);

  // Always on screen, so it must not sign anyone in to the server: only the button that starts Friends does (PRIVACY.md).
  const hasFriends = friends.length > 0;
  useEffect(() => (signedIn && hasFriends ? watchPresence() : undefined), [signedIn, account, hasFriends]);

  const chatByPeer = useMemo(() => {
    const map = new Map<string, ConversationSummary>();
    for (const c of conversations) map.set(c.peer.userId, c);
    return map;
  }, [conversations]);

  const sortedFriends = useMemo(() => {
    return [...friends].sort((a, b) => {
      const sa = STATUS_RANK[presence[a.userId]?.status ?? "offline"];
      const sb = STATUS_RANK[presence[b.userId]?.status ?? "offline"];
      if (sa !== sb) return sa - sb;
      const ua = chatByPeer.get(a.userId)?.unreadCount ?? 0;
      const ub = chatByPeer.get(b.userId)?.unreadCount ?? 0;
      if (ua !== ub) return ub - ua;
      return a.displayName.localeCompare(b.displayName);
    });
  }, [friends, presence, chatByPeer]);

  const activeCount = useMemo(
    () => sortedFriends.filter((f) => (presence[f.userId]?.status ?? "offline") !== "offline").length,
    [sortedFriends, presence]
  );

  return {
    signedIn,
    ready,
    error,
    friends: sortedFriends,
    incoming,
    presence,
    conversations,
    chatByPeer,
    badge,
    unreadTotal,
    activeCount,
  };
}

function statusSummary(presence?: FriendPresence): string {
  const status = presence?.status ?? "offline";
  if (status === "in_room") return presence?.roomTitle ? `In Room · ${presence.roomTitle}` : "In a Room";
  if (status === "listening") return "Listening now";
  if (status === "online") return "Online";
  return "Offline";
}

function shortTime(ms: number | null): string {
  if (!ms) return "";
  const d = new Date(ms);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString("en", { month: "short", day: "numeric" });
}

/* ============================================================ Hover Card */

interface HoveredFriend {
  friend: FriendEntry;
  rect: DOMRect;
}

function FriendHoverCard({
  hovered,
  presence,
  chat,
  onEnter,
  onLeave,
  onMessage,
  onJoin,
}: {
  hovered: HoveredFriend;
  presence?: FriendPresence;
  chat?: ConversationSummary;
  onEnter: () => void;
  onLeave: () => void;
  onMessage: (friendId: string) => void;
  onJoin: (code: string) => void;
}) {
  const { friend, rect } = hovered;
  const status = presence?.status ?? "offline";
  const track = presence?.track ?? null;
  const roomCode = status === "in_room" ? presence?.roomCode : null;

  const cardWidth = 256;
  const approxHeight = track ? 176 : 124;
  const right = Math.max(12, window.innerWidth - rect.left + 10);
  const top = Math.min(
    Math.max(76, rect.top + rect.height / 2 - approxHeight / 2),
    window.innerHeight - approxHeight - 96
  );

  return createPortal(
    <div
      role="dialog"
      aria-label={`${friend.displayName} activity`}
      data-dock-hover-card={friend.userId}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      style={{ position: "fixed", top, right, width: cardWidth }}
      className="z-dropdown surface-sheet rounded-2xl p-3 text-left animate-fade-in"
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <SocialAvatar person={friend} status={status} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 min-w-0">
            <FitText text={friend.displayName} className="text-[14px] font-bold text-ink-hi" />
            {chat && chat.unreadCount > 0 && (
              <span className="min-w-[18px] h-[18px] px-1 rounded-full bg-primary text-on-primary text-[10px] font-bold grid place-items-center tabular-nums shrink-0">
                {chat.unreadCount > 99 ? "99+" : chat.unreadCount}
              </span>
            )}
          </div>
          <div className="text-[11.5px] text-ink-dim truncate">{statusSummary(presence)}</div>
        </div>
      </div>

      {track && (
        <div className="mt-2.5 flex items-center gap-2.5 p-2 rounded-xl bg-ink-hi/[0.05] border border-ink-hi/[0.06]">
          <Artwork src={track.thumb} className="w-10 h-10 rounded-lg shrink-0" iconClassName="w-4 h-4" alt="" />
          <div className="min-w-0 flex-1">
            <FitText text={shortTitle(track.title)} full={track.title} className="text-[12.5px] font-semibold text-ink-hi" />
            <FitText text={track.artist} className="text-[11.5px] text-ink-dim mt-0.5" />
          </div>
        </div>
      )}

      {chat?.lastMessagePreview && (
        <p className={`mt-2 px-0.5 text-[11.5px] truncate ${chat.unreadCount > 0 ? "text-ink-hi font-medium" : "text-ink-faint"}`}>
          “{chat.lastMessagePreview}”
        </p>
      )}

      <div className="mt-2.5 flex items-center gap-1.5">
        {roomCode ? (
          <>
            <Btn
              variant="white"
              icon={Radio}
              className="flex-1 h-8 px-3 text-[12px]"
              onClick={() => onJoin(roomCode)}
            >
              Join
            </Btn>
            <Btn
              variant="subtle"
              icon={MessageCircle}
              className="flex-1 h-8 px-3 text-[12px]"
              onClick={() => onMessage(friend.userId)}
            >
              Message
            </Btn>
          </>
        ) : (
          <Btn
            variant="white"
            icon={MessageCircle}
            className="w-full h-8 px-3 text-[12px]"
            onClick={() => onMessage(friend.userId)}
          >
            Message
          </Btn>
        )}
      </div>
    </div>,
    document.body
  );
}

/* ============================================================ Slim Rail (72px) */

export function FriendsDockRail() {
  const glassDrawn = useGlassDrawn();
  const data = useDockSocialData();
  const [hovered, setHovered] = useState<HoveredFriend | null>(null);
  const closeTimer = useRef<number | null>(null);

  const cancelClose = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  const scheduleClose = useCallback(() => {
    cancelClose();
    closeTimer.current = window.setTimeout(() => setHovered(null), 150);
  }, [cancelClose]);

  useEffect(() => () => cancelClose(), [cancelClose]);

  useEffect(() => {
    if (!hovered) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setHovered(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hovered]);

  const openFriendMessage = useCallback((friendId: string) => {
    setHovered(null);
    const existing = useSocial.getState().conversations.find((c) => c.peer.userId === friendId);
    if (existing) {
      useUI.getState().setDockChatId(existing.id);
    } else {
      void openChat(friendId);
    }
  }, []);

  const handleJoin = useCallback((code: string) => {
    setHovered(null);
    void join(code);
  }, []);

  const activeFriends = data.friends.filter((f) => (data.presence[f.userId]?.status ?? "offline") !== "offline");
  const offlineFriends = data.friends.filter((f) => (data.presence[f.userId]?.status ?? "offline") === "offline");

  const renderAvatarItem = (friend: FriendEntry, dimmed = false) => {
    const presence = data.presence[friend.userId];
    const status = presence?.status ?? "offline";
    const track = presence?.track ?? null;
    const chat = data.chatByPeer.get(friend.userId);
    const unread = chat?.unreadCount ?? 0;
    const isHovered = hovered?.friend.userId === friend.userId;

    const showCard = (el: HTMLElement) => {
      cancelClose();
      setHovered({ friend, rect: el.getBoundingClientRect() });
    };

    return (
      <button
        key={friend.userId}
        type="button"
        data-dock-friend={friend.userId}
        aria-label={`${friend.displayName}, ${statusSummary(presence)}${track ? `, playing ${shortTitle(track.title)} by ${track.artist}` : ""}${unread ? `, ${unread} unread` : ""}`}
        onMouseEnter={(e) => showCard(e.currentTarget)}
        onMouseLeave={scheduleClose}
        onFocus={(e) => showCard(e.currentTarget)}
        onBlur={scheduleClose}
        onClick={() => openFriendMessage(friend.userId)}
        className={`relative w-[52px] h-[52px] shrink-0 rounded-xl grid place-items-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 ${
          isHovered ? "bg-ink-hi/[0.11]" : "hover:bg-ink-hi/[0.06]"
        } ${dimmed ? "opacity-55 hover:opacity-100 focus-visible:opacity-100" : ""}`}
      >
        <span className="relative inline-flex">
          <SocialAvatar person={friend} status={status} size="lg" />
          {/* Small playing song cover on the bottom-left corner of the avatar */}
          {track?.thumb && (
            <span
              aria-hidden
              className="absolute -bottom-1 -left-1 w-[18px] h-[18px] rounded-[5px] overflow-hidden ring-[2px] ring-[#0c0c0e] shadow-sm bg-elevated"
            >
              <img src={track.thumb} alt="" draggable={false} className="w-full h-full object-cover" />
            </span>
          )}
          {/* Unread badge on the top-right corner */}
          {unread > 0 && (
            <span
              aria-hidden
              className="absolute -top-1 -right-1 min-w-[17px] h-[17px] px-1 rounded-full bg-primary text-on-primary text-[10px] font-bold grid place-items-center tabular-nums ring-[2px] ring-[#0c0c0e]"
            >
              {unread > 99 ? "99+" : unread}
            </span>
          )}
        </span>
      </button>
    );
  };

  return (
    <>
      <aside
        id="friends-dock"
        aria-label="Friends dock"
        className={`min-w-0 min-h-0 h-full w-full flex flex-col items-center glass-pill rounded-2xl overflow-hidden shadow-pill${
          glassDrawn ? " glass-drawn" : ""
        }`}
      >
        <GlassBackdrop />

        {/* Top expand control — mirrors the folded Library rail's expand button */}
        <div className="shrink-0 flex flex-col items-center pt-3 pb-1.5 w-full">
          <Tooltip label={data.badge > 0 ? `Expand friends (${data.badge} new)` : "Expand friends"} side="left">
            <button
              type="button"
              data-dock-expand=""
              aria-label="Expand friends panel"
              aria-expanded={false}
              onClick={() => useUI.getState().openFriends()}
              className="relative grid place-items-center w-10 h-10 rounded-full text-ink-hi/75 hover:text-ink-hi hover:bg-ink-hi/[0.08] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50"
            >
              <PanelRightOpen className="w-[18px] h-[18px]" />
              {data.badge > 0 && (
                <span
                  aria-hidden
                  className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-primary ring-2 ring-[#0c0c0e]"
                />
              )}
            </button>
          </Tooltip>
          <div className="w-7 h-px bg-ink-hi/[0.08] mt-2" />
        </div>

        {/* Friends avatar stack */}
        <div className="edge-fades flex-1 min-h-0 w-full overflow-y-auto no-scrollbar flex flex-col items-center gap-1.5 py-1.5 px-1">
          {!data.signedIn ? (
            <Tooltip label="Sign in to see friends" side="left">
              <button
                type="button"
                aria-label="Sign in to see friends"
                onClick={() => useUI.getState().openFriends()}
                className="w-11 h-11 rounded-full bg-ink-hi/[0.06] hover:bg-ink-hi/[0.11] text-ink-hi/70 hover:text-ink-hi grid place-items-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50"
              >
                <Users className="w-4 h-4" />
              </button>
            </Tooltip>
          ) : !data.ready && !data.error ? (
            Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="w-9 h-9 rounded-full bg-ink-hi/[0.07] animate-pulse my-1" />
            ))
          ) : data.friends.length === 0 ? (
            <Tooltip label="No friends yet — add one" side="left">
              <button
                type="button"
                aria-label="Open friends panel"
                onClick={() => useUI.getState().openFriends()}
                className="w-11 h-11 rounded-full bg-ink-hi/[0.06] hover:bg-ink-hi/[0.11] text-ink-hi/65 hover:text-ink-hi grid place-items-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50"
              >
                <Users className="w-4 h-4" />
              </button>
            </Tooltip>
          ) : (
            <>
              {activeFriends.map((f) => renderAvatarItem(f, false))}
              {activeFriends.length > 0 && offlineFriends.length > 0 && (
                <div aria-hidden className="w-5 h-px bg-ink-hi/[0.09] my-1 shrink-0" />
              )}
              {offlineFriends.map((f) => renderAvatarItem(f, true))}
            </>
          )}
        </div>

        {/* Bottom Add Friend control */}
        <div className="shrink-0 flex flex-col items-center pt-1.5 pb-3 w-full">
          <div className="w-7 h-px bg-ink-hi/[0.08] mb-2" />
          <Tooltip
            label={
              !data.signedIn
                ? "Sign in to add friends"
                : data.incoming.length > 0
                  ? `Add friend (${data.incoming.length} pending)`
                  : "Add friend"
            }
            side="left"
          >
            <button
              type="button"
              aria-label="Add friend"
              onClick={() => {
                if (!data.signedIn) useUI.getState().openSettings("account");
                else useUI.getState().openAddFriend();
              }}
              className="relative w-10 h-10 rounded-full bg-ink-hi/[0.07] hover:bg-ink-hi/[0.15] text-ink-hi/85 hover:text-ink-hi grid place-items-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50"
            >
              <UserPlus className="w-[17px] h-[17px]" />
              {data.incoming.length > 0 && (
                <span
                  aria-hidden
                  className="absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-primary text-on-primary text-[9.5px] font-bold grid place-items-center tabular-nums ring-2 ring-[#0c0c0e]"
                >
                  {data.incoming.length}
                </span>
              )}
            </button>
          </Tooltip>
        </div>
      </aside>

      {hovered && (
        <FriendHoverCard
          hovered={hovered}
          presence={data.presence[hovered.friend.userId]}
          chat={data.chatByPeer.get(hovered.friend.userId)}
          onEnter={cancelClose}
          onLeave={scheduleClose}
          onMessage={openFriendMessage}
          onJoin={handleJoin}
        />
      )}
    </>
  );
}

/* ============================================================ Compact Now Playing Card */

function CompactNowPlayingCard({ onRestore }: { onRestore: () => void }) {
  const track = usePlayer(shownTrack);
  const playing = usePlayer((s) => s.playing);
  const togglePlay = usePlayer((s) => s.toggle);
  const shown = track ?? START_SONG;

  return (
    <div className="shrink-0 px-3 pt-2.5 pb-2 border-b border-ink-hi/[0.08] bg-ink-hi/[0.02]">
      <div className="flex items-center justify-between mb-1 px-0.5">
        <span className="text-[10px] font-semibold uppercase tracking-[0.13em] text-ink-faint flex items-center gap-1.5">
          {playing ? <EqBars /> : <Disc3 className="w-3 h-3 text-ink-faint" />}
          {track ? "Now Playing" : "Ready to play"}
        </span>
        <Tooltip label="Restore full Now Playing" side="left">
          <button
            type="button"
            onClick={onRestore}
            aria-label="Restore full Now Playing"
            className="text-[11px] font-semibold text-ink-dim hover:text-ink-hi transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50 rounded px-1"
          >
            Expand
          </button>
        </Tooltip>
      </div>
      <div className="flex items-center gap-2 p-1 -mx-1 rounded-xl hover:bg-ink-hi/[0.05] transition-colors">
        <button
          type="button"
          onClick={track ? onRestore : () => void playSource({ type: "tracks", tracks: [START_SONG], label: START_SONG.title })}
          className="flex-1 min-w-0 flex items-center gap-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50 rounded-lg"
          title={track ? "Restore full Now Playing panel" : `Play ${START_SONG.title}`}
        >
          <Artwork src={shown.thumb} className="w-10 h-10 rounded-lg shrink-0 shadow-sm" iconClassName="w-4 h-4" alt="" />
          <div className="min-w-0 flex-1">
            <FitText text={shortTitle(shown.title)} full={shown.title} className="text-[13px] font-bold text-ink-hi leading-tight" />
            <FitText text={shown.artist} className="text-[11.5px] text-ink-dim mt-0.5" />
          </div>
        </button>
        <button
          type="button"
          aria-label={track ? (playing ? "Pause" : "Play") : `Play ${START_SONG.title}`}
          title={track ? (playing ? "Pause" : "Play") : `Play ${START_SONG.title}`}
          onClick={() => {
            if (track) togglePlay();
            else void playSource({ type: "tracks", tracks: [START_SONG], label: START_SONG.title });
          }}
          className="w-8 h-8 shrink-0 rounded-full bg-primary text-on-primary grid place-items-center hover:scale-105 active:scale-95 transition-transform focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
        >
          {playing ? <Pause className="w-3.5 h-3.5 fill-current" /> : <Play className="w-3.5 h-3.5 fill-current ml-0.5" />}
        </button>
      </div>
    </div>
  );
}

/* ============================================================ Expanded Friends Column (~300px) */

export function FriendsDockExpanded() {
  const glassDrawn = useGlassDrawn();
  const data = useDockSocialData();
  const [tab, setTab] = useState<"friends" | "chats">("friends");
  const dockChatId = useUI((s) => s.dockChatId);
  const collapse = () => useUI.getState().closeFriends();

  const openConversation = useMemo(
    () => (dockChatId ? data.conversations.find((c) => c.id === dockChatId) ?? null : null),
    [dockChatId, data.conversations]
  );

  const openFriendChat = (friendId: string) => {
    const existing = data.chatByPeer.get(friendId);
    if (existing) {
      useUI.getState().setDockChatId(existing.id);
    } else {
      void openChat(friendId);
    }
  };

  const respondRequest = (userId: string, accept: boolean) =>
    void friendAction(() => requireBridge().socialRespondFriendRequest(userId, accept), "Couldn't answer the request");

  const activeFriends = data.friends.filter((f) => (data.presence[f.userId]?.status ?? "offline") !== "offline");
  const offlineFriends = data.friends.filter((f) => (data.presence[f.userId]?.status ?? "offline") === "offline");

  const renderFriendRow = (friend: FriendEntry, dimmed = false) => {
    const presence = data.presence[friend.userId];
    const status = presence?.status ?? "offline";
    const track = presence?.track ?? null;
    const roomCode = status === "in_room" ? presence?.roomCode : null;
    const chat = data.chatByPeer.get(friend.userId);
    const unread = chat?.unreadCount ?? 0;

    return (
      <li
        key={friend.userId}
        className={`group relative rounded-xl hover:bg-ink-hi/[0.06] transition-colors ${
          dimmed ? "opacity-60 hover:opacity-100" : ""
        }`}
      >
        <div
          role="button"
          tabIndex={0}
          onClick={() => openFriendChat(friend.userId)}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
            e.preventDefault();
            openFriendChat(friend.userId);
          }}
          className="w-full flex items-start gap-2.5 px-2 py-1.5 text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50 rounded-xl"
        >
          <span className="mt-0.5 shrink-0">
            <SocialAvatar person={friend} status={status} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5 min-w-0">
              <FitText text={friend.displayName} className="text-[13.5px] font-semibold text-ink-hi" />
              {status === "in_room" && (
                <span className="shrink-0 text-[10px] font-semibold px-1.5 py-0.5 rounded-md bg-status-warn/15 text-status-warn">
                  Room
                </span>
              )}
              {roomCode ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void join(roomCode);
                  }}
                  className="ml-auto shrink-0 h-6 px-2.5 rounded-full bg-primary text-on-primary text-[11px] font-bold hover:brightness-95 active:scale-95 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
                >
                  Join
                </button>
              ) : chat?.lastMessageAtMs ? (
                <span className="ml-auto text-[10.5px] text-ink-faint tabular-nums shrink-0">
                  {shortTime(chat.lastMessageAtMs)}
                </span>
              ) : null}
            </span>

            {track ? (
              <span className="flex items-center gap-1.5 mt-0.5 min-w-0">
                <img
                  src={track.thumb}
                  alt=""
                  draggable={false}
                  className="w-4 h-4 rounded-[3px] object-cover shrink-0 art-hairline"
                />
                <span className="min-w-0 flex-1 text-[11.5px] text-ink-hi/75 truncate">
                  {shortTitle(track.title)} · <span className="text-ink-dim">{track.artist}</span>
                </span>
              </span>
            ) : (
              <span className="block text-[11.5px] text-ink-faint mt-0.5 truncate">
                {status === "online" ? "Online" : friend.handle ? `@${friend.handle}` : "Offline"}
              </span>
            )}

            {chat?.lastMessagePreview && (
              <span className="flex items-center gap-1.5 mt-0.5 min-w-0">
                <span
                  className={`min-w-0 flex-1 text-[11.5px] truncate ${
                    unread > 0 ? "text-ink-hi font-medium" : "text-ink-faint"
                  }`}
                >
                  {chat.lastMessagePreview}
                </span>
                {unread > 0 && (
                  <span className="min-w-[17px] h-[17px] px-1 rounded-full bg-primary text-on-primary text-[10px] font-bold grid place-items-center tabular-nums shrink-0">
                    {unread > 99 ? "99+" : unread}
                  </span>
                )}
              </span>
            )}
          </span>
        </div>
      </li>
    );
  };

  return (
    <aside
      id="now-playing-panel"
      aria-label="Friends and Now Playing panel"
      data-dock-expanded=""
      className={`min-w-0 min-h-0 flex-1 h-full flex flex-col glass-pill rounded-2xl overflow-hidden shadow-pill${
        glassDrawn ? " glass-drawn" : ""
      }`}
    >
      <GlassBackdrop />

      {/* Top: Now Playing folded to a slim compact card */}
      <CompactNowPlayingCard onRestore={collapse} />

      {/* Bottom: Expanded Friends / Inline Chat */}
      {openConversation ? (
        <div className="flex-1 min-h-0 flex flex-col">
          <div className="shrink-0 h-12 flex items-center gap-2 px-2.5 border-b border-ink-hi/[0.08]">
            <IconBtn
              icon={ArrowLeft}
              size="sm"
              title="Back to friends"
              onClick={() => useUI.getState().setDockChatId(null)}
            />
            <SocialAvatar
              person={openConversation.peer}
              status={data.presence[openConversation.peer.userId]?.status}
            />
            <div className="min-w-0 flex-1">
              <FitText text={openConversation.peer.displayName} className="text-[13.5px] font-bold text-ink-hi" />
              <div className="text-[11px] text-ink-faint truncate">
                {statusSummary(data.presence[openConversation.peer.userId])}
              </div>
            </div>
            <IconBtn
              icon={ExternalLink}
              size="sm"
              title="Open in Social"
              onClick={() => void openChat(openConversation.peer.userId)}
            />
            <IconBtn
              icon={PanelRightClose}
              size="sm"
              title="Collapse to dock"
              onClick={collapse}
            />
          </div>
          <ChatThread key={openConversation.id} conversation={openConversation} />
        </div>
      ) : (
        <div className="flex-1 min-h-0 flex flex-col">
          {/* Header */}
          <div className="shrink-0 flex items-center gap-2 px-3.5 pt-3 pb-2">
            <div className="min-w-0 flex-1">
              <h2 className="text-[15px] font-bold tracking-[-0.02em] text-ink-hi leading-tight">Friends</h2>
              {data.signedIn && data.ready && (
                <p className="text-[11.5px] text-ink-faint mt-0.5">
                  {data.activeCount > 0 ? `${data.activeCount} active now` : `${data.friends.length} friends`}
                </p>
              )}
            </div>
            {data.signedIn && (
              <IconBtn
                icon={UserPlus}
                size="sm"
                title="Add friend"
                onClick={() => useUI.getState().openAddFriend()}
              />
            )}
            <Tooltip label="Collapse to dock" side="left">
              <button
                type="button"
                data-dock-collapse=""
                aria-label="Collapse friends to dock"
                aria-expanded={true}
                onClick={collapse}
                className="w-8 h-8 rounded-full grid place-items-center text-ink-hi/65 hover:text-ink-hi hover:bg-ink-hi/[0.08] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50"
              >
                <PanelRightClose className="w-4 h-4" />
              </button>
            </Tooltip>
          </div>

          {!data.signedIn ? (
            <div className="flex-1 flex flex-col justify-center px-4 py-6 space-y-3">
              <div className="w-10 h-10 rounded-xl bg-ink-hi/[0.06] border border-ink-hi/[0.08] grid place-items-center">
                <Users className="w-5 h-5 text-ink-hi/80" />
              </div>
              <div>
                <h3 className="text-[15px] font-bold text-ink-hi">Friends on Ritmo</h3>
                <p className="text-[12px] text-ink-dim mt-1 leading-relaxed">
                  Sign in with Google to see what friends are listening to, join rooms, and chat.
                </p>
              </div>
              <Btn variant="white" className="w-full h-9" onClick={() => useUI.getState().openSettings("account")}>
                Sign in with Google
              </Btn>
            </div>
          ) : (
            <>
              <div className="shrink-0 px-3 pb-2">
                <SegmentedControl<"friends" | "chats">
                  value={tab}
                  onChange={setTab}
                  options={[
                    { key: "friends", label: "Activity", badge: data.incoming.length },
                    { key: "chats", label: "Chats", badge: data.unreadTotal },
                  ]}
                  ariaLabel="Friends activity or chats"
                  fullWidth
                />
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-3">
                {tab === "friends" ? (
                  data.friends.length === 0 && data.incoming.length === 0 ? (
                    <div className="px-3 py-8 text-center space-y-3">
                      <Users className="w-7 h-7 text-ink-faint mx-auto" />
                      <div>
                        <p className="text-[13.5px] font-semibold text-ink-hi">No friends yet</p>
                        <p className="text-[12px] text-ink-dim mt-1">
                          Add friends with their code or @handle to see what they&apos;re playing.
                        </p>
                      </div>
                      <Btn variant="white" icon={UserPlus} className="h-9" onClick={() => useUI.getState().openAddFriend()}>
                        Add friend
                      </Btn>
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {data.incoming.length > 0 && (
                        <section aria-label="Friend requests" className="px-1">
                          <h3 className="px-1.5 pb-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">
                            Requests · {data.incoming.length}
                          </h3>
                          <ul className="space-y-1">
                            {data.incoming.map((req) => (
                              <li
                                key={req.userId}
                                className="flex items-center gap-2 p-2 rounded-xl bg-ink-hi/[0.04] border border-ink-hi/[0.06]"
                              >
                                <SocialAvatar person={req} />
                                <div className="min-w-0 flex-1">
                                  <FitText text={req.displayName} className="text-[13px] font-semibold text-ink-hi" />
                                  {req.handle && <div className="text-[11px] text-ink-faint truncate">@{req.handle}</div>}
                                </div>
                                <Btn
                                  variant="white"
                                  className="h-7 px-2.5 text-[11.5px]"
                                  onClick={() => respondRequest(req.userId, true)}
                                >
                                  Accept
                                </Btn>
                                <IconBtn
                                  icon={X}
                                  size="sm"
                                  title={`Decline ${req.displayName}`}
                                  onClick={() => respondRequest(req.userId, false)}
                                  className="rounded-full text-ink-faint hover:text-ink-hi"
                                />
                              </li>
                            ))}
                          </ul>
                        </section>
                      )}

                      {activeFriends.length > 0 && (
                        <section aria-label="Active friends">
                          <h3 className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">
                            Active now
                          </h3>
                          <ul className="space-y-0.5">{activeFriends.map((f) => renderFriendRow(f, false))}</ul>
                        </section>
                      )}

                      {offlineFriends.length > 0 && (
                        <section aria-label="Offline friends">
                          <h3 className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">
                            Offline
                          </h3>
                          <ul className="space-y-0.5">{offlineFriends.map((f) => renderFriendRow(f, true))}</ul>
                        </section>
                      )}
                    </div>
                  )
                ) : data.conversations.length === 0 ? (
                  <div className="px-3 py-8 text-center space-y-2">
                    <MessageCircle className="w-7 h-7 text-ink-faint mx-auto" />
                    <p className="text-[13.5px] font-semibold text-ink-hi">No chats yet</p>
                    <p className="text-[12px] text-ink-dim">Pick a friend from Activity to start a conversation.</p>
                  </div>
                ) : (
                  <ul className="space-y-0.5 pt-1">
                    {data.conversations.map((c) => {
                      const st = data.presence[c.peer.userId]?.status ?? "offline";
                      return (
                        <li key={c.id}>
                          <button
                            type="button"
                            onClick={() => useUI.getState().setDockChatId(c.id)}
                            className="w-full flex items-center gap-2.5 p-2 rounded-xl text-left hover:bg-ink-hi/[0.06] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50"
                          >
                            <SocialAvatar person={c.peer} status={st} />
                            <span className="min-w-0 flex-1">
                              <span className="flex items-baseline gap-2">
                                <span className="min-w-0 flex-1 text-[13.5px] font-semibold text-ink-hi truncate">
                                  {c.peer.displayName}
                                </span>
                                {c.lastMessageAtMs && (
                                  <span className="text-[10.5px] text-ink-faint tabular-nums shrink-0">
                                    {shortTime(c.lastMessageAtMs)}
                                  </span>
                                )}
                              </span>
                              <span className="flex items-center gap-2 mt-0.5">
                                <span
                                  className={`min-w-0 flex-1 text-[12px] truncate ${
                                    c.unreadCount > 0 ? "text-ink-hi font-medium" : "text-ink-faint"
                                  }`}
                                >
                                  {c.lastMessagePreview ?? "No messages yet"}
                                </span>
                                {c.unreadCount > 0 && (
                                  <span className="min-w-[17px] h-[17px] px-1 rounded-full bg-primary text-on-primary text-[10px] font-bold grid place-items-center tabular-nums shrink-0">
                                    {c.unreadCount > 99 ? "99+" : c.unreadCount}
                                  </span>
                                )}
                              </span>
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </aside>
  );
}
