/**
 * One open chat: its messages and the field to write in. Mounted per chat (keyed by conversation id).
 * Typing and presence are kept out of the bubbles' props, so they never redraw them.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Copy, ListMusic, MoreHorizontal, Music2, Pencil, Reply, Send, SmilePlus, Trash2, UserPlus, X } from "lucide-react";
import { requireBridge } from "../../lib/bridge";
import { isMobile } from "../../lib/platform";
import {
  deleteMessage,
  discardMessage,
  editMessage,
  inviteFriend,
  loadOlder,
  loadThread,
  retryMessage,
  sendMessage,
  setThreadAtEnd,
  shareToFriends,
  toggleReaction,
} from "../../lib/social";
import { MAX_CHAT_BODY, SOCIAL_EMOJIS, socialTrack } from "../../lib/socialValidation";
import { useViewport } from "../../lib/viewport";
import { useLibrary, type Playlist } from "../../stores/library";
import { usePlayer } from "../../stores/player";
import { useRoom } from "../../stores/room";
import { messagePreview, useSocial } from "../../stores/social";
import { useUI, type MenuItem, type ShareDraft } from "../../stores/ui";
import type { ChatMessage, ConversationSummary } from "../../types";
import { Btn, ErrorState, IconBtn, ListSkeleton } from "../primitives";
import { ChatAttachmentCard } from "./ChatAttachmentCard";

const EMOJI_NAMES: Record<(typeof SOCIAL_EMOJIS)[number], string> = {
  "❤️": "Heart",
  "🔥": "Fire",
  "🎵": "Music",
  "😂": "Laughing",
  "👀": "Eyes",
  "👍": "Thumbs up",
};
const GROUP_MS = 3 * 60_000;
const COUNT_FROM = 900;

/** What was being written in each chat, until the app closes. */
const drafts = new Map<string, string>();
/** One draft per chat and playlist until it is sent, so a retry makes no second snapshot. */
const playlistDrafts = new Map<string, { tracks: Playlist["tracks"]; draft: ShareDraft }>();

export function messageMenuItems(
  message: ChatMessage,
  ctx: { mine: boolean; canMessage: boolean; onReply(): void; onEdit(): void }
): MenuItem[] {
  if (message.deletedAtMs !== null) return [];
  const items: MenuItem[] = [];
  const stored = !message.local; // not yet on the server: there is nothing there to answer or change
  if (stored && ctx.canMessage) {
    const me = useSocial.getState().profile?.userId ?? "";
    items.push(
      { label: "Reply", icon: Reply, action: ctx.onReply },
      {
        label: "React",
        icon: SmilePlus,
        children: SOCIAL_EMOJIS.map((emoji) => ({
          label: `${emoji} ${EMOJI_NAMES[emoji]}`,
          checked: !!message.reactions[emoji]?.includes(me),
          toggle: true,
          action: () => void toggleReaction(message, emoji),
        })),
      }
    );
  }
  const { body } = message;
  if (body) {
    items.push({
      label: "Copy text",
      icon: Copy,
      action: () =>
        void navigator.clipboard.writeText(body).then(
          () => useUI.getState().toast("Copied"),
          () => useUI.getState().toast("Couldn't copy it", "error")
        ),
    });
  }
  if (stored && ctx.mine) {
    if (body && ctx.canMessage) items.push({ label: "Edit", icon: Pencil, action: ctx.onEdit });
    items.push({
      label: "Delete",
      icon: Trash2,
      danger: true,
      separatorBefore: true,
      action: () =>
        useUI.getState().openDialog({
          title: "Delete message",
          body: "Delete this message for both of you?",
          confirmLabel: "Delete",
          danger: true,
          onConfirm: () => void deleteMessage(message),
        }),
    });
  }
  return items;
}

interface BubbleProps {
  message: ChatMessage;
  mine: boolean;
  me: string;
  peerName: string;
  grouped: boolean;
  seen: boolean;
  canMessage: boolean;
  onReply(message: ChatMessage): void;
  onEdit(message: ChatMessage): void;
}

