/**
 * FriendsDock — desktop (>= 1000px) far-right friends rail and expandable panel.
 *
 * Two states:
 * 1. Slim rail (72px) on the far right edge, mirroring the folded Library rail:
 *    expand button, active-first friend avatars (at most two marks: unread top-right,
 *    mini song cover or status dot bottom-right), pointer hover card, and bottom Add Friend.
 * 2. Expanded column (~324px) in the right panel slot: a one-row compact Now Playing
 *    card tinted by its cover sits at the top, with Friends Activity, Chats, and inline
 *    ChatThread below.
 *
 * Privacy: always mounted on desktop, so it never calls ensureSocial() on mount or in
 * an effect — only an explicit button press starts Friends for a new account.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  ArrowLeft,
  ExternalLink,
  Maximize2,
  MessageCircle,
  MoreHorizontal,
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
import { useArtworkPalette } from "../../lib/palette";
import { useDrag } from "../../lib/dnd";
import { shortTitle } from "../../lib/format";
import { playSource } from "../../lib/recs/playback";
import { shownTrack, usePlayer } from "../../stores/player";
import { useRoom } from "../../stores/room";
import { socialBadge, unreadMessages, useSocial } from "../../stores/social";
import { useUI } from "../../stores/ui";
import type { ConversationSummary, FriendEntry, FriendPresence } from "../../types";
import { Artwork, Btn, EqBars, ErrorState, IconBtn, ListSkeleton } from "../primitives";
import { FitText } from "../FitText";
import { GlassBackdrop, useGlassDrawn } from "../GlassBackdrop";
import { START_SONG } from "../RightRail";
import { SegmentedControl } from "../ui/SegmentedControl";
import { Tooltip } from "../Tooltip";
import { ChatList } from "../../views/SocialView";
import { ChatThread } from "./ChatThread";
import { friendAction, friendMenu, join, SocialAvatar } from "./FriendsPanel";

const STATUS_RANK: Record<FriendPresence["status"], number> = {
  in_room: 0,
  listening: 1,
  online: 2,
  offline: 3,
};

/** Square, filled cover via Artwork — crops YouTube hqdefault 4:3 letterbox bars cleanly. */
function SquareCover({
  src,
  className = "",
  iconClassName = "w-3.5 h-3.5",
  rounded = "rounded-md",
}: {
  src?: string;
  className?: string;
  iconClassName?: string;
  rounded?: string;
}) {
  const isYtLetterbox = !!src && /i\.ytimg\.com\/vi\//i.test(src);
  return (
    <span className={`relative inline-block overflow-hidden shrink-0 ${rounded} ${className}`}>
      <Artwork
        src={src}
        rounded={rounded}
        iconClassName={iconClassName}
        className={`w-full h-full ${isYtLetterbox ? "scale-[1.36]" : ""}`}
        alt=""
      />
    </span>
  );
}

