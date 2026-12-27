/**
 * Friends and chat (`view.name === "social"`, param: the open chat's conversation id).
 * At 860px and more the list and the chat sit side by side; narrower, it is one or the other.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, MessageCircle, UserPlus, Users } from "lucide-react";
import { ensureSocial, watchPresence } from "../lib/social";
import { useSession } from "../lib/session";
import { useViewport } from "../lib/viewport";
import { useSocial } from "../stores/social";
import { useUI, type SocialTab } from "../stores/ui";
import type { ConversationSummary } from "../types";
import { ChatThread } from "../components/social/ChatThread";
import { FriendsPanel, SocialAvatar } from "../components/social/FriendsPanel";
import { Btn, EmptyState, ErrorState, IconBtn, ListSkeleton } from "../components/primitives";
import { SearchField } from "../components/ui/Input";
import { SegmentedControl } from "../components/ui/SegmentedControl";

/** The compact switch between chats, friends and the Room. It replaces the view: no history step. */
export function SocialRoomSwitch() {
  const value = useUI((s) => (s.view.name === "room" ? "room" : s.socialTab));
  const requests = useSocial((s) => s.incoming.length);
  return (
    <div className="shrink-0 px-4 pt-2 pb-1">
      <SegmentedControl<SocialTab | "room">
        value={value}
        onChange={(key) => {
          if (key !== "room") useUI.setState({ socialTab: key });
          const name = key === "room" ? "room" : "social";
          if (useUI.getState().view.name !== name) useUI.getState().replaceView({ name });
        }}
        options={[
          { key: "chats", label: "Chats" },
          { key: "friends", label: "Friends", badge: requests },
          { key: "room", label: "Room" },
        ]}
        ariaLabel="Chats, friends or your Room"
        fullWidth
        className="[&_button]:h-11"
      />
    </div>
  );
}

/** A time today, a date before that. */
function chatTime(ms: number): string {
  const d = new Date(ms);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString("en", { month: "short", day: "numeric" });
}

function ChatRow({ chat, open }: { chat: ConversationSummary; open: boolean }) {
  const status = useSocial((s) => s.presence[chat.peer.userId]?.status);
  return (
    <li>
      <button
        type="button"
        aria-current={open ? "page" : undefined}
        onClick={() => {
          const ui = useUI.getState();
          // Side by side, picking another chat is not a step of history.
          (ui.view.param ? ui.replaceView : ui.navigate)({ name: "social", param: chat.id });
        }}
        className={`w-full flex items-center gap-3 min-h-[60px] px-2 rounded-xl text-left focus-visible:ring-2 focus-visible:ring-ink-hi/60 ${
          open ? "bg-ink-hi/[0.09]" : "hover:bg-ink-hi/[0.05]"
        }`}
      >
        <SocialAvatar person={chat.peer} status={status} />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className="min-w-0 flex-1 text-[13.5px] font-semibold text-ink-hi truncate">{chat.peer.displayName}</span>
            {chat.lastMessageAtMs !== null && <span className="text-[11px] text-ink-faint tabular-nums">{chatTime(chat.lastMessageAtMs)}</span>}
          </span>
          <span className="flex items-center gap-2 mt-0.5">
            <span className={`min-w-0 flex-1 text-[12px] truncate ${chat.unreadCount ? "text-ink-hi" : "text-ink-faint"}`}>
              {chat.lastMessagePreview ?? "No messages yet"}
            </span>
            {chat.unreadCount > 0 && (
              <span className="min-w-[18px] h-[18px] px-1 rounded-full bg-primary text-on-primary text-[10px] font-bold grid place-items-center tabular-nums shrink-0">
                {chat.unreadCount > 99 ? "99+" : chat.unreadCount}
                <span className="sr-only"> unread</span>
              </span>
            )}
          </span>
        </span>
      </button>
    </li>
  );
}

function ChatList({ query, openId }: { query: string; openId?: string }) {
  const conversations = useSocial((s) => s.conversations);
  const needle = query.trim().toLowerCase();
  const shown = needle
    ? conversations.filter((c) => `${c.peer.displayName} @${c.peer.handle ?? ""} ${c.lastMessagePreview ?? ""}`.toLowerCase().includes(needle))
    : conversations;
  if (!shown.length) {
    return needle ? (
      <EmptyState icon={MessageCircle} title="No matches" />
    ) : (
      <EmptyState icon={MessageCircle} title="No chats yet" body="Message a friend from the Friends list." />
    );
  }
  return (
    <ul className="pt-2 pb-4">
      {shown.map((c) => (
        <ChatRow key={c.id} chat={c} open={c.id === openId} />
      ))}
    </ul>
  );
}