const Bubble = memo(function Bubble({ message: m, mine, me, peerName, grouped, seen, canMessage, onReply, onEdit }: BubbleProps) {
  const deleted = m.deletedAtMs !== null;
  const menu = (x: number, y: number): boolean => {
    const items = messageMenuItems(m, { mine, canMessage, onReply: () => onReply(m), onEdit: () => onEdit(m) });
    if (items.length) useUI.getState().openContextMenu(x, y, items);
    return items.length > 0;
  };
  const name = (id: string): string => (id === me ? "You" : peerName);
  const reactions = deleted ? [] : SOCIAL_EMOJIS.filter((e) => m.reactions[e]?.length);
  return (
    <li
      className={`group flex flex-col ${mine ? "items-end" : "items-start"} ${grouped ? "mt-0.5" : "mt-3"}`}
      onContextMenu={(e) => {
        if (menu(e.clientX, e.clientY)) e.preventDefault();
      }}
    >
      <span className="sr-only">{name(m.senderId)}:</span>
      <div className={`flex items-center gap-1 max-w-[85%] ${mine ? "flex-row-reverse" : ""}`}>
        <div className="min-w-0 space-y-1">
          <div
            className={`rounded-2xl px-3 py-2 text-[13.5px] leading-snug break-words ${
              mine ? "bg-ink-hi/[0.12] text-ink-hi" : "bg-ink-hi/[0.06] text-ink-hi"
            } ${!deleted && !m.body && m.attachment ? "hidden" : ""}`}
          >
            {m.replyTo && !deleted && (
              <div className="mb-1 pl-2 border-l-2 border-ink-hi/30 text-[12px] text-ink-dim">
                <span className="block font-semibold">{name(m.replyTo.senderId)}</span>
                <span className="block truncate">{m.replyTo.preview}</span>
              </div>
            )}
            {deleted ? (
              <p className="italic text-ink-faint">Message deleted</p>
            ) : m.body ? (
              <p className={`whitespace-pre-wrap ${isMobile ? "" : "select-text"}`}>{m.body}</p>
            ) : (
              !m.attachment && <p className="italic text-ink-faint">Can&apos;t show this message</p>
            )}
          </div>
          {!deleted && m.attachment && <ChatAttachmentCard attachment={m.attachment} mine={mine} />}
        </div>
        {!deleted && (
          <IconBtn
            icon={MoreHorizontal}
            title="Message options"
            className="w-11 h-11 shrink-0 grid place-items-center opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              menu(r.left, r.bottom);
            }}
          />
        )}
      </div>
      {reactions.length > 0 && (
        <div className="flex flex-wrap gap-1 mt-1">
          {reactions.map((emoji) => {
            const by = m.reactions[emoji];
            return (
              <button
                key={emoji}
                type="button"
                disabled={!canMessage}
                aria-pressed={by.includes(me)}
                aria-label={`${EMOJI_NAMES[emoji]}, ${by.length}`}
                onClick={() => void toggleReaction(m, emoji)}
                className={`min-w-[44px] min-h-[44px] md:min-h-[28px] px-2 rounded-full text-[12px] border focus-visible:ring-2 focus-visible:ring-ink-hi/60 ${
                  by.includes(me) ? "border-ink-hi/40 bg-ink-hi/[0.1]" : "border-[var(--border-subtle)]"
                }`}
              >
                {emoji} {by.length}
              </button>
            );
          })}
        </div>
      )}
      {!deleted && m.editedAtMs !== null && <span className="text-[10.5px] text-ink-faint">Edited</span>}
      {m.local === "sending" && <span className="text-[10.5px] text-ink-faint">Sending</span>}
      {m.local === "failed" && (
        <div className="flex items-center gap-2 text-[12px] text-status-warn">
          <span>Not sent</span>
          <Btn variant="subtle" className="min-h-[44px]" onClick={() => void retryMessage(m)}>
            Retry
          </Btn>
          <Btn variant="subtle" className="min-h-[44px]" onClick={() => discardMessage(m)}>
            Discard
          </Btn>
        </div>
      )}
      {seen && <span className="text-[10.5px] text-ink-faint">Seen</span>}
    </li>
  );
});

