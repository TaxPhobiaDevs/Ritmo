/**
 * Friends by what they are doing, the requests waiting and the people blocked.
 * Also the pieces the other Social screens share: the avatar with its status dot, and friendAction.
 */
import { MoreHorizontal, Users } from "lucide-react";
import { askToJoin, joinRoom } from "../../lib/rooms";
import { openChat, resyncSocial } from "../../lib/social";
import { requireBridge } from "../../lib/bridge";
import { ipcMessage } from "../../lib/spotify";
import { useRoom } from "../../stores/room";
import { useSocial } from "../../stores/social";
import { useUI } from "../../stores/ui";
import type { FriendPresence, SocialPerson } from "../../types";
import { RoomAvatar, type RoomAvatarSize } from "../RoomAvatar";
import { Btn, EmptyState, IconBtn } from "../primitives";

export type SocialStatus = FriendPresence["status"] | "idle";

/** Idle only counts for someone who is online and nothing more. */
export const statusOf = (presence?: FriendPresence): SocialStatus =>
  presence?.status === "online" && presence.idle ? "idle" : (presence?.status ?? "offline");

export const STATUS: Record<SocialStatus, { dot: string; label: string }> = {
  online: { dot: "bg-status-live", label: "Online" },
  idle: { dot: "bg-status-warn", label: "Idle" },
  listening: { dot: "bg-accent", label: "Listening" },
  in_room: { dot: "bg-accent", label: "In a Room" },
  offline: { dot: "bg-ink-hi/30", label: "Offline" },
};

export function SocialAvatar({
  person,
  status = "offline",
  size = "md",
}: {
  person: SocialPerson;
  status?: SocialStatus;
  size?: RoomAvatarSize;
}) {
  return (
    <span className="relative shrink-0 inline-flex">
      <RoomAvatar userId={person.userId} name={person.displayName} avatarUrl={person.avatarUrl} size={size} />
      {status !== "offline" && (
        <>
          <span aria-hidden className={`absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full ring-2 ring-canvas ${STATUS[status].dot}`} />
          <span className="sr-only">{STATUS[status].label}</span>
        </>
      )}
    </span>
  );
}

/** A friend request, removal or block. The server's notice refreshes the store; without live updates, read it again. */
export async function friendAction(ask: () => Promise<unknown>, fallback: string): Promise<boolean> {
  try {
    await ask();
    if (useSocial.getState().connection !== "connected") void resyncSocial();
    return true;
  } catch (err) {
    useUI.getState().toast(ipcMessage(err, fallback), "error");
    return false;
  }
}

export async function join(code: string): Promise<void> {
  const here = useRoom.getState().view.state?.code;
  const go = async (): Promise<void> => {
    // joinRoom says why it failed.
    if (here === code || (await joinRoom(code)).ok) useUI.getState().openRoom();
  };
  if (here && here !== code) askToJoin(code, () => void go());
  else await go();
}

export function friendMenu(friend: SocialPerson, x: number, y: number, roomCode?: string | null): void {
  const ask = (title: string, body: string, confirmLabel: string, run: () => Promise<unknown>, fallback: string): void =>
    useUI.getState().openDialog({ title, body, confirmLabel, danger: true, onConfirm: () => void friendAction(run, fallback) });
  useUI.getState().openContextMenu(x, y, [
    { label: "Message", action: () => void openChat(friend.userId) },
    ...(roomCode ? [{ label: "Join", action: () => void join(roomCode) }] : []),
    {
      label: "Remove friend",
      danger: true,
      separatorBefore: true,
      action: () =>
        ask("Remove friend", `Remove ${friend.displayName} from your friends?`, "Remove", () => requireBridge().socialRemoveFriend(friend.userId), "Couldn't remove them"),
    },
    {
      label: "Block",
      danger: true,
      action: () =>
        ask("Block", `Block ${friend.displayName}? You won't be able to message each other.`, "Block", () => requireBridge().socialBlockUser(friend.userId), "Couldn't block them"),
    },
  ]);
}

function Person({ person, detail, status, children }: { person: SocialPerson; detail?: string; status?: FriendPresence["status"]; children?: React.ReactNode }) {
  return (
    <li className="flex items-center gap-3 min-h-[56px] px-2">
      <SocialAvatar person={person} status={status} />
      <span className="min-w-0 flex-1">
        <span className="block text-[13.5px] font-semibold text-ink-hi truncate">{person.displayName}</span>
        {detail && <span className="block text-[11.5px] text-ink-faint truncate">{detail}</span>}
      </span>
      {children}
    </li>
  );
}