/** The open chat: who it is with, then the thread. */
function ThreadPane({ conversationId, wide }: { conversationId: string; wide: boolean }) {
  const conversation = useSocial((s) => s.conversations.find((c) => c.id === conversationId));
  // Narrower than side by side, TopBar's back button does it wherever it has somewhere to go.
  const back = useUI((s) => !wide && s.navPast.length === 0);
  const peer = conversation?.peer;
  return (
    <section aria-label={peer ? `Chat with ${peer.displayName}` : "Chat"} className="flex-1 min-w-0 min-h-0 flex flex-col">
      <header className="h-14 shrink-0 flex items-center gap-3 px-3 border-b border-[var(--border-subtle)]">
        {back && (
          <IconBtn
            icon={ArrowLeft}
            title="Back to chats"
            className="min-w-[44px] min-h-[44px] grid place-items-center"
            onClick={() => useUI.getState().replaceView({ name: "social" })}
          />
        )}
        {peer && <SocialAvatar person={peer} />}
        <h2 className="min-w-0 text-[15px] font-bold text-ink-hi truncate">{peer?.displayName ?? "Chat"}</h2>
      </header>
      {conversation ? <ChatThread conversation={conversation} /> : <div className="flex-1 min-h-0" />}
    </section>
  );
}

function Hub({ conversationId, wide }: { conversationId?: string; wide: boolean }) {
  const tab = useUI((s) => s.socialTab);
  const [query, setQuery] = useState("");
  const requests = useSocial((s) => s.incoming.length);
  const { isCompact } = useViewport();

  const list = (
    <div className={`min-h-0 flex flex-col ${wide ? "w-[300px] shrink-0 border-r border-[var(--border-subtle)]" : "flex-1 min-w-0"}`}>
      <div className="shrink-0 px-3 pt-3 space-y-2">
        {/* On compact, SocialRoomSwitch above the list has these two already. */}
        {(!isCompact || conversationId) && (
          <SegmentedControl<SocialTab>
            value={tab}
            onChange={(socialTab) => useUI.setState({ socialTab })}
            options={[
              { key: "chats", label: "Chats" },
              { key: "friends", label: "Friends", badge: requests },
            ]}
            ariaLabel="Chats or friends"
            fullWidth
            className={isCompact ? "[&_button]:h-11" : ""}
          />
        )}
        <div className="flex items-center gap-2">
          <SearchField value={query} onChange={setQuery} placeholder="Search" aria-label="Search" containerClassName="flex-1 min-w-0" className="min-h-[44px]" />
          <Btn variant="subtle" className="min-h-[44px]" icon={UserPlus} onClick={() => useUI.getState().openAddFriend()}>
            Add friend
          </Btn>
        </div>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto px-2">
        {tab === "chats" ? <ChatList query={query} openId={conversationId} /> : <FriendsPanel query={query} />}
      </div>
    </div>
  );

  const thread = conversationId && <ThreadPane key={conversationId} conversationId={conversationId} wide={wide} />;
  if (!wide) return thread || list;
  return (
    <div className="flex-1 min-h-0 flex">
      {list}
      {thread || <EmptyState icon={MessageCircle} title="Pick a chat" className="flex-1 justify-center" />}
    </div>
  );
}

export function SocialView({ conversationId }: { conversationId?: string }) {
  const signedIn = useSession((s) => s.mode) === "account";
  const account = useSession((s) => s.userId);
  const ready = useSocial((s) => s.ready);
  const error = useSocial((s) => s.error);
  const reconnecting = useSocial((s) => s.connection === "reconnecting");
  const rootRef = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);

  useEffect(() => {
    if (!signedIn) return;
    void ensureSocial();
    return watchPresence();
  }, [signedIn, account]);

  // The page's own width decides, not the window's.
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    setWide(el.clientWidth >= 860);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([entry]) => setWide(entry.contentRect.width >= 860));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return (
    <div ref={rootRef} className="flex-1 min-h-0 h-full flex flex-col">
      {!signedIn ? (
        <div className="space-y-4 px-5 py-6 max-w-sm">
          <div className="w-10 h-10 rounded-xl bg-ink-hi/[0.06] border border-[var(--border-subtle)] grid place-items-center">
            <Users className="w-5 h-5 text-ink-hi/80" />
          </div>
          <div>
            <h3 className="text-[17px] font-bold tracking-[-0.2px] text-ink-hi">Friends on Ritmo</h3>
            <p className="text-[12.5px] text-ink-dim mt-1.5 leading-relaxed">
              Google account required — sign in to add friends, chat and share music.
            </p>
          </div>
          <Btn variant="white" className="min-h-[44px]" onClick={() => useUI.getState().openSettings("account")}>
            Sign in with Google
          </Btn>
        </div>
      ) : !ready ? (
        error ? (
          <ErrorState
            title="Couldn't reach your friends"
            body={error}
            onRetry={() => {
              useSocial.setState({ error: null }); // so loading shows while it asks
              void ensureSocial();
            }}
          />
        ) : (
          <div className="p-3" aria-busy="true" aria-label="Loading friends">
            <ListSkeleton rows={6} />
          </div>
        )
      ) : (
        <>
          {reconnecting && (
            <div role="status" className="h-0.5 shrink-0 bg-status-warn animate-pulse">
              <span className="sr-only">Reconnecting</span>
            </div>
          )}
          <Hub conversationId={conversationId} wide={wide} />
        </>
      )}
    </div>
  );
}
