/** A friend's invite to their Room, in the banner stack: the newest first. */
import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, Radio, X } from "lucide-react";
import { askToJoin } from "../../lib/rooms";
import { acceptRoomInvite, declineRoomInvite, openChat } from "../../lib/social";
import { inRoom } from "../../stores/room";
import { useSocial } from "../../stores/social";
import { Badge, Btn } from "../primitives";
import { POPOVER_SHADOW, SoftShadow } from "../SoftShadow";
import { SocialAvatar } from "./FriendsPanel";

const ARROW = "w-11 h-11 md:w-7 md:h-7 rounded-md grid place-items-center hover:text-ink-hi hover:bg-ink-hi/[0.08] focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";

export function SocialInviteBanner() {
  const invites = useSocial((s) => s.roomInvites);
  const [picked, setPicked] = useState<string | null>(null);
  const [, expired] = useState(0);
  // Hidden here only: the invite isn't declined, and stays in the chat.
  const [hidden, setHidden] = useState<string[]>([]);
  const live = invites.filter((i) => i.expiresAtMs > Date.now() && !hidden.includes(i.inviteId)).sort((a, b) => b.expiresAtMs - a.expiresAtMs);
  const nextEnd = live.length ? live[live.length - 1].expiresAtMs : 0;

  useEffect(() => {
    if (!nextEnd) return;
    const timer = window.setTimeout(() => expired((n) => n + 1), nextEnd - Date.now());
    return () => window.clearTimeout(timer);
  }, [nextEnd]);

  if (!live.length) return null;
  const at = Math.max(0, live.findIndex((i) => i.inviteId === picked));
  const invite = live[at];
  const step = (by: number): void => setPicked(live[(at + by + live.length) % live.length].inviteId);
  const join = (): void => {
    const go = (): void => void acceptRoomInvite(invite);
    if (inRoom()) askToJoin(invite.roomCode, go);
    else go();
  };

  return (
    <div role="status" aria-live="polite" style={{ borderRadius: "16px" }} className="relative isolate w-[336px] surface-sheet p-3.5 animate-fade-in space-y-2.5">
      <SoftShadow shadows={POPOVER_SHADOW} radius={16} />
      <div className="flex items-center justify-between gap-2">
        <Badge icon={Radio}>Room invite</Badge>
        <div className="flex items-center gap-0.5 text-[11px] text-ink-faint tabular-nums">
        {live.length > 1 && (
          <>
            <button type="button" aria-label="Previous invite" className={ARROW} onClick={() => step(-1)}>
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <span>
              {at + 1}/{live.length}
            </span>
            <button type="button" aria-label="Next invite" className={ARROW} onClick={() => step(1)}>
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </>
        )}
          <button type="button" aria-label="Hide invite" className={ARROW} onClick={() => setHidden((h) => [...h, invite.inviteId])}>
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
      <div className="flex items-center gap-2.5">
        <SocialAvatar person={invite.inviter} />
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-bold text-ink-hi truncate">{invite.inviter.displayName}</div>
          <div className="text-[11.5px] text-ink-dim truncate">invites you to {invite.roomTitle || "a Room"}</div>
        </div>
      </div>
      <div className="flex items-center justify-end gap-1.5">
        <Btn variant="ghost" size="sm" className="min-h-[44px] md:min-h-0" onClick={() => void declineRoomInvite(invite)}>
          Decline
        </Btn>
        <Btn variant="glass" size="sm" className="min-h-[44px] md:min-h-0" onClick={() => void openChat(invite.inviter.userId)}>
          Chat
        </Btn>
        <Btn variant="white" size="sm" className="min-h-[44px] md:min-h-0" onClick={join}>
          Join
        </Btn>
      </div>
    </div>
  );
}
