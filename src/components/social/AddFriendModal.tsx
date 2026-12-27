/** Add friend: this person's code and QR, and an exact lookup by code, @handle or friend link. */
import { useEffect, useMemo, useRef, useState } from "react";
import { Copy, Link2 } from "lucide-react";
import { requireBridge } from "../../lib/bridge";
import { qrSvgPath } from "../../lib/qrSvg";
import { ensureSocial, openChat } from "../../lib/social";
import { formatFriendCode, friendLink, friendQueryIn } from "../../lib/socialValidation";
import { ipcMessage } from "../../lib/spotify";
import { useSocial } from "../../stores/social";
import { useUI } from "../../stores/ui";
import type { SocialUserLookup } from "../../types";
import { Btn, Modal } from "../primitives";
import { Input } from "../ui/Input";
import { friendAction, SocialAvatar } from "./FriendsPanel";

function copy(value: string, what: string): void {
  void navigator.clipboard
    .writeText(value)
    .then(() => useUI.getState().toast(`${what} copied`))
    .catch(() => useUI.getState().toast("Couldn't copy it", "error"));
}

export function AddFriendModal() {
  const request = useUI((s) => s.addFriend);
  const close = useUI((s) => s.closeAddFriend);
  const profile = useSocial((s) => s.profile);
  const [value, setValue] = useState("");
  const [found, setFound] = useState<SocialUserLookup | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  /** A newer lookup, or closing, makes an answer on its way old. */
  const asked = useRef(0);

  const look = async (raw: string): Promise<void> => {
    const at = ++asked.current;
    const query = friendQueryIn(raw);
    setFound(null);
    setNote(query ? "Looking" : "Enter a friend code, @handle or friend link");
    if (!query) return;
    try {
      const person = await requireBridge().socialLookupUser(query);
      if (at !== asked.current) return;
      setFound(person);
      setNote(person ? "" : "No one found");
    } catch (err) {
      if (at === asked.current) setNote(ipcMessage(err, "Couldn't look them up"));
    }
  };

  useEffect(() => {
    asked.current++;
    setValue(request?.query ?? "");
    setFound(null);
    setNote("");
    setBusy(false);
    if (!request) return;
    // A link can arrive before Social was ever opened.
    const at = asked.current;
    void ensureSocial().then((ok) => {
      if (ok && request.query && at === asked.current) void look(request.query);
    });
  }, [request]);

  const code = profile?.friendCode;
  const qr = useMemo(() => (request && code ? qrSvgPath(friendLink(code), 2) : null), [request, code]);

  const send = async (run: () => Promise<SocialUserLookup["relation"]>, fallback: string): Promise<void> => {
    const at = asked.current;
    setBusy(true);
    await friendAction(async () => {
      const relation = await run();
      if (at === asked.current) setFound((p) => p && { ...p, relation });
    }, fallback);
    setBusy(false);
  };

  const action = (person: SocialUserLookup) => {
    switch (person.relation) {
      case "none":
        return (
          <Btn
            variant="white"
            className="min-h-[44px]"
            disabled={busy}
            onClick={() => void send(async () => (await requireBridge().socialSendFriendRequest(person.userId)).relation, "Couldn't send the request")}
          >
            Add friend
          </Btn>
        );
      case "pending_in":
        return (
          <Btn
            variant="white"
            className="min-h-[44px]"
            disabled={busy}
            onClick={() =>
              void send(async () => {
                await requireBridge().socialRespondFriendRequest(person.userId, true);
                return "friends";
              }, "Couldn't answer the request")
            }
          >
            Accept
          </Btn>
        );
      case "friends":
        return (
          <Btn
            variant="white"
            className="min-h-[44px]"
            onClick={() => {
              close();
              void openChat(person.userId);
            }}
          >
            Message
          </Btn>
        );
      default:
        return <span className="text-[12.5px] text-ink-dim">{person.relation === "self" ? "That's you" : "Request sent"}</span>;
    }
  };

  return (
    <Modal open={!!request} onClose={close} title="Add friend" size="custom" className="w-[min(360px,calc(100vw-48px))]">
      <div className="max-h-full overflow-y-auto space-y-4">
        {code && qr && (
          <div className="flex flex-col items-center rounded-2xl bg-ink-hi/[0.035] border border-[var(--border-subtle)] p-4">
            <div className="p-2.5 rounded-xl bg-white shadow-sm">
              <svg width={148} height={148} viewBox={`0 0 ${qr.viewBoxSize} ${qr.viewBoxSize}`} shapeRendering="crispEdges" role="img" aria-label="QR code of your friend link">
                <rect width={qr.viewBoxSize} height={qr.viewBoxSize} fill="#ffffff" />
                <path d={qr.path} fill="#0a0a0c" />
              </svg>
            </div>
            <div className="font-display text-[24px] font-extrabold tracking-[0.16em] text-ink-hi mt-3 select-all">{formatFriendCode(code)}</div>
            {profile?.handle && <div className="text-[12.5px] text-ink-dim select-all">@{profile.handle}</div>}
            <div className="grid grid-cols-2 gap-2 mt-3 w-full">
              <Btn variant="subtle" className="min-h-[44px] !px-2 whitespace-nowrap" icon={Copy} onClick={() => copy(formatFriendCode(code), "Friend code")}>
                Copy code
              </Btn>
              <Btn variant="subtle" className="min-h-[44px] !px-2 whitespace-nowrap" icon={Link2} onClick={() => copy(friendLink(code), "Friend link")}>
                Copy link
              </Btn>
            </div>
          </div>
        )}

        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void look(value);
          }}
        >
          <Input
            aria-label="Friend code, @handle or link"
            placeholder="Code, @handle or link"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            maxLength={100}
            value={value}
            className="min-h-[44px]"
            onChange={(e) => {
              asked.current++;
              setValue(e.target.value);
              setFound(null);
              setNote("");
            }}
            onPaste={(e) => {
              const text = e.clipboardData.getData("text").trim();
              if (!friendQueryIn(text)) return;
              e.preventDefault();
              setValue(text);
              void look(text);
            }}
          />
          <Btn type="submit" variant="glass" className="min-h-[44px]" disabled={!value.trim()}>
            Find
          </Btn>
        </form>

        <div aria-live="polite">
          {note && <p className="text-[12.5px] text-ink-dim">{note}</p>}
          {found && (
            <div className="flex items-center gap-3">
              <SocialAvatar person={found} />
              <span className="min-w-0 flex-1">
                <span className="block text-[13.5px] font-semibold text-ink-hi truncate">{found.displayName}</span>
                {found.handle && <span className="block text-[11.5px] text-ink-faint truncate">@{found.handle}</span>}
              </span>
              {action(found)}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