function Typing({ conversationId, name }: { conversationId: string; name: string }) {
  const typing = useSocial((s) => conversationId in s.typing);
  return typing ? <p className="shrink-0 px-4 text-[11.5px] text-ink-faint">{name} is typing</p> : null;
}

interface ComposerProps {
  conversation: ConversationSummary;
  loaded: boolean;
  replyTo: ChatMessage | null;
  editing: ChatMessage | null;
  /** Ends the reply or the edit. */
  done(): void;
  /** That message's edit was stored. */
  edited(messageId: string): void;
  sent(): void;
}

function Composer({ conversation, loaded, replyTo, editing, done, edited, sent }: ComposerProps) {
  const { id, peer } = conversation;
  const { isCompact } = useViewport();
  // Both people of a chat share its id: the draft is one person's.
  const me = useSocial((s) => s.profile?.userId ?? "");
  const draftKey = `${me}:${id}`;
  const [text, setText] = useState(() => drafts.get(draftKey) ?? "");
  const [sharing, setSharing] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const song = usePlayer((s) => s.queue[s.index]);
  const inRoom = useRoom((s) => !!s.view.state);
  const [inviting, setInviting] = useState(false);
  const invite = (): void => {
    setInviting(true);
    void inviteFriend(peer.userId).finally(() => setInviting(false));
  };
  const shareable = song ? socialTrack(song) : null;

  const write = (value: string): void => {
    setText(value);
    if (!editing) drafts.set(draftKey, value); // an edit is not the draft
  };
  const wasEditing = useRef(false);
  useEffect(() => {
    if (editing) setText(editing.body ?? "");
    else if (wasEditing.current) setText(drafts.get(draftKey) ?? "");
    wasEditing.current = !!editing;
    if (editing || replyTo) field.current?.focus();
    // By id: a reaction to the message must not overwrite what is being typed.
  }, [editing?.id, replyTo?.id, draftKey]);

  // Grows with its lines up to five (max-h), then scrolls.
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [text]);

  const submit = (): void => {
    if (!loaded || !text.trim()) return;
    if (editing) {
      void editMessage(editing, text).then((ok) => ok && edited(editing.id));
      return;
    }
    void sendMessage(id, { body: text, replyTo: replyTo ?? undefined });
    write("");
    done();
    sent();
  };

  const sharePlaylist = async (playlist: Playlist): Promise<void> => {
    const key = `${id}:${playlist.id}`;
    let held = playlistDrafts.get(key);
    if (held?.tracks !== playlist.tracks) {
      held = { tracks: playlist.tracks, draft: { kind: "playlist", label: playlist.name, tracks: playlist.tracks } };
      playlistDrafts.set(key, held);
    }
    setSharing(true);
    const result = await shareToFriends([peer.userId], held.draft, "");
    setSharing(false);
    if (result.sent.length) {
      playlistDrafts.delete(key);
      sent();
    }
  };

  const action = "w-11 h-11 shrink-0 grid place-items-center disabled:opacity-40";
  const banner = editing ? "Editing message" : replyTo ? `Replying to: ${messagePreview(replyTo)}` : null;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="shrink-0 px-3 pt-2 border-t border-[var(--border-subtle)]"
      // On compact the tab bar under the page already clears the home indicator.
      style={{ paddingBottom: isCompact ? 8 : "calc(8px + var(--safe-bottom))" }}
    >
      {banner && (
        <div className="flex items-center gap-2 text-[12px] text-ink-dim">
          <span className="min-w-0 flex-1 truncate">{banner}</span>
          <IconBtn icon={X} title={editing ? "Cancel edit" : "Cancel reply"} className={action} onClick={done} />
        </div>
      )}
      <div className="flex items-center gap-1">
        <fieldset disabled={!loaded} className="contents">
          <button
            type="button"
            aria-label="Share now playing"
            title="Share now playing"
            disabled={!shareable}
            onClick={() => {
              if (!shareable) return;
              void sendMessage(id, { attachment: { kind: "track", track: shareable } });
              sent();
            }}
            className={`${action} rounded-lg text-ink-faint hover:text-ink-hi`}
          >
            <Music2 className="w-4 h-4" />
          </button>
          <button
            type="button"
            aria-label="Share a playlist"
            title="Share a playlist"
            aria-haspopup="menu"
            disabled={sharing}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              const playlists = useLibrary.getState().playlists;
              useUI.getState().openContextMenu(
                r.left,
                r.top,
                playlists.length
                  ? playlists.map((p) => ({ label: p.name, action: () => void sharePlaylist(p) }))
                  : [{ label: "No playlists yet", disabled: true }],
                { above: true }
              );
            }}
            className={`${action} rounded-lg text-ink-faint hover:text-ink-hi`}
          >
            <ListMusic className="w-4 h-4" />
          </button>
          {inRoom && <IconBtn icon={UserPlus} title="Invite to Room" className={action} disabled={inviting} onClick={invite} />}
        </fieldset>
      </div>
      <div className="flex items-end gap-2">
        <textarea
          ref={field}
          rows={1}
          value={text}
          maxLength={MAX_CHAT_BODY}
          aria-label={`Message ${peer.displayName}`}
          placeholder="Message"
          onChange={(e) => {
            write(e.target.value);
            if (e.target.value && !editing) void requireBridge().socialSendTyping().catch(() => undefined);
          }}
          onKeyDown={(e) => {
            // On touch Enter breaks the line; while an IME composes, Enter picks its word.
            if (e.key !== "Enter" || e.shiftKey || isMobile || e.nativeEvent.isComposing) return;
            e.preventDefault();
            submit();
          }}
          className="flex-1 min-w-0 min-h-[44px] max-h-[122px] resize-none rounded-2xl px-3 py-[11px] text-[13.5px] leading-5 bg-ink-hi/[0.06] border border-[var(--border-subtle)] text-ink-hi placeholder:text-ink-faint outline-none focus-visible:ring-2 focus-visible:ring-ink-hi/60"
        />
        <button
          type="submit"
          aria-label={editing ? "Save edit" : "Send message"}
          disabled={!loaded || !text.trim()}
          className="w-11 h-11 shrink-0 grid place-items-center rounded-full bg-primary text-on-primary disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ink-hi/60"
        >
          <Send className="w-4 h-4" />
        </button>
      </div>
      {text.length >= COUNT_FROM && (
        <p className="text-right text-[10.5px] text-ink-faint tabular-nums">
          {text.length}/{MAX_CHAT_BODY}
        </p>
      )}
    </form>
  );
}