function Friend({ friend }: { friend: SocialPerson }) {
  const presence = useSocial((s) => s.presence[friend.userId]);
  const status = presence?.status ?? "offline";
  const detail =
    status === "listening" && presence?.track
      ? `${presence.track.title} · ${presence.track.artist}`
      : status === "in_room"
        ? (presence?.roomTitle ?? "In a Room")
        : friend.handle
          ? `@${friend.handle}`
          : undefined;
  const code = status === "in_room" ? presence?.roomCode : null;
  return (
    <li
      className="flex items-center gap-1 rounded-xl hover:bg-ink-hi/[0.05]"
      onContextMenu={(e) => {
        e.preventDefault();
        friendMenu(friend, e.clientX, e.clientY, code);
      }}
    >
      <button
        type="button"
        onClick={() => void openChat(friend.userId)}
        className="min-w-0 flex-1 flex items-center gap-3 min-h-[56px] px-2 rounded-xl text-left focus-visible:ring-2 focus-visible:ring-ink-hi/60"
      >
        <span className="sr-only">Message </span>
        <SocialAvatar person={friend} status={statusOf(presence)} />
        <span className="min-w-0 flex-1">
          <span className="block text-[13.5px] font-semibold text-ink-hi truncate">{friend.displayName}</span>
          {detail && <span className="block text-[11.5px] text-ink-faint truncate">{detail}</span>}
        </span>
      </button>
      {code && (
        <Btn variant="subtle" className="min-h-[44px]" onClick={() => void join(code)}>
          Join
        </Btn>
      )}
      <IconBtn
        icon={MoreHorizontal}
        title={`More for ${friend.displayName}`}
        className="min-w-[44px] min-h-[44px] grid place-items-center"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          friendMenu(friend, r.left, r.bottom, code);
        }}
      />
    </li>
  );
}

function Section({ title, show, children }: { title: string; show: number; children: React.ReactNode }) {
  if (!show) return null;
  return (
    <section aria-label={title} className="pt-3">
      <h3 className="px-2 pb-1 text-[11.5px] font-semibold text-ink-faint">{title}</h3>
      <ul>{children}</ul>
    </section>
  );
}

const GROUPS = [
  ["in_room", "In a Room"],
  ["listening", "Listening now"],
  ["online", "Online"],
  ["offline", "Offline"],
] as const;

export function FriendsPanel({ query = "" }: { query?: string }) {
  const friends = useSocial((s) => s.friends);
  const incoming = useSocial((s) => s.incoming);
  const outgoing = useSocial((s) => s.outgoing);
  const blocked = useSocial((s) => s.blocked);
  // Only who is in which group: a new poll that moves nobody doesn't draw the list again.
  useSocial((s) => s.friends.map((f) => statusOf(s.presence[f.userId])).join());
  const { presence } = useSocial.getState();

  const needle = query.trim().toLowerCase();
  const match = <T extends SocialPerson>(list: T[]): T[] =>
    needle ? list.filter((p) => `${p.displayName} @${p.handle ?? ""}`.toLowerCase().includes(needle)) : list;
  const shown = match(friends);
  const asking = match(incoming);
  const sent = match(outgoing);
  const barred = match(blocked);

  if (!shown.length && !asking.length && !sent.length && !barred.length) {
    return needle ? (
      <EmptyState icon={Users} title="No matches" />
    ) : (
      <EmptyState icon={Users} title="No friends yet" body="Add one with their friend code, @handle or link." />
    );
  }

  const respond = (userId: string, accept: boolean): void =>
    void friendAction(() => requireBridge().socialRespondFriendRequest(userId, accept), "Couldn't answer the request");

  return (
    <div className="pb-4">
      <Section title="Requests" show={asking.length}>
        {asking.map((p) => (
          <Person key={p.userId} person={p} detail={p.handle ? `@${p.handle}` : undefined}>
            <Btn variant="white" className="min-h-[44px]" onClick={() => respond(p.userId, true)}>
              Accept
            </Btn>
            <Btn variant="ghost" className="min-h-[44px]" onClick={() => respond(p.userId, false)}>
              Decline
            </Btn>
          </Person>
        ))}
      </Section>
      {GROUPS.map(([status, title]) => {
        const group = shown.filter((f) => (presence[f.userId]?.status ?? "offline") === status);
        return (
          <Section key={status} title={title} show={group.length}>
            {group.map((f) => (
              <Friend key={f.userId} friend={f} />
            ))}
          </Section>
        );
      })}
      <Section title="Sent requests" show={sent.length}>
        {sent.map((p) => (
          <Person key={p.userId} person={p} detail={p.handle ? `@${p.handle}` : undefined}>
            <Btn
              variant="ghost"
              className="min-h-[44px]"
              onClick={() => void friendAction(() => requireBridge().socialRemoveFriend(p.userId), "Couldn't cancel the request")}
            >
              Cancel
            </Btn>
          </Person>
        ))}
      </Section>
      <Section title="Blocked" show={barred.length}>
        {barred.map((p) => (
          <Person key={p.userId} person={p}>
            <Btn
              variant="ghost"
              className="min-h-[44px]"
              onClick={() => void friendAction(() => requireBridge().socialUnblockUser(p.userId), "Couldn't unblock them")}
            >
              Unblock
            </Btn>
          </Person>
        ))}
      </Section>
    </div>
  );
}
