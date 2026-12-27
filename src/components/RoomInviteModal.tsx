/**
 * Clean invite modal for Rooms: monospace code, animated copy feedback (Check ~1.5 s),
 * and a zero-dep local SVG QR code (unmounted when closed), built on the unified Modal primitive.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Link2, Lock } from "lucide-react";
import { inviteLink } from "../lib/roomSync";
import { qrSvgPath } from "../lib/qrSvg";
import { inviteFriend, watchPresence } from "../lib/social";
import { useRoom } from "../stores/room";
import { useSocial } from "../stores/social";
import { SocialAvatar } from "./social/FriendsPanel";
import { useUI } from "../stores/ui";
import { Btn, Modal } from "./primitives";
import { Tooltip } from "./Tooltip";

/** Mounted only while the window is open, so presence is watched only then. */
function InviteFriends({ disabled }: { disabled: boolean }) {
  const friends = useSocial((s) => s.friends);
  const presence = useSocial((s) => s.presence);
  const members = useRoom((s) => s.view.state?.members);
  const [asked, setAsked] = useState<Record<string, "sending" | "sent">>({});
  useEffect(() => watchPresence(), []);

  const online = (id: string): number => Number((presence[id]?.status ?? "offline") !== "offline");
  const here = new Set(members?.map((m) => m.userId));
  const list = friends.filter((f) => !here.has(f.userId)).sort((a, b) => online(b.userId) - online(a.userId));
  if (!list.length) return null;

  const invite = async (id: string): Promise<void> => {
    setAsked((a) => ({ ...a, [id]: "sending" }));
    const ok = await inviteFriend(id);
    setAsked(({ [id]: _, ...a }) => (ok ? { ...a, [id]: "sent" } : a));
  };

  return (
    <ul aria-label="Invite friends" className="max-h-[28vh] overflow-y-auto space-y-0.5">
      {list.map((f) => {
        const sent = asked[f.userId] === "sent";
        return (
          <li key={f.userId} className="flex items-center gap-3 min-h-[48px] px-1">
            <SocialAvatar person={f} />
            <span className="min-w-0 flex-1">
              <span className="block text-[13.5px] font-semibold text-ink-hi truncate">{f.displayName}</span>
              <span className="block text-[11.5px] text-ink-faint">{online(f.userId) ? "Online" : "Offline"}</span>
            </span>
            <Btn
              variant="glass"
              size="sm"
              className="min-h-[44px] md:min-h-0"
              aria-label={`${sent ? "Invited" : "Invite"} ${f.displayName}`}
              disabled={disabled || !!asked[f.userId]}
              onClick={() => void invite(f.userId)}
            >
              {sent ? "Invited" : "Invite"}
            </Btn>
          </li>
        );
      })}
    </ul>
  );
}

export function RoomInviteModal({
  open,
  code,
  title,
  locked,
  onClose,
}: {
  open: boolean;
  code: string;
  title?: string | null;
  locked?: boolean;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState<"link" | "code" | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!open) return;
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [open]);

  const host = useRoom((s) => s.view.me !== null && s.view.me === s.view.state?.hostId);
  const link = inviteLink(code);
  const qr = useMemo(() => (open ? qrSvgPath(link, 2) : null), [open, link]);

  const copyValue = (value: string, kind: "link" | "code"): void => {
    void navigator.clipboard
      .writeText(value)
      .then(() => {
        setCopied(kind);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          setCopied(null);
        }, 1500);
        useUI.getState().toast(kind === "link" ? "Invite link copied" : "Room code copied");
      })
      .catch(() => useUI.getState().toast(`Couldn't copy the ${kind}`, "error"));
  };

  return (
    <Modal
      open={open && qr !== null}
      onClose={onClose}
      title={title || "Listening Room"}
      subtitle="Invite listeners with the QR code, deep link, or 6-character code."
      ariaLabel="Invite to room"
      size="custom"
      className="w-[min(360px,calc(100vw-48px))]"
    >
      {qr && (
        <div className="max-h-full overflow-y-auto space-y-4">
          {locked && (
            <div className="flex items-center gap-2 rounded-xl bg-ink-hi/[0.05] border border-[var(--border-default)] px-3 py-2 text-[12px] text-ink-dim">
              <span aria-hidden className="w-1.5 h-1.5 rounded-full bg-status-warn shrink-0" />
              <Lock className="w-3.5 h-3.5 text-status-warn shrink-0" />
              <span>
                The room is locked. {host ? "Friends you invite here can still get in." : "Only the host can invite people."}
              </span>
            </div>
          )}

          <InviteFriends disabled={!!locked && !host} />

          <div className="flex flex-col items-center rounded-2xl bg-ink-hi/[0.035] border border-[var(--border-subtle)] p-4">
            <div className="p-2.5 rounded-xl bg-white shadow-sm">
              <svg
                width={168}
                height={168}
                viewBox={`0 0 ${qr.viewBoxSize} ${qr.viewBoxSize}`}
                shapeRendering="crispEdges"
                role="img"
                aria-label={`QR code for room ${code}`}
              >
                <rect width={qr.viewBoxSize} height={qr.viewBoxSize} fill="#ffffff" />
                <path d={qr.path} fill="#0a0a0c" />
              </svg>
            </div>
            <div className="font-display text-[28px] font-extrabold tracking-[0.24em] text-ink-hi mt-3.5 select-all pl-[0.24em]">
              {code}
            </div>
            <div className="text-[11.5px] text-ink-faint mt-0.5 font-mono truncate max-w-full">{link}</div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <Tooltip label="Copy invite deep link" className="flex w-full">
              <Btn
                variant="white"
                size="md"
                className="w-full"
                icon={copied === "link" ? Check : Link2}
                onClick={() => copyValue(link, "link")}
              >
                {copied === "link" ? "Copied" : "Copy link"}
              </Btn>
            </Tooltip>
            <Tooltip label="Copy 6-character room code" className="flex w-full">
              <Btn
                variant="glass"
                size="md"
                className="w-full"
                icon={copied === "code" ? Check : Copy}
                onClick={() => copyValue(code, "code")}
              >
                {copied === "code" ? "Copied" : "Copy code"}
              </Btn>
            </Tooltip>
          </div>
        </div>
      )}
    </Modal>
  );
}