export function ChatThread({ conversation }: { conversation: ConversationSummary }) {
  const { id, peer, canMessage, peerLastReadAtMs } = conversation;
  const thread = useSocial((s) => s.threads[id]);
  const me = useSocial((s) => s.profile?.userId ?? "");
  const [failed, setFailed] = useState(false);
  const [behind, setBehind] = useState(false);
  const [announce, setAnnounce] = useState("");
  const [replyId, setReplyId] = useState<string | null>(null);
  const [editId, setEditId] = useState<string | null>(null);
  // Read from the chat, so a message deleted meanwhile is neither shown nor answered.
  const held = (messageId: string | null): ChatMessage | null =>
    thread?.items.find((m) => m.id === messageId && m.deletedAtMs === null) ?? null;
  const replyTo = held(replyId);
  const editing = held(editId);
  const triedOlder = useRef(false);
  const list = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const last = useRef<{ shown: boolean; first?: string; last?: string; height: number }>({ shown: false, height: 0 });

  const load = useCallback(() => {
    setFailed(false);
    void loadThread(id).then(() => setFailed(!useSocial.getState().threads[id]));
  }, [id]);
  useEffect(load, [load]);

  const reached = useCallback(
    (end: boolean) => {
      atEnd.current = end;
      if (end) setBehind(false);
      setThreadAtEnd(id, end);
    },
    [id]
  );
  const toEnd = useCallback(() => {
    const el = list.current;
    if (el) el.scrollTop = el.scrollHeight;
    reached(true);
  }, [reached]);
  useEffect(() => () => setThreadAtEnd(id, false), [id]);

  // The keyboard or a taller composer shrinks the list: stay at the end.
  useEffect(() => {
    const el = list.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (atEnd.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useLayoutEffect(() => {
    const el = list.current;
    const items = thread?.items;
    if (!el || !items) return;
    const before = last.current;
    // Ones still being sent, or failed, sort last whenever they were written.
    const stored = items.filter((m) => !m.local);
    const first = stored[0]?.id;
    const newest = stored[stored.length - 1];
    last.current = { shown: true, first, last: newest?.id, height: el.scrollHeight };
    if (!before.shown) return toEnd();
    // Older messages came in above: what was on screen stays put.
    if (before.first && before.first !== first && items.some((m) => m.id === before.first)) el.scrollTop += el.scrollHeight - before.height;
    else if (atEnd.current) el.scrollTop = el.scrollHeight;
    if (!newest || newest.id === before.last || newest.senderId === me) return;
    setAnnounce(`${peer.displayName}: ${messagePreview(newest)}`);
    if (!atEnd.current) setBehind(true);
  });

  const onReply = useCallback((m: ChatMessage) => {
    setEditId(null);
    setReplyId(m.id);
  }, []);
  const onEdit = useCallback((m: ChatMessage) => {
    setReplyId(null);
    setEditId(m.id);
  }, []);
  const done = useCallback(() => {
    setReplyId(null);
    setEditId(null);
  }, []);
  // A late answer must not end a newer reply or edit.
  const edited = useCallback((messageId: string) => setEditId((id) => (id === messageId ? null : id)), []);

  const older = (): void => void loadOlder(id);
  const items = thread?.items ?? [];
  let lastOwn: ChatMessage | undefined;
  for (const m of items) if (m.senderId === me && !m.local && m.deletedAtMs === null) lastOwn = m;

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="relative flex-1 min-h-0 flex flex-col">
        <div
          ref={list}
          data-thread-scroll
          onScroll={(e) => {
            const el = e.currentTarget;
            reached(el.scrollHeight - el.scrollTop - el.clientHeight < 36);
            // Once per visit to the top, so a failed load isn't asked again on every scroll.
            if (el.scrollTop >= 80) triedOlder.current = false;
            else if (!triedOlder.current && thread?.hasMore) {
              triedOlder.current = true;
              older();
            }
          }}
          className="flex-1 min-h-0 overflow-y-auto [overflow-anchor:none] px-3 pb-3" 
        >
          {!thread ? (
            failed ? (
              <ErrorState title="Couldn't load the chat" onRetry={load} />
            ) : (
              <div className="pt-3" aria-busy="true" aria-label="Loading messages">
                <ListSkeleton rows={5} />
              </div>
            )
          ) : (
            <>
              {thread.hasMore && (
                <div className="flex justify-center pt-2">
                  <Btn variant="subtle" className="min-h-[44px]" disabled={thread.loadingOlder} onClick={older}>
                    {thread.loadingOlder ? "Loading" : "Load older messages"}
                  </Btn>
                </div>
              )}
              <ul>
                {items.map((m, i) => {
                  const prev = items[i - 1];
                  return (
                    <Bubble
                      key={m.id}
                      message={m}
                      mine={m.senderId === me}
                      me={me}
                      peerName={peer.displayName}
                      grouped={!!prev && prev.senderId === m.senderId && m.createdAtMs - prev.createdAtMs <= GROUP_MS}
                      seen={m === lastOwn && peerLastReadAtMs !== null && m.createdAtMs <= peerLastReadAtMs}
                      canMessage={canMessage}
                      onReply={onReply}
                      onEdit={onEdit}
                    />
                  );
                })}
              </ul>
            </>
          )}
        </div>
        {behind && (
          <Btn variant="white" className="absolute bottom-2 left-1/2 -translate-x-1/2 min-h-[44px]" onClick={toEnd}>
            New messages
          </Btn>
        )}
      </div>
      <p className="sr-only" aria-live="polite">
        {announce}
      </p>
      <Typing conversationId={id} name={peer.displayName} />
      {canMessage ? (
        <Composer conversation={conversation} loaded={!!thread} replyTo={replyTo} editing={editing} done={done} edited={edited} sent={toEnd} />
      ) : (
        <p role="status" className="shrink-0 px-4 py-3 text-center text-[12.5px] text-ink-dim border-t border-[var(--border-subtle)]">
          You can&apos;t message this person
        </p>
      )}
    </div>
  );
}
