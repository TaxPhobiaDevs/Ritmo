/** "Send to friend": pick up to 10 friends, add a note, send. */
import { useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { plural } from "../../lib/format";
import { useSession } from "../../lib/session";
import { ensureSocial, shareToFriends } from "../../lib/social";
import { MAX_CHAT_BODY, MAX_SHARE_RECIPIENTS, snapshotTracks } from "../../lib/socialValidation";
import { useSocial } from "../../stores/social";
import { useUI, type ShareDraft } from "../../stores/ui";
import { Btn, ErrorState, ListSkeleton, Modal } from "../primitives";
import { Input, SearchField } from "../ui/Input";
import { SocialAvatar } from "./FriendsPanel";

export function ShareToFriendModal() {
  const draft = useUI((s) => s.shareDraft);
  // Mounted per opening, so nothing picked last time carries over.
  return draft ? <Picker draft={draft} /> : null;
}

function Picker({ draft }: { draft: ShareDraft }) {
  const close = useUI((s) => s.closeShare);
  const signedIn = useSession((s) => s.mode === "account");
  const ready = useSocial((s) => s.ready);
  const error = useSocial((s) => s.error);
  const friends = useSocial((s) => s.friends);
  const conversations = useSocial((s) => s.conversations);
  const [query, setQuery] = useState("");
  const [note, setNote] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [sent, setSent] = useState<string[]>([]);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);

  useEffect(() => {
    if (signedIn) void ensureSocial();
  }, [signedIn]);

  const [copy] = useState(() => (draft.kind === "playlist" ? snapshotTracks(draft.tracks) : null));
  // Only people still on the list: one may be removed while this is open.
  const chosen = picked.filter((id) => friends.some((f) => f.userId === id));
  const lastChat = new Map(conversations.map((c) => [c.peer.userId, c.lastMessageAtMs ?? 0]));
  const wanted = query.trim().toLowerCase();
  const shown = friends
    .filter((f) => f.displayName.toLowerCase().includes(wanted) || !!f.handle?.includes(wanted.replace(/^@/, "")))
    .sort((a, b) => (lastChat.get(b.userId) ?? 0) - (lastChat.get(a.userId) ?? 0) || a.displayName.localeCompare(b.displayName));

  const toggle = (id: string): void =>
    setPicked(chosen.includes(id) ? chosen.filter((p) => p !== id) : [...chosen, id].slice(0, MAX_SHARE_RECIPIENTS));

  const send = async (): Promise<void> => {
    if (sending.current || !chosen.length) return;
    sending.current = true;
    setBusy(true);
    setStatus("");
    const result = await shareToFriends(chosen, draft, note.trim());
    sending.current = false;
    setBusy(false);
    setPicked(result.failed);
    setSent((before) => [...before, ...result.sent]);
    if (!result.failed.length) {
      const only = result.sent.length === 1 ? friends.find((f) => f.userId === result.sent[0]) : undefined;
      useUI.getState().toast(only ? `Sent to ${only.displayName}` : `Sent to ${result.sent.length} friends`);
      if (useUI.getState().shareDraft === draft) close();
    } else {
      setStatus(
        result.sent.length
          ? `Sent to ${result.sent.length}. ${result.failed.length} didn't go through, press Send to try again`
          : "Nothing was sent, press Send to try again"
      );
    }
  };

  const empty = (words: string, label: string, go: () => void) => (
    <div className="space-y-4 text-center py-4">
      <p className="text-[13px] text-ink-dim">{words}</p>
      <Btn
        variant="white"
        className="min-h-[44px]"
        onClick={() => {
          close();
          go();
        }}
      >
        {label}
      </Btn>
    </div>
  );

  return (
    <Modal open onClose={close} title="Send to friend" subtitle={draft.label} size="custom" className="w-[min(380px,calc(100vw-32px))]">
      {!signedIn ? (
        empty("Sign in to send music to your friends", "Sign in with Google", () => useUI.getState().openSettings("account"))
      ) : !ready ? (
        error ? (
          <ErrorState title="Couldn't reach your friends" body={error} onRetry={() => void ensureSocial()} />
        ) : (
          <div aria-busy="true" aria-label="Loading friends">
            <ListSkeleton rows={4} />
          </div>
        )
      ) : !friends.length ? (
        empty("Add a friend to send them music", "Add friend", () => useUI.getState().openAddFriend())
      ) : (
        <div className="max-h-full overflow-y-auto space-y-3">
          {copy && (
            <div className="text-[12px] text-ink-faint">
              <p>{plural(copy.tracks.length, "song", "songs")}</p>
              {copy.skippedLocal > 0 && <p>{plural(copy.skippedLocal, "song", "songs")} on this computer can't be sent</p>}
              {copy.overLimit > 0 && <p>{plural(copy.overLimit, "song", "songs")} didn't fit</p>}
            </div>
          )}
          <SearchField value={query} onChange={setQuery} placeholder="Search friends" aria-label="Search friends" className="min-h-[44px]" />
          <div className="max-h-[36vh] overflow-y-auto space-y-0.5">
            {!shown.length && <p className="text-[13px] text-ink-dim py-3">No friends match</p>}
            {shown.map((f) => {
              const on = chosen.includes(f.userId);
              const done = sent.includes(f.userId);
              return (
                <button
                  key={f.userId}
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  disabled={busy || done || (!on && chosen.length >= MAX_SHARE_RECIPIENTS)}
                  onClick={() => toggle(f.userId)}
                  className="w-full min-h-[48px] flex items-center gap-3 px-2 py-1.5 rounded-lg text-left enabled:hover:bg-ink-hi/[0.06] disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <SocialAvatar person={f} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13.5px] font-semibold text-ink-hi truncate">{f.displayName}</span>
                    {f.handle && <span className="block text-[11.5px] text-ink-faint truncate">@{f.handle}</span>}
                  </span>
                  {done ? (
                    <span className="text-[11.5px] text-ink-dim">Sent</span>
                  ) : (
                    <span aria-hidden className={`w-5 h-5 shrink-0 grid place-items-center rounded-md border ${on ? "bg-accent border-accent text-on-primary" : "border-ink-hi/30"}`}>
                      {on && <Check className="w-3.5 h-3.5" />}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          <Input aria-label="Note" placeholder="Add a note (optional)" maxLength={MAX_CHAT_BODY} value={note} className="min-h-[44px]" onChange={(e) => setNote(e.target.value)} />
          <p aria-live="polite" className="text-[12.5px] text-ink-dim empty:hidden">
            {status || (chosen.length >= MAX_SHARE_RECIPIENTS ? `You can pick up to ${MAX_SHARE_RECIPIENTS} friends` : "")}
          </p>
          <Btn variant="white" className="w-full min-h-[44px]" disabled={busy || !chosen.length} onClick={() => void send()}>
            Send
          </Btn>
        </div>
      )}
    </Modal>
  );
}