/** Keeps presence polling active only when signed in with friends; never calls ensureSocial(). */
function useDockSocialData() {
  const signedIn = useSession((s) => s.mode) === "account";
  const account = useSession((s) => s.userId);
  const ready = useSocial((s) => s.ready);
  const connection = useSocial((s) => s.connection);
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

  const neverUsed = signedIn && !ready && !error && connection === "offline";
  const loading = signedIn && !ready && !error && connection !== "offline";

  return {
    signedIn,
    ready,
    connection,
    error,
    neverUsed,
    loading,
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

function ReconnectingBar() {
  return (
    <div role="status" className="h-0.5 shrink-0 w-full bg-status-warn animate-pulse">
      <span className="sr-only">Reconnecting</span>
    </div>
  );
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

  const cardWidth = 244;
  const approxHeight = track ? (chat?.lastMessagePreview ? 178 : 154) : chat?.lastMessagePreview ? 128 : 108;
  const right = Math.max(12, window.innerWidth - rect.left + 10);
  const top = Math.min(
    Math.max(76, rect.top + rect.height / 2 - approxHeight / 2),
    window.innerHeight - approxHeight - 96
  );

  return createPortal(
    <div
      data-dock-hover-card={friend.userId}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      style={{ position: "fixed", top, right, width: cardWidth }}
      className="z-dropdown surface-sheet rounded-2xl p-2.5 text-left animate-fade-in"
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <SocialAvatar person={friend} status={status} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 min-w-0">
            <FitText text={friend.displayName} className="text-[13.5px] font-bold text-ink-hi" />
            {chat && chat.unreadCount > 0 && (
              <span className="min-w-[17px] h-[17px] px-1 rounded-full bg-primary text-on-primary text-[10px] font-bold grid place-items-center tabular-nums shrink-0">
                {chat.unreadCount > 99 ? "99+" : chat.unreadCount}
              </span>
            )}
          </div>
          <div className="text-[11.5px] text-ink-dim truncate">{statusSummary(presence)}</div>
        </div>
      </div>

      {track && (
        <div className="mt-2 flex items-center gap-2 p-1.5 rounded-xl bg-ink-hi/[0.05] border border-ink-hi/[0.06]">
          <SquareCover src={track.thumb} className="w-9 h-9" rounded="rounded-md" iconClassName="w-3.5 h-3.5" />
          <div className="min-w-0 flex-1">
            <FitText text={shortTitle(track.title)} full={track.title} className="text-[12.5px] font-semibold text-ink-hi" />
            <FitText text={track.artist} className="text-[11.5px] text-ink-dim" />
          </div>
        </div>
      )}

      {chat?.lastMessagePreview && (
        <p className={`mt-2 px-0.5 text-[11.5px] truncate ${chat.unreadCount > 0 ? "text-ink-hi font-medium" : "text-ink-dim"}`}>
          “{chat.lastMessagePreview}”
        </p>
      )}

      <div className="mt-2.5 flex items-center gap-1.5">
        {roomCode ? (
          <>
            <Btn
              variant="white"
              icon={Radio}
              className="flex-1 h-8 px-2.5 text-[12px]"
              onClick={() => onJoin(roomCode)}
            >
              Join
            </Btn>
            <Btn
              variant="subtle"
              icon={MessageCircle}
              className="flex-1 h-8 px-2.5 text-[12px]"
              onClick={() => onMessage(friend.userId)}
            >
              Message
            </Btn>
          </>
        ) : (
          <Btn
            variant="white"
            icon={MessageCircle}
            className="w-full h-8 px-2.5 text-[12px]"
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

/** Rooms, small, on the right: the panel on or off. */
function RoomsButton() {
  const { state: room, connectionState } = useRoom((s) => s.view);
  const sittingOut = useRoom((s) => s.sittingOut);
  const unread = useRoom((s) => s.unreadChatCount);
  const full = useUI((s) => s.view.name === "room");
  const open = useUI((s) => s.rightPanel === "room") || full;
  const label = full
    ? "Shrink the Room to the side panel"
    : room
      ? `${room.title || `Room ${room.code}`}, ${room.members.length} listening${unread ? `, ${unread} unread` : ""}`
      : "Rooms: listen together";
  const dot = connectionState === "offline" ? "bg-status-danger" : connectionState !== "connected" || sittingOut ? "bg-status-warn" : "bg-status-live";
  return (
    <div className="shrink-0 flex flex-col items-center pb-1.5 w-full">
      <Tooltip label={label} side="left">
        <button
          type="button"
          data-dock-rooms=""
          aria-label={label}
          aria-pressed={open}
          onClick={() => useUI.getState().toggleRoom()}
          className={`relative grid place-items-center w-11 h-11 rounded-xl transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50 ${
            open ? "bg-ink-hi/[0.14] text-ink-hi" : "bg-ink-hi/[0.06] text-ink-hi/80 hover:text-ink-hi hover:bg-ink-hi/[0.11]"
          }`}
        >
          <Radio className="w-[18px] h-[18px]" />
          {room && <span aria-hidden className={`absolute bottom-1 right-1 w-2 h-2 rounded-full ring-2 ring-[#0c0c0e] ${dot}`} />}
          {unread > 0 && !full && (
            <span aria-hidden className="absolute -top-1 -right-1 min-w-[17px] h-[17px] px-1 rounded-full bg-primary text-on-primary text-[10px] font-bold grid place-items-center tabular-nums ring-2 ring-[#0c0c0e]">
              {unread > 9 ? "9+" : unread}
            </span>
          )}
        </button>
      </Tooltip>
      <div className="w-7 h-px bg-ink-hi/[0.08] mt-2" />
    </div>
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
    const onScroll = () => setHovered(null);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [hovered]);

  const handleMessage = useCallback((friendId: string) => {
    setHovered(null);
    void openChat(friendId);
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
    const roomCode = status === "in_room" ? presence?.roomCode : null;
    const chat = data.chatByPeer.get(friend.userId);
    const unread = chat?.unreadCount ?? 0;
    const isHovered = hovered?.friend.userId === friend.userId;
    // At most two marks: top-right unread badge, bottom-right song cover (when listening) OR status dot.
    // In a Room keeps its status dot.
    const showCornerCover = status === "listening" && !!track?.thumb;

    return (
      <button
        key={friend.userId}
        type="button"
        data-dock-friend={friend.userId}
        aria-label={`${friend.displayName}, ${statusSummary(presence)}${track ? `, playing ${shortTitle(track.title)} by ${track.artist}` : ""}${unread ? `, ${unread} unread` : ""}`}
        onMouseEnter={(e) => {
          cancelClose();
          setHovered({ friend, rect: e.currentTarget.getBoundingClientRect() });
        }}
        onMouseLeave={scheduleClose}
        onClick={() => handleMessage(friend.userId)}
        onContextMenu={(e) => {
          e.preventDefault();
          setHovered(null);
          friendMenu(friend, e.clientX, e.clientY, roomCode);
        }}
        className={`relative w-[52px] h-[52px] shrink-0 rounded-xl grid place-items-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 ${
          isHovered ? "bg-ink-hi/[0.11]" : "hover:bg-ink-hi/[0.06]"
        } ${dimmed ? "opacity-55 hover:opacity-100 focus-visible:opacity-100" : ""}`}
      >
        <span className="relative inline-flex">
          <SocialAvatar person={friend} status={showCornerCover ? "offline" : status} size="lg" />
          {showCornerCover && track?.thumb && (
            <span
              aria-hidden
              className="absolute -bottom-1 -right-1 w-[19px] h-[19px] rounded-[5px] overflow-hidden ring-[2px] ring-[#0c0c0e] shadow-sm bg-elevated"
            >
              <SquareCover src={track.thumb} className="w-full h-full" rounded="rounded-[4px]" iconClassName="w-2.5 h-2.5" />
            </span>
          )}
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

  const renderRailBody = () => {
    if (!data.signedIn) {
      return (
        <Tooltip label="Sign in to see friends" side="left">
          <button
            type="button"
            aria-label="Sign in to see friends"
            onClick={() => useUI.getState().openFriends()}
            className="w-11 h-11 rounded-full bg-ink-hi/[0.06] hover:bg-ink-hi/[0.11] text-ink-hi/75 hover:text-ink-hi grid place-items-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50"
          >
            <Users className="w-4 h-4" />
          </button>
        </Tooltip>
      );
    }
    if (data.neverUsed) {
      return (
        <Tooltip label="Get started with Friends" side="left">
          <button
            type="button"
            aria-label="Get started with Friends"
            onClick={() => useUI.getState().openFriends()}
            className="w-11 h-11 rounded-full bg-ink-hi/[0.06] hover:bg-ink-hi/[0.11] text-ink-hi/75 hover:text-ink-hi grid place-items-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50"
          >
            <Users className="w-4 h-4" />
          </button>
        </Tooltip>
      );
    }
    if (data.error && !data.ready) {
      return (
        <Tooltip label="Couldn't reach your friends" side="left">
          <button
            type="button"
            aria-label="Couldn't reach your friends"
            onClick={() => useUI.getState().openFriends()}
            className="w-11 h-11 rounded-full bg-ink-hi/[0.06] hover:bg-ink-hi/[0.11] text-status-warn grid place-items-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50"
          >
            <AlertTriangle className="w-4 h-4" />
          </button>
        </Tooltip>
      );
    }
    if (data.loading) {
      return (
        <div aria-busy="true" aria-label="Loading friends" className="flex flex-col items-center gap-2 py-1">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="w-10 h-10 rounded-full bg-ink-hi/[0.07] animate-pulse" />
          ))}
        </div>
      );
    }
    if (data.friends.length === 0) {
      return (
        <Tooltip label="No friends yet — add one" side="left">
          <button
            type="button"
            aria-label="No friends yet"
            onClick={() => useUI.getState().openFriends()}
            className="w-11 h-11 rounded-full bg-ink-hi/[0.06] hover:bg-ink-hi/[0.11] text-ink-hi/70 hover:text-ink-hi grid place-items-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50"
          >
            <Users className="w-4 h-4" />
          </button>
        </Tooltip>
      );
    }
    return (
      <>
        {activeFriends.map((f) => renderAvatarItem(f, false))}
        {activeFriends.length > 0 && offlineFriends.length > 0 && (
          <div aria-hidden className="w-5 h-px bg-ink-hi/[0.09] my-1 shrink-0" />
        )}
        {offlineFriends.map((f) => renderAvatarItem(f, true))}
      </>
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
        {data.connection === "reconnecting" && <ReconnectingBar />}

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

        <RoomsButton />

        {/* Friends avatar stack */}
        <div className="edge-fades flex-1 min-h-0 w-full overflow-y-auto no-scrollbar flex flex-col items-center gap-1.5 py-1.5 px-1">
          {renderRailBody()}
        </div>

        {/* Bottom Add Friend control */}
        <div className="shrink-0 flex flex-col items-center pt-1.5 pb-3 w-full">
          <div className="w-7 h-px bg-ink-hi/[0.08] mb-2" />
          <Tooltip
            label={
              !data.signedIn
                ? "Sign in to add friends"
                : data.neverUsed
                  ? "Get started with Friends"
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
                else if (data.neverUsed) useUI.getState().openFriends();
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
          onMessage={handleMessage}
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
  const palette = useArtworkPalette(shown.thumb);
  const drag = useDrag({ track: shown });

  return (
    <div className="shrink-0 p-2.5 pb-1.5">
      <div
        {...drag.props}
        style={{
          background: `linear-gradient(135deg, rgb(${palette.elevated} / 0.42) 0%, rgb(${palette.wash} / 0.20) 60%, rgba(255, 255, 255, 0.03) 100%)`,
        }}
        className={`fit-host relative overflow-hidden flex items-center gap-2.5 p-2 rounded-xl border border-ink-hi/[0.10] shadow-[inset_0_1px_0_rgba(255,255,255,0.10)] transition-colors duration-200 motion-reduce:transition-none ${
          drag.dragging ? "opacity-40" : ""
        }`}
      >
        {shown.thumb && (
          <img
            src={shown.thumb}
            alt=""
            aria-hidden
            draggable={false}
            className="pointer-events-none absolute -inset-4 w-[calc(100%+32px)] h-[calc(100%+32px)] object-cover blur-2xl scale-125 opacity-[0.26] saturate-150"
          />
        )}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 bg-gradient-to-r from-black/25 via-black/45 to-black/65"
        />

        <SquareCover src={shown.thumb} className="relative z-10 w-14 h-14 shadow-elev" rounded="rounded-lg" iconClassName="w-5 h-5" />

        <div className="relative z-10 min-w-0 flex-1">
          <div className="flex items-center gap-1.5 min-w-0">
            <FitText text={shortTitle(shown.title)} full={shown.title} className="text-[14.5px] font-bold tracking-[-0.015em] text-ink-hi leading-snug" />
            {playing && track && <EqBars />}
          </div>
          <FitText text={shown.artist} className="text-[12.5px] text-ink-hi/75 leading-snug mt-0.5" />
        </div>

        <div className="relative z-10 flex items-center gap-1 shrink-0">
          <button
            type="button"
            aria-label={track ? (playing ? "Pause" : "Play") : `Play ${START_SONG.title}`}
            title={track ? (playing ? "Pause" : "Play") : `Play ${START_SONG.title}`}
            onClick={() => {
              if (track) togglePlay();
              else void playSource({ type: "tracks", tracks: [START_SONG], label: START_SONG.title });
            }}
            className="w-8 h-8 rounded-full bg-primary text-on-primary grid place-items-center hover:scale-105 active:scale-95 transition-transform focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
          >
            {playing && track ? <Pause className="w-3.5 h-3.5 fill-current" /> : <Play className="w-3.5 h-3.5 fill-current ml-0.5" />}
          </button>
          <Tooltip label="Expand Now Playing" side="left">
            <button
              type="button"
              aria-label="Expand Now Playing"
              onClick={onRestore}
              className="w-8 h-8 rounded-full bg-ink-hi/[0.10] hover:bg-ink-hi/[0.18] text-ink-hi/85 hover:text-ink-hi grid place-items-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50"
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
          </Tooltip>
        </div>
      </div>
    </div>
  );
}

/* ============================================================ Expanded Friends Column (~324px) */

export function FriendsDockExpanded() {
  const glassDrawn = useGlassDrawn();
  const data = useDockSocialData();
  const [tab, setTab] = useState<"friends" | "chats">("friends");
  const [starting, setStarting] = useState(false);
  const dockChatId = useUI((s) => s.dockChatId);
  const room = useRoom((s) => s.view.state);
  const unreadRoom = useRoom((s) => s.unreadChatCount);
  const collapse = () => useUI.getState().closeFriends();

  const openConversation = useMemo(
    () => (dockChatId ? data.conversations.find((c) => c.id === dockChatId) ?? null : null),
    [dockChatId, data.conversations]
  );

  const startFriends = () => {
    if (starting) return;
    setStarting(true);
    void ensureSocial().finally(() => setStarting(false));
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

    // Two lines: name, then last message (only when unread) OR song / room / status.
    const showUnreadLine = unread > 0 && !!chat?.lastMessagePreview;
    const showSongCover = status === "listening" && !!track;

    return (
      <li
        key={friend.userId}
        onContextMenu={(e) => {
          e.preventDefault();
          friendMenu(friend, e.clientX, e.clientY, roomCode);
        }}
        className={`group flex items-center gap-0.5 rounded-xl px-1 hover:bg-ink-hi/[0.06] transition-colors ${
          dimmed ? "opacity-60 hover:opacity-100" : ""
        }`}
      >
        <button
          type="button"
          onClick={() => void openChat(friend.userId)}
          className="min-w-0 flex-1 flex items-center gap-2 min-h-[54px] py-1.5 px-1 rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50"
        >
          <span className="sr-only">Message </span>
          <SocialAvatar person={friend} status={status} />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5 min-w-0">
              <span className="text-[13.5px] font-semibold text-ink-hi truncate leading-tight">
                {friend.displayName}
              </span>
              {status === "in_room" && !roomCode && (
                <span className="shrink-0 text-[10.5px] font-semibold px-1.5 py-0.5 rounded-md bg-status-warn/15 text-status-warn leading-none">
                  Room
                </span>
              )}
              {unread > 0 && (
                <span className="min-w-[18px] h-[18px] px-1 rounded-full bg-primary text-on-primary text-[10px] font-bold grid place-items-center tabular-nums shrink-0">
                  {unread > 99 ? "99+" : unread}
                  <span className="sr-only"> unread</span>
                </span>
              )}
            </span>

            {showUnreadLine ? (
              <span className="block text-[12px] font-medium text-ink-hi/90 truncate leading-tight mt-0.5">
                {chat!.lastMessagePreview}
              </span>
            ) : track && status === "listening" ? (
              <span className="block text-[12px] truncate leading-tight mt-0.5">
                <span className="text-ink-hi/80">{shortTitle(track.title)}</span>
                <span className="text-ink-dim"> · {track.artist}</span>
              </span>
            ) : status === "in_room" ? (
              <span className="block text-[12px] text-ink-hi/75 truncate leading-tight mt-0.5">
                {presence?.roomTitle ?? "In a Room"}
              </span>
            ) : (
              <span className="block text-[12px] text-ink-dim truncate leading-tight mt-0.5">
                {status === "online" ? "Online" : "Offline"}
              </span>
            )}
          </span>
          {showSongCover && track && (
            <SquareCover src={track.thumb} className="w-8 h-8" rounded="rounded-md" iconClassName="w-3.5 h-3.5" />
          )}
        </button>

        {roomCode && (
          <button
            type="button"
            onClick={() => void join(roomCode)}
            className="shrink-0 h-7 px-2.5 rounded-full bg-primary text-on-primary text-[11.5px] font-bold hover:brightness-95 active:scale-95 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
          >
            Join
          </button>
        )}

        <IconBtn
          icon={MoreHorizontal}
          size="sm"
          title={`More for ${friend.displayName}`}
          className="shrink-0 w-6 h-7 rounded-full text-ink-dim hover:text-ink-hi opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            friendMenu(friend, r.left, r.bottom, roomCode);
          }}
        />
      </li>
    );
  };

  const renderPanelBody = () => {
    if (!data.signedIn) {
      return (
        <div className="flex-1 flex flex-col px-4 pt-6 pb-6 space-y-3">
          <div className="w-10 h-10 rounded-xl bg-ink-hi/[0.06] border border-ink-hi/[0.08] grid place-items-center">
            <Users className="w-5 h-5 text-ink-hi/80" />
          </div>
          <div>
            <h3 className="text-[15px] font-bold text-ink-hi">Friends on Ritmo</h3>
            <p className="text-[12.5px] text-ink-dim mt-1 leading-relaxed">
              Sign in with Google to see what friends are listening to, join Rooms, and chat.
            </p>
          </div>
          <Btn variant="white" className="w-full h-9" onClick={() => useUI.getState().openSettings("account")}>
            Sign in with Google
          </Btn>
        </div>
      );
    }

    if (data.neverUsed) {
      return (
        <div className="flex-1 flex flex-col px-4 pt-6 pb-6 space-y-3">
          <div className="w-10 h-10 rounded-xl bg-ink-hi/[0.06] border border-ink-hi/[0.08] grid place-items-center">
            <Users className="w-5 h-5 text-ink-hi/80" />
          </div>
          <div>
            <h3 className="text-[15px] font-bold text-ink-hi">Friends on Ritmo</h3>
            <p className="text-[12.5px] text-ink-dim mt-1 leading-relaxed">
              See what friends are playing, join Rooms together, and share music in chat.
            </p>
          </div>
          <Btn variant="white" className="w-full h-9" disabled={starting} onClick={startFriends}>
            {starting ? "Connecting…" : "Get started"}
          </Btn>
        </div>
      );
    }

    if (!data.ready) {
      if (data.error) {
        return (
          <div className="flex-1 min-h-0 flex items-center justify-center px-3">
            <ErrorState
              title="Couldn't reach your friends"
              body={data.error}
              onRetry={() => {
                useSocial.setState({ error: null });
                void ensureSocial();
              }}
            />
          </div>
        );
      }
      return (
        <div className="flex-1 min-h-0 px-3 py-2" aria-busy="true" aria-label="Loading friends">
          <ListSkeleton rows={5} />
        </div>
      );
    }

    return (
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

        <div className="shrink-0 px-3 pb-2">
          <Btn variant="subtle" icon={Radio} className="w-full h-9" onClick={() => useUI.getState().openRoom()}>
            {room ? `Open ${room.title || "your Room"}${unreadRoom ? ` · ${unreadRoom} new` : ""}` : "Start a Room"}
          </Btn>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-3">
          {tab === "friends" ? (
            data.friends.length === 0 && data.incoming.length === 0 ? (
              <div className="px-3 py-8 text-center space-y-3">
                <Users className="w-7 h-7 text-ink-dim mx-auto" />
                <div>
                  <p className="text-[14px] font-semibold text-ink-hi">No friends yet</p>
                  <p className="text-[12.5px] text-ink-dim mt-1">
                    Add someone with their friend code, @handle or link.
                  </p>
                </div>
                <Btn variant="white" icon={UserPlus} className="h-9" onClick={() => useUI.getState().openAddFriend()}>
                  Add friend
                </Btn>
              </div>
            ) : (
              <div className="space-y-2">
                {data.incoming.length > 0 && (
                  <section aria-label="Requests" className="px-1">
                    <h3 className="px-1.5 pb-1 text-[12px] font-semibold text-ink-dim">
                      Requests
                    </h3>
                    <ul className="space-y-1">
                      {data.incoming.map((req) => (
                        <li
                          key={req.userId}
                          className="flex items-center gap-2 p-2 rounded-xl bg-ink-hi/[0.04] border border-ink-hi/[0.06]"
                        >
                          <SocialAvatar person={req} />
                          <div className="min-w-0 flex-1">
                            <FitText text={req.displayName} className="text-[13.5px] font-semibold text-ink-hi" />
                            {req.handle && <div className="text-[11.5px] text-ink-dim truncate">@{req.handle}</div>}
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
                            className="rounded-full text-ink-dim hover:text-ink-hi"
                          />
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                {activeFriends.length > 0 && (
                  <section aria-label="Active friends">
                    {data.incoming.length > 0 && (
                      <h3 className="px-2 pb-1 text-[12px] font-semibold text-ink-dim">Active</h3>
                    )}
                    <ul className="space-y-0.5">{activeFriends.map((f) => renderFriendRow(f, false))}</ul>
                  </section>
                )}

                {offlineFriends.length > 0 && (
                  <section aria-label="Offline friends" className={activeFriends.length > 0 ? "pt-1" : ""}>
                    {activeFriends.length > 0 && (
                      <h3 className="px-2 pb-1 text-[12px] font-semibold text-ink-dim">Offline</h3>
                    )}
                    <ul className="space-y-0.5">{offlineFriends.map((f) => renderFriendRow(f, true))}</ul>
                  </section>
                )}
              </div>
            )
          ) : (
            <ChatList openId={dockChatId ?? undefined} />
          )}
        </div>
      </>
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
      {data.connection === "reconnecting" && <ReconnectingBar />}

      {/* Top: one-row compact Now Playing card */}
      <CompactNowPlayingCard onRestore={collapse} />

      {/* Bottom: inline ChatThread or Friends panel */}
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
              <div className="text-[11.5px] text-ink-dim truncate">
                {statusSummary(data.presence[openConversation.peer.userId])}
              </div>
            </div>
            <IconBtn
              icon={ExternalLink}
              size="sm"
              title="Open in Social"
              onClick={() => useUI.getState().navigate({ name: "social", param: openConversation.id })}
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
          {/* Header: title and active count on one line */}
          <div className="shrink-0 flex items-center gap-2 px-3.5 pt-2 pb-2">
            <h2 className="text-[15px] font-extrabold tracking-[-0.02em] text-ink-hi leading-tight">Friends</h2>
            {data.signedIn && data.ready && data.activeCount > 0 && (
              <span className="text-[12px] font-medium text-ink-dim tabular-nums">
                {data.activeCount} active
              </span>
            )}
            <div className="ml-auto flex items-center gap-0.5">
              {data.signedIn && data.ready && (
                <>
                  <IconBtn
                    icon={UserPlus}
                    size="sm"
                    title="Add friend"
                    onClick={() => useUI.getState().openAddFriend()}
                  />
                  <IconBtn
                    icon={ExternalLink}
                    size="sm"
                    title="Open Friends page"
                    onClick={() => useUI.getState().navigate({ name: "social" })}
                  />
                </>
              )}
              <Tooltip label="Collapse to dock" side="left">
                <button
                  type="button"
                  data-dock-collapse=""
                  aria-label="Collapse friends to dock"
                  aria-expanded={true}
                  onClick={collapse}
                  className="w-8 h-8 rounded-full grid place-items-center text-ink-hi/70 hover:text-ink-hi hover:bg-ink-hi/[0.08] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50"
                >
                  <PanelRightClose className="w-4 h-4" />
                </button>
              </Tooltip>
            </div>
          </div>

          {renderPanelBody()}
        </div>
      )}
    </aside>
  );
}
