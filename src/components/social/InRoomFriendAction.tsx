/** Add / Requested / Accept / Message beside a Room member, from what the store already holds. */
import { requireBridge } from "../../lib/bridge";
import { openChat } from "../../lib/social";
import { useSocial } from "../../stores/social";
import { Btn } from "../primitives";
import { friendAction } from "./FriendsPanel";

export function InRoomFriendAction({ userId, name }: { userId: string; name: string }) {
  // One word, so presence and typing don't redraw the member list.
  const relation = useSocial((s) => {
    const is = (p: { userId: string }): boolean => p.userId === userId;
    if (!s.ready || s.profile?.userId === userId || s.blocked.some(is)) return null;
    if (s.friends.some(is)) return "friends";
    if (s.incoming.some(is)) return "in";
    return s.outgoing.some(is) ? "out" : "none";
  });
  if (!relation) return null;
  const [words, label, go] = {
    friends: ["Message", `Message ${name}`, () => void openChat(userId)],
    in: ["Accept", `Accept ${name}'s friend request`, () => void friendAction(() => requireBridge().socialRespondFriendRequest(userId, true), "Couldn't answer the request")],
    out: ["Requested", `Friend request to ${name} sent`, undefined],
    none: ["Add friend", `Add ${name} as a friend`, () => void friendAction(() => requireBridge().socialSendFriendRequest(userId), "Couldn't send the request")],
  }[relation] as [string, string, (() => void) | undefined];
  return (
    <Btn variant="glass" size="sm" className="shrink-0 min-h-[44px] md:min-h-0" aria-label={label} disabled={!go} onClick={go}>
      {words}
    </Btn>
  );
}
