-- ============================================================
-- Migration 0011 — Friends, 1-to-1 chat, shared playlists, Room invites
-- ============================================================
-- Paste into Supabase → SQL Editor → Run, after 0002..0009. Safe to re-run
-- (idempotent), and app 2.0.1 keeps working after it: it only adds tables and
-- functions, and room_join / room_remove keep their signatures.
-- Run it BEFORE releasing the app version that has friends and chat.
--
-- What it adds, in the order below:
--   1. nine tables. Nobody reads or writes them directly: RLS is on, access is
--      revoked, and a policy says so ("only through the social functions")
--   2. helpers, callable by no one: they are for the functions below only
--   3. the group guard: two people with a block between them never end up in
--      the same conversation
--   4. the social_* functions the app calls: friends, blocks, presence, chat,
--      shared playlists, Room invites
--   5. room_join lets in someone the host invited, even when the room is
--      locked; room_remove takes that invite back
--   6. live updates: the server writes to each person's own topic "user:<id>",
--      and two friends with a chat open tell each other they're typing on
--      "chat-live:<conversation id>"
--   7. who may call what
--
-- Order of locks. Every function takes them in this order, so that two of them
-- can wait for each other but never both ways round (a deadlock):
--   1. the pair (social_lock_pair)     5. conversations
--   2. the caller's social_profiles    6. conversation_members
--   3. rooms                           7. messages
--   4. room_invitations
-- friendships and user_blocks are written only while holding the pair lock.

-- ---------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------
create table if not exists public.social_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  -- What people type to find someone: 8 characters, no look-alikes (no 0/O, 1/I/L).
  friend_code text not null unique check (friend_code ~ '^[A-HJKMNP-Z2-9]{8}$'),
  handle text unique check (handle ~ '^[a-z0-9_]{3,20}$'),
  show_online boolean not null default true,
  share_listening boolean not null default true,
  allow_room_invites boolean not null default true,
  created_at timestamptz not null default now()
);

-- One row per pair of people, whoever asked.
create table if not exists public.friendships (
  user_a uuid not null references auth.users(id) on delete cascade,
  user_b uuid not null references auth.users(id) on delete cascade,
  requester_id uuid not null references auth.users(id) on delete cascade,
  status text not null check (status in ('pending', 'accepted', 'declined')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(), -- when it got this status
  primary key (user_a, user_b),
  check (user_a < user_b),
  check (requester_id in (user_a, user_b))
);
create index if not exists friendships_user_b_idx on public.friendships (user_b);
create index if not exists friendships_requester_idx on public.friendships (requester_id);

-- Apart from friendships: each of the two can block the other, independently.
create table if not exists public.user_blocks (
  blocker_id uuid not null references auth.users(id) on delete cascade,
  blocked_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id),
  check (blocker_id <> blocked_id)
);
create index if not exists user_blocks_blocked_idx on public.user_blocks (blocked_id);

-- The last heartbeat. The room someone is in is read from room_members.
create table if not exists public.social_presence (
  user_id uuid primary key references auth.users(id) on delete cascade,
  track jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists public.conversations (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('dm', 'group')),
  dm_a uuid references auth.users(id) on delete cascade, -- the two people of a dm; null for a group
  dm_b uuid references auth.users(id) on delete cascade,
  title text,
  created_by uuid references auth.users(id) on delete set null,
  last_message_id uuid, -- no foreign key: messages already points here
  last_message_at timestamptz,
  last_message_preview text,
  last_message_sender uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (dm_a, dm_b),
  check (dm_a < dm_b),
  check ((kind = 'dm') = (dm_a is not null and dm_b is not null))
);
create index if not exists conversations_dm_b_idx on public.conversations (dm_b);
create index if not exists conversations_created_by_idx on public.conversations (created_by);
create index if not exists conversations_last_sender_idx on public.conversations (last_message_sender);

create table if not exists public.conversation_members (
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'member' check (role in ('owner', 'member')),
  joined_at timestamptz not null default now(),
  -- The last message read, as (created_at, id): the time alone can tie.
  last_read_at timestamptz,
  last_read_message_id uuid,
  primary key (conversation_id, user_id)
);
create index if not exists conversation_members_user_idx on public.conversation_members (user_id);

create table if not exists public.messages (
  id uuid primary key, -- chosen by the app, so that sending again can't store it twice
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  sender_id uuid not null references auth.users(id) on delete cascade,
  body text,
  attachment jsonb,
  reply_to_id uuid references public.messages(id) on delete set null,
  reactions jsonb not null default '{}'::jsonb, -- { emoji: [user id] }
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  edited_at timestamptz,
  deleted_at timestamptz
);
create index if not exists messages_conversation_idx on public.messages (conversation_id, created_at desc, id desc);
create index if not exists messages_sender_idx on public.messages (sender_id, created_at desc);
create index if not exists messages_share_idx on public.messages ((attachment->>'shareId')) where attachment->>'kind' = 'playlist_snapshot';
create index if not exists messages_reply_idx on public.messages (reply_to_id) where reply_to_id is not null;

create table if not exists public.shared_playlists (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  tracks jsonb not null,
  cover_thumbs jsonb not null,
  track_count int not null,
  total_duration_sec int not null,
  created_at timestamptz not null default now()
);
create index if not exists shared_playlists_owner_idx on public.shared_playlists (owner_id, created_at desc);

create table if not exists public.room_invitations (
  id uuid primary key default gen_random_uuid(),
  -- Null once the room is gone: no longer an invite, but it still counts towards the inviter's hourly limit.
  room_id uuid references public.rooms(id) on delete set null,
  inviter_id uuid not null references auth.users(id) on delete cascade,
  invitee_id uuid not null references auth.users(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'declined', 'expired')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '1 hour'
);
create unique index if not exists room_invitations_pending_idx on public.room_invitations (room_id, inviter_id, invitee_id) where status = 'pending';
create index if not exists room_invitations_room_idx on public.room_invitations (room_id, invitee_id);
create index if not exists room_invitations_inviter_idx on public.room_invitations (inviter_id, created_at desc);
create index if not exists room_invitations_invitee_idx on public.room_invitations (invitee_id, status);

-- No direct access, said twice: nothing granted, and a policy that lets no one
-- in (as 0005 does for rooms, which keeps the Security Advisor quiet).
do $$
declare
  t text;
begin
  foreach t in array array['social_profiles', 'friendships', 'user_blocks', 'social_presence', 'conversations',
    'conversation_members', 'messages', 'shared_playlists', 'room_invitations'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('drop policy if exists "only through the social functions" on public.%I', t);
    execute format('create policy "only through the social functions" on public.%I for all to anon, authenticated using (false) with check (false)', t);
  end loop;
end $$;

-- ---------------------------------------------------------------
-- 2. Helpers (revoked from everyone at the end of this file)
-- ---------------------------------------------------------------

-- A time as the app gets it: milliseconds.
create or replace function public.social_ms(p_at timestamptz) returns bigint
language sql stable security definer set search_path = '' as $$
  select (extract(epoch from p_at) * 1000)::bigint;
$$;

-- One at a time for everything between these two people. An advisory lock,
-- because a row lock can't guard a friendship or a block that isn't there yet.
create or replace function public.social_lock_pair(a uuid, b uuid) returns void
language sql volatile security definer set search_path = '' as $$
  select pg_advisory_xact_lock(hashtextextended('social:' || least(a, b)::text || ':' || greatest(a, b)::text, 0));
$$;

-- Makes someone's social profile, with a friend code of its own, if they have none.
create or replace function public.social_ensure_profile(p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  alphabet constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  new_code text;
  bytes bytea;
  i int;
begin
  if exists (select 1 from public.social_profiles where user_id = p_user) then return; end if;
  loop
    bytes := uuid_send(gen_random_uuid());
    new_code := '';
    -- Bytes 6 and 8 of a random uuid are partly fixed: 0-5, 9 and 10 aren't.
    foreach i in array array[0, 1, 2, 3, 4, 5, 9, 10] loop
      new_code := new_code || substr(alphabet, 1 + get_byte(bytes, i) % length(alphabet), 1);
    end loop;
    begin
      insert into public.social_profiles (user_id, friend_code) values (p_user, new_code)
      on conflict (user_id) do nothing;
      return;
    exception when unique_violation then
      -- that code is in use: draw another
    end;
  end loop;
end $$;

-- The caller's own profile row, locked: one write at a time per person, so
-- that limits (messages, playlists, invites, requests) count right.
create or replace function public.social_lock_me(p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.social_ensure_profile(p_user);
  perform 1 from public.social_profiles where user_id = p_user for update;
end $$;

-- Has either of the two blocked the other?
create or replace function public.social_is_blocked(a uuid, b uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.user_blocks
    where (blocker_id = a and blocked_id = b) or (blocker_id = b and blocked_id = a)
  );
$$;

create or replace function public.social_are_friends(a uuid, b uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.friendships
    where user_a = least(a, b) and user_b = greatest(a, b) and status = 'accepted'
  );
$$;

create or replace function public.social_friend_count(p_user uuid) returns bigint
language sql stable security definer set search_path = '' as $$
  select count(*) from public.friendships where p_user in (user_a, user_b) and status = 'accepted';
$$;

-- May this person write in this conversation? Its two people must be friends, with no block.
create or replace function public.social_can_message(p_conversation uuid, p_user uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.conversation_members m
    join public.conversations c on c.id = m.conversation_id
    where m.conversation_id = p_conversation and m.user_id = p_user and c.kind = 'dm'
      and public.social_are_friends(c.dm_a, c.dm_b) and not public.social_is_blocked(c.dm_a, c.dm_b)
  );
$$;

-- How somebody is shown to others (SocialPerson).
create or replace function public.social_person(p_user uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'userId', p_user,
    'displayName', public.room_member_name(p_user),
    'handle', (select handle from public.social_profiles where user_id = p_user),
    'avatarUrl', public.room_member_avatar(p_user)
  );
$$;

-- One's own profile (SocialProfile). The username is only ever suggested as a
-- handle: it isn't published until its owner says so.
create or replace function public.social_profile_json(p_user uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select public.social_person(p_user) || jsonb_build_object(
    'friendCode', s.friend_code,
    'suggestedHandle', (
      select p.username from public.profiles p
      where p.id = p_user and s.handle is null and p.username ~ '^[a-z0-9_]{3,20}$'
        and not exists (select 1 from public.social_profiles o where o.handle = p.username)
    ),
    'showOnline', s.show_online,
    'shareListening', s.share_listening,
    'allowRoomInvites', s.allow_room_invites
  )
  from public.social_profiles s where s.user_id = p_user;
$$;

-- A picture the app may load: none, or one on YouTube's or Google's image hosts.
-- Any other address could be used to see who opened a message, and from where.
create or replace function public.social_thumb_ok(p_url text) returns boolean
language sql immutable security definer set search_path = '' as $$
  select coalesce(p_url = '' or p_url ~* '^https://([a-z0-9-]+\.)*(ytimg|googleusercontent|ggpht)\.com(/[^[:space:]]*)?$', false);
$$;

-- A JSON text of p_min to p_max characters.
create or replace function public.social_text_ok(p_value jsonb, p_min int, p_max int) returns boolean
language sql immutable security definer set search_path = '' as $$
  select coalesce(jsonb_typeof(p_value) = 'string' and char_length(p_value #>> '{}') between p_min and p_max, false);
$$;

-- A song that may be shown to friends: pictures as above, and nothing about who
-- added it or where it is on somebody's computer.
create or replace function public.social_track_ok(p_track jsonb) returns boolean
language sql immutable security definer set search_path = '' as $$
  select coalesce(
    public.room_song_ok(p_track)
    and not (p_track ?| array['addedBy', 'localPath'])
    and public.social_text_ok(p_track->'title', 1, 300) and public.social_text_ok(p_track->'artist', 0, 300)
    and public.social_thumb_ok(p_track->>'thumb')
    and public.social_thumb_ok(coalesce(p_track->>'artistImage', '')), false);
$$;

-- What the app may attach to a message (SocialAttachment). Not a room_invite:
-- only social_invite_to_room makes those.
-- Numbers are compared as JSON, so nothing sent can make a cast fail.
create or replace function public.social_attachment_ok(p_att jsonb) returns boolean
language sql immutable security definer set search_path = '' as $$
  select coalesce(octet_length(p_att::text) <= 8192 and case p_att->>'kind'
    when 'track' then public.social_track_ok(p_att->'track')
    when 'album' then p_att->>'browseId' ~ '^[A-Za-z0-9_-]{1,128}$'
      and public.social_text_ok(p_att->'title', 1, 300) and public.social_text_ok(p_att->'artist', 0, 300)
      and (not p_att ? 'year' or public.social_text_ok(p_att->'year', 0, 20))
      and public.social_thumb_ok(p_att->>'thumb')
    when 'artist' then p_att->>'browseId' ~ '^[A-Za-z0-9_-]{1,128}$'
      and public.social_text_ok(p_att->'name', 1, 300)
      and public.social_thumb_ok(p_att->>'thumb')
    when 'yt_playlist' then p_att->>'browseId' ~ '^[A-Za-z0-9_-]{1,128}$'
      and public.social_text_ok(p_att->'title', 1, 300)
      and (not p_att ? 'subtitle' or public.social_text_ok(p_att->'subtitle', 0, 300))
      and public.social_thumb_ok(p_att->>'thumb')
    when 'podcast' then p_att->>'browseId' ~ '^[A-Za-z0-9_-]{1,128}$'
      and public.social_text_ok(p_att->'title', 1, 300) and public.social_text_ok(p_att->'author', 0, 300)
      and public.social_thumb_ok(p_att->>'thumb')
    -- The rest of this card comes from the shared playlist itself (social_send_message).
    when 'playlist_snapshot' then p_att->>'shareId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    when 'replay_snapshot' then public.social_text_ok(p_att->'periodLabel', 1, 100)
      and p_att->'totalMs' between '0'::jsonb and '1000000000000000'::jsonb and jsonb_typeof(p_att->'totalMs') = 'number'
      and p_att->'plays' between '0'::jsonb and '1000000000'::jsonb and jsonb_typeof(p_att->'plays') = 'number'
      and (coalesce(jsonb_typeof(p_att->'topTrack'), 'null') = 'null' or (
        public.social_text_ok(p_att->'topTrack'->'title', 1, 300) and public.social_text_ok(p_att->'topTrack'->'artist', 0, 300)
        and public.social_thumb_ok(p_att->'topTrack'->>'thumb')))
      and (coalesce(jsonb_typeof(p_att->'topArtist'), 'null') = 'null' or (
        public.social_text_ok(p_att->'topArtist'->'name', 1, 300) and public.social_thumb_ok(p_att->'topArtist'->>'thumb')))
      and (coalesce(jsonb_typeof(p_att->'topAlbum'), 'null') = 'null' or (
        public.social_text_ok(p_att->'topAlbum'->'name', 1, 300) and public.social_text_ok(p_att->'topAlbum'->'artist', 0, 300)
        and public.social_thumb_ok(p_att->'topAlbum'->>'thumb')))
    else false
  end, false);
$$;

-- A message's text, trimmed (null when there is none). Line breaks are fine;
-- [[:cntrl:]] would refuse them too, so the other control characters are listed.
create or replace function public.social_body(p_body text) returns text
language plpgsql immutable security definer set search_path = '' as $$
declare
  v_body text := nullif(btrim(p_body, E' \n'), '');
begin
  if char_length(v_body) > 1000 then raise exception 'A message is 1 to 1000 characters'; end if;
  if v_body ~ E'[\\x01-\\x09\\x0b-\\x1f\\x7f]' then raise exception 'That message has characters that can''t be sent'; end if;
  return v_body;
end $$;

-- One line about a message, for the chat list and for quotes.
create or replace function public.social_message_preview(p_body text, p_attachment jsonb, p_deleted boolean) returns text
language sql immutable security definer set search_path = '' as $$
  select case
    when p_deleted then 'Message deleted'
    when p_body is not null then left(replace(p_body, E'\n', ' '), 120)
    else case p_attachment->>'kind'
      when 'track' then 'Shared a song'
      when 'album' then 'Shared an album'
      when 'artist' then 'Shared an artist'
      when 'yt_playlist' then 'Shared a playlist'
      when 'playlist_snapshot' then 'Shared a playlist'
      when 'podcast' then 'Shared a podcast'
      when 'room_invite' then 'Room invite'
      when 'replay_snapshot' then 'Shared a Replay'
    end
  end;
$$;

-- A message as the app shows it (ChatMessage). The quote is made here, when it's
-- read, so quoting a message that was deleted since shows that it was.
create or replace function public.social_message_json(p_message uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', m.id,
    'conversationId', m.conversation_id,
    'senderId', m.sender_id,
    'body', m.body,
    'attachment', m.attachment,
    'replyTo', (
      select jsonb_build_object('id', q.id, 'senderId', q.sender_id,
        'preview', public.social_message_preview(q.body, q.attachment, q.deleted_at is not null))
      from public.messages q where q.id = m.reply_to_id
    ),
    'reactions', m.reactions,
    'createdAtMs', public.social_ms(m.created_at),
    'updatedAtMs', public.social_ms(m.updated_at),
    'editedAtMs', public.social_ms(m.edited_at),
    'deletedAtMs', public.social_ms(m.deleted_at)
  )
  from public.messages m where m.id = p_message;
$$;

-- What the chat list needs to know about the last message (ConversationHead).
create or replace function public.social_conversation_head(p_conversation uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', c.id,
    'lastMessageId', c.last_message_id,
    'lastMessagePreview', c.last_message_preview,
    'lastMessageAtMs', public.social_ms(c.last_message_at),
    'lastMessageSenderId', c.last_message_sender
  )
  from public.conversations c where c.id = p_conversation;
$$;

-- A dm as p_for sees it in the chat list (ConversationSummary).
create or replace function public.social_conversation_json(p_conversation uuid, p_for uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select public.social_conversation_head(c.id) || jsonb_build_object(
    'kind', c.kind,
    'peer', public.social_person(peer.user_id),
    'canMessage', can.message,
    -- Up to 100. The coalesce stands for "nothing read yet" and, unlike an "or", can use the index.
    'unreadCount', (
      select count(*) from (
        select 1 from public.messages m
        where m.conversation_id = c.id and m.sender_id <> p_for and m.deleted_at is null
          and (m.created_at, m.id) > (coalesce(me.last_read_at, '-infinity'), coalesce(me.last_read_message_id, '00000000-0000-0000-0000-000000000000'))
        limit 100
      ) unread
    ),
    'peerLastReadAtMs', case when can.message then public.social_ms(peer.last_read_at) end
  )
  from public.conversations c
  join public.conversation_members me on me.conversation_id = c.id and me.user_id = p_for
  join public.conversation_members peer on peer.conversation_id = c.id and peer.user_id <> p_for
  cross join lateral (select public.social_can_message(c.id, p_for) as message) can
  where c.id = p_conversation and c.kind = 'dm';
$$;

-- A shared playlist's card (the playlist_snapshot attachment).
create or replace function public.social_share_card(p_share uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('kind', 'playlist_snapshot', 'shareId', s.id, 'name', s.name,
    'trackCount', s.track_count, 'totalDurationSec', s.total_duration_sec, 'coverThumbs', s.cover_thumbs)
  from public.shared_playlists s where s.id = p_share;
$$;

-- A Room invite as the invited person sees it (RoomFriendInvite).
create or replace function public.social_invite_json(p_invite uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('inviteId', i.id, 'inviter', public.social_person(i.inviter_id),
    'roomCode', r.code, 'roomTitle', r.title, 'locked', r.locked, 'expiresAtMs', public.social_ms(i.expires_at))
  from public.room_invitations i join public.rooms r on r.id = i.room_id
  where i.id = p_invite;
$$;

-- Tells one person something, on all their devices. If Realtime is down the
-- change still stands: the app catches up when it next asks.
create or replace function public.social_notify(p_user uuid, p_event text, p_payload jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform realtime.send(p_payload, p_event, 'user:' || p_user::text, true);
exception when others then
  raise warning 'social broadcast failed: %', sqlerrm;
end $$;

-- Tells everyone in the conversation, the sender's other devices included,
-- about a message: 'new', 'edit', 'delete' or 'reaction'. Nothing crosses a
-- block: one's own message can still be deleted then, and only oneself hears it.
create or replace function public.social_notify_message(p_message uuid, p_change text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  m public.messages;
  v_payload jsonb;
begin
  select * into m from public.messages where id = p_message;
  v_payload := jsonb_build_object('change', p_change, 'message', public.social_message_json(m.id),
    'conversation', public.social_conversation_head(m.conversation_id));
  perform public.social_notify(user_id, 'message', v_payload)
  from public.conversation_members
  where conversation_id = m.conversation_id and not public.social_is_blocked(user_id, m.sender_id);
end $$;

-- The two people's dm, made if they have none. The caller holds the pair lock.
create or replace function public.social_dm(a uuid, b uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  select id into v_id from public.conversations where dm_a = least(a, b) and dm_b = greatest(a, b);
  if v_id is null then
    insert into public.conversations (kind, dm_a, dm_b, created_by) values ('dm', least(a, b), greatest(a, b), a) returning id into v_id;
    insert into public.conversation_members (conversation_id, user_id) values (v_id, a), (v_id, b);
  end if;
  return v_id;
end $$;

-- Stores a message that has been checked, makes it the conversation's last, and
-- tells everyone in it. For sending and for Room invites.
create or replace function public.social_post_message(
  p_message_id uuid, p_conversation uuid, p_sender uuid, p_body text, p_attachment jsonb, p_reply_to uuid
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  c public.conversations;
  v_at timestamptz;
begin
  select * into c from public.conversations where id = p_conversation for update;
  -- Asked after the lock: whoever unfriends or blocks takes it too, so either
  -- this message was sent before that, or it's refused.
  if not public.social_can_message(p_conversation, p_sender) then raise exception 'You can''t message this person'; end if;
  if p_reply_to is not null and not exists (select 1 from public.messages where id = p_reply_to and conversation_id = p_conversation) then
    raise exception 'That message isn''t in this chat';
  end if;
  -- Always after the last message, in whole milliseconds. Not now(): that's when
  -- the transaction began, which can be before a message someone has already read.
  v_at := greatest(date_trunc('milliseconds', clock_timestamp()), c.last_message_at + interval '1 millisecond');
  insert into public.messages (id, conversation_id, sender_id, body, attachment, reply_to_id, created_at, updated_at)
  values (p_message_id, p_conversation, p_sender, p_body, p_attachment, p_reply_to, v_at, v_at);
  update public.conversations set
    last_message_id = p_message_id,
    last_message_at = v_at,
    last_message_preview = public.social_message_preview(p_body, p_attachment, false),
    last_message_sender = p_sender
  where id = p_conversation;
  perform public.social_notify_message(p_message_id, 'new');
  return public.social_message_json(p_message_id);
end $$;

-- ---------------------------------------------------------------
-- 3. The group guard
-- ---------------------------------------------------------------
create or replace function public.social_guard_member() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  -- One at a time: two people added at the same moment wouldn't see each other.
  perform 1 from public.conversations where id = new.conversation_id for update;
  if exists (
    select 1 from public.conversation_members m
    where m.conversation_id = new.conversation_id and m.user_id <> new.user_id
      and public.social_is_blocked(m.user_id, new.user_id)
  ) then
    raise exception 'Can''t add this person';
  end if;
  return new;
end $$;

drop trigger if exists social_guard_member on public.conversation_members;
create trigger social_guard_member
  before insert or update of user_id on public.conversation_members
  for each row execute function public.social_guard_member();

-- ---------------------------------------------------------------
-- 4. The functions the app calls
-- ---------------------------------------------------------------

-- Everything about friends at once: one's profile, friends, requests, blocks, Room invites.
create or replace function public.social_bootstrap() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
begin
  if me is null then raise exception 'Sign in first'; end if;
  perform public.social_ensure_profile(me);
  return (
    with mine as (
      select case when user_a = me then user_b else user_a end as other, requester_id, status, updated_at
      from public.friendships where me in (user_a, user_b)
    )
    select jsonb_build_object(
      'profile', public.social_profile_json(me),
      'friends', coalesce((
        select jsonb_agg(public.social_person(other) || jsonb_build_object('sinceMs', public.social_ms(updated_at)) order by updated_at desc, other)
        from mine where status = 'accepted'), '[]'::jsonb),
      'incoming', coalesce((
        select jsonb_agg(public.social_person(other) || jsonb_build_object('createdAtMs', public.social_ms(updated_at)) order by updated_at desc, other)
        from mine where status = 'pending' and requester_id <> me), '[]'::jsonb),
      'outgoing', coalesce((
        select jsonb_agg(public.social_person(other) || jsonb_build_object('createdAtMs', public.social_ms(updated_at)) order by updated_at desc, other)
        from mine where status = 'pending' and requester_id = me), '[]'::jsonb),
      'blocked', coalesce((
        select jsonb_agg(public.social_person(b.blocked_id) order by b.created_at desc, b.blocked_id)
        from public.user_blocks b where b.blocker_id = me), '[]'::jsonb),
      'roomInvites', coalesce((
        select jsonb_agg(public.social_invite_json(i.id) order by i.created_at desc, i.id)
        from public.room_invitations i join public.rooms r on r.id = i.room_id
        where i.invitee_id = me and i.status = 'pending' and i.expires_at > now() and r.expires_at > now()
          and public.social_are_friends(me, i.inviter_id)), '[]'::jsonb)
    )
  );
end $$;

-- Changes one's handle or settings. Null leaves a thing as it is; an empty handle clears it.
create or replace function public.social_update_profile(
  p_handle text default null, p_show_online boolean default null,
  p_share_listening boolean default null, p_allow_room_invites boolean default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  v_handle text := nullif(lower(btrim(p_handle)), '');
begin
  if me is null then raise exception 'Sign in first'; end if;
  if v_handle !~ '^[a-z0-9_]{3,20}$' then raise exception 'A name is 3 to 20 letters, numbers or underscores'; end if;
  perform public.social_lock_me(me);
  -- Nobody gets to look like the owner of a username.
  if exists (select 1 from public.profiles where username = v_handle and id <> me) then raise exception 'That name is taken'; end if;
  update public.social_profiles set
    handle = case when p_handle is null then handle else v_handle end,
    show_online = coalesce(p_show_online, show_online),
    share_listening = coalesce(p_share_listening, share_listening),
    allow_room_invites = coalesce(p_allow_room_invites, allow_room_invites)
  where user_id = me;
  return public.social_profile_json(me);
exception when unique_violation then
  raise exception 'That name is taken';
end $$;

-- Finds one person by their exact friend code or handle; null when there's no such person.
create or replace function public.social_lookup_user(p_query text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  v_query text := btrim(p_query);
  v_user uuid;
begin
  if me is null then raise exception 'Sign in first'; end if;
  if left(v_query, 1) <> '@' then
    select user_id into v_user from public.social_profiles where friend_code = upper(regexp_replace(v_query, '[\s-]', '', 'g'));
  end if;
  if v_user is null then
    select user_id into v_user from public.social_profiles where handle = lower(regexp_replace(v_query, '^@', ''));
  end if;
  if v_user is null or public.social_is_blocked(me, v_user) then return null; end if;
  return public.social_person(v_user) || jsonb_build_object('relation', case
    when v_user = me then 'self'
    else coalesce((
      select case when status = 'accepted' then 'friends' when requester_id = me then 'pending_out' else 'pending_in' end
      from public.friendships
      where user_a = least(me, v_user) and user_b = greatest(me, v_user) and status <> 'declined'), 'none')
  end);
end $$;

-- Accepts or declines a request.
create or replace function public.social_respond_friend_request(p_requester uuid, p_accept boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
begin
  if me is null then raise exception 'Sign in first'; end if;
  perform public.social_lock_pair(me, p_requester);
  perform public.social_lock_me(me);
  if not exists (
    select 1 from public.friendships
    where user_a = least(me, p_requester) and user_b = greatest(me, p_requester) and status = 'pending' and requester_id = p_requester
  ) then
    raise exception 'That request is no longer there';
  end if;
  if p_accept and public.social_friend_count(me) >= 500 then raise exception 'You can have up to 500 friends'; end if;
  -- Counted without the requester's lock: several people accepting at once can take them one or two over.
  if p_accept and public.social_friend_count(p_requester) >= 500 then raise exception 'They can''t add more friends right now'; end if;
  update public.friendships set status = case when p_accept then 'accepted' else 'declined' end, updated_at = now()
  where user_a = least(me, p_requester) and user_b = greatest(me, p_requester);
  perform public.social_notify(me, 'state_changed', '{}'::jsonb);
  perform public.social_notify(p_requester, 'state_changed', '{}'::jsonb);
end $$;

-- Asks somebody to be friends. If they had already asked, you're friends now.
create or replace function public.social_send_friend_request(p_target uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  f public.friendships;
begin
  if me is null then raise exception 'Sign in first'; end if;
  if p_target is null or p_target = me or not exists (select 1 from auth.users where id = p_target) then
    raise exception 'Couldn''t find that person';
  end if;
  perform public.social_lock_pair(me, p_target);
  -- Theirs may be missing (they may be on an older app). The two are made in
  -- the order of their ids: three people asking each other in a ring would
  -- otherwise wait for each other's new rows.
  if p_target < me then
    perform public.social_ensure_profile(p_target);
    perform public.social_lock_me(me);
  else
    perform public.social_lock_me(me);
    perform public.social_ensure_profile(p_target);
  end if;
  if public.social_is_blocked(me, p_target) then raise exception 'Couldn''t find that person'; end if;

  select * into f from public.friendships where user_a = least(me, p_target) and user_b = greatest(me, p_target);
  if f.status = 'accepted' then return '{"relation": "friends"}'::jsonb; end if;
  if f.status = 'pending' and f.requester_id = me then return '{"relation": "pending_out"}'::jsonb; end if;
  if f.status = 'pending' then
    perform public.social_respond_friend_request(p_target, true);
    return '{"relation": "friends"}'::jsonb;
  end if;
  if f.status = 'declined' and f.requester_id = me and f.updated_at > now() - interval '7 days' then
    raise exception 'You can ask again in a few days';
  end if;
  if public.social_friend_count(me) >= 500 then raise exception 'You can have up to 500 friends'; end if;
  if (select count(*) from public.friendships where requester_id = me and status = 'pending') >= 50 then
    raise exception 'You have too many requests waiting';
  end if;
  insert into public.friendships (user_a, user_b, requester_id, status)
  values (least(me, p_target), greatest(me, p_target), me, 'pending')
  on conflict (user_a, user_b) do update set requester_id = me, status = 'pending', created_at = now(), updated_at = now();
  perform public.social_notify(me, 'state_changed', '{}'::jsonb);
  perform public.social_notify(p_target, 'state_changed', '{}'::jsonb);
  return '{"relation": "pending_out"}'::jsonb;
end $$;

-- Ends a friendship, or takes back a request. A declined request stays: it's
-- what keeps its sender from asking again at once.
create or replace function public.social_remove_friend(p_other uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
begin
  if me is null then raise exception 'Sign in first'; end if;
  perform public.social_lock_pair(me, p_other);
  -- Waits for a message being sent; the next one is refused.
  perform 1 from public.conversations where dm_a = least(me, p_other) and dm_b = greatest(me, p_other) for update;
  delete from public.friendships where user_a = least(me, p_other) and user_b = greatest(me, p_other) and status <> 'declined';
  if found then
    perform public.social_notify(me, 'state_changed', '{}'::jsonb);
    perform public.social_notify(p_other, 'state_changed', '{}'::jsonb);
  end if;
end $$;

-- Blocks somebody. It ends the friendship, and Room invites count only between
-- friends. To them it looks like being unfriended.
create or replace function public.social_block_user(p_target uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
begin
  if me is null then raise exception 'Sign in first'; end if;
  if p_target is null or p_target = me or not exists (select 1 from auth.users where id = p_target) then
    raise exception 'Couldn''t find that person';
  end if;
  perform public.social_lock_pair(me, p_target);
  perform 1 from public.conversations where dm_a = least(me, p_target) and dm_b = greatest(me, p_target) for update;
  insert into public.user_blocks (blocker_id, blocked_id) values (me, p_target) on conflict do nothing;
  delete from public.friendships where user_a = least(me, p_target) and user_b = greatest(me, p_target) and status <> 'declined';
  -- They hear of it only if they lost something by it: otherwise the event alone would tell them.
  if found then perform public.social_notify(p_target, 'state_changed', '{}'::jsonb); end if;
  perform public.social_notify(me, 'state_changed', '{}'::jsonb);
end $$;

-- Takes one's own block back. The friendship doesn't come back with it.
create or replace function public.social_unblock_user(p_target uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
begin
  if me is null then raise exception 'Sign in first'; end if;
  perform public.social_lock_pair(me, p_target);
  delete from public.user_blocks where blocker_id = me and blocked_id = p_target;
  if found then perform public.social_notify(me, 'state_changed', '{}'::jsonb); end if;
end $$;

-- "I'm here, and this is playing", or "I'm gone".
create or replace function public.social_heartbeat(p_online boolean, p_track jsonb default null) returns void
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  v_track jsonb := case when public.social_track_ok(p_track) then p_track end;
begin
  if me is null then raise exception 'Sign in first'; end if;
  if p_online is not true then
    delete from public.social_presence where user_id = me;
    return;
  end if;
  insert into public.social_presence (user_id, track) values (me, v_track)
  on conflict (user_id) do update set track = v_track, updated_at = now();
end $$;

-- What each friend is doing, as far as they share it (FriendPresence[]).
create or replace function public.social_friends_presence() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
begin
  if me is null then raise exception 'Sign in first'; end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'userId', f.id,
      'status', case
        when not s.online then 'offline'
        when not s.sharing then 'online'
        when r.id is not null then 'in_room'
        when p.track is not null then 'listening'
        else 'online'
      end,
      'track', case when s.sharing then p.track end,
      -- The code only where it lets a friend in: the friend's own room, open and with a place left.
      'roomCode', case when s.sharing and r.host_id = f.id and not r.locked
        and (select count(*) from public.room_members m where m.room_id = r.id) < r.max_members then r.code end,
      'roomTitle', case when s.sharing then r.title end,
      'updatedAtMs', case when s.online then public.social_ms(p.updated_at) else 0 end
    ) order by f.id), '[]'::jsonb)
    from (
      select case when user_a = me then user_b else user_a end as id
      from public.friendships where me in (user_a, user_b) and status = 'accepted'
    ) f
    left join public.social_profiles sp on sp.user_id = f.id
    left join public.social_presence p on p.user_id = f.id
    cross join lateral (
      select v.online, v.online and coalesce(sp.share_listening, true) as sharing
      from (select coalesce(sp.show_online, true) and coalesce(p.updated_at > now() - interval '150 seconds', false) as online) v
    ) s
    left join lateral (
      select rooms.* from public.room_members m join public.rooms on rooms.id = m.room_id
      where m.user_id = f.id and rooms.expires_at > now() limit 1
    ) r on true
  );
end $$;

-- The chat with a friend, made the first time.
create or replace function public.social_open_dm(p_friend uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  v_id uuid;
begin
  if me is null then raise exception 'Sign in first'; end if;
  perform public.social_lock_pair(me, p_friend);
  if not public.social_are_friends(me, p_friend) or public.social_is_blocked(me, p_friend) then
    raise exception 'You can''t message this person';
  end if;
  -- In two steps: in one, the second function wouldn't see the chat the first just made.
  v_id := public.social_dm(me, p_friend);
  return public.social_conversation_json(v_id, me);
end $$;

-- One's chats, newest first, without those with people one has blocked, and
-- without those somebody else opened but hasn't written in yet.
create or replace function public.social_list_conversations() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
begin
  if me is null then raise exception 'Sign in first'; end if;
  return (
    select coalesce(jsonb_agg(public.social_conversation_json(newest.id, me) order by newest.at desc, newest.id), '[]'::jsonb)
    from (
      select c.id, coalesce(c.last_message_at, c.created_at) as at
      from public.conversation_members m join public.conversations c on c.id = m.conversation_id
      where m.user_id = me and c.kind = 'dm' and (c.last_message_id is not null or c.created_by = me)
        and not exists (select 1 from public.user_blocks b where b.blocker_id = me and b.blocked_id in (c.dm_a, c.dm_b))
      order by at desc, c.id limit 200
    ) newest
  );
end $$;

-- A page of a chat, oldest first: the newest messages, or those before p_before_id.
create or replace function public.social_get_messages(p_conversation uuid, p_before_id uuid default null, p_limit int default 40) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  v_limit int := least(greatest(coalesce(p_limit, 40), 1), 100);
  v_before timestamptz;
begin
  if me is null then raise exception 'Sign in first'; end if;
  if p_before_id is not null then
    select created_at into v_before from public.messages where id = p_before_id and conversation_id = p_conversation;
  end if;
  if not exists (select 1 from public.conversation_members where conversation_id = p_conversation and user_id = me)
     or (p_before_id is not null and v_before is null) then
    raise exception 'That chat isn''t available';
  end if;
  return (
    select jsonb_build_object(
      'messages', coalesce(jsonb_agg(public.social_message_json(page.id) order by page.n desc) filter (where page.n <= v_limit), '[]'::jsonb),
      'hasMore', count(*) > v_limit
    )
    from (
      -- One more than asked for, to know whether there are more.
      select m.id, row_number() over (order by m.created_at desc, m.id desc) as n
      from public.messages m
      where m.conversation_id = p_conversation
        and (m.created_at, m.id) < (coalesce(v_before, 'infinity'), coalesce(p_before_id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'))
      order by m.created_at desc, m.id desc limit v_limit + 1
    ) page
  );
end $$;

-- Sends a message. The app chooses its id, and sending the same one again
-- (the answer got lost) gives back the stored message.
create or replace function public.social_send_message(
  p_message_id uuid, p_conversation uuid, p_body text default null, p_attachment jsonb default null, p_reply_to uuid default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  m public.messages;
  v_body text;
  v_attachment jsonb := nullif(p_attachment, 'null'::jsonb);
begin
  if me is null then raise exception 'Sign in first'; end if;
  perform public.social_lock_me(me);
  select * into m from public.messages where id = p_message_id;
  if found then
    if m.sender_id <> me or m.conversation_id is distinct from p_conversation then raise exception 'Message id already used'; end if;
    return public.social_message_json(m.id);
  end if;
  v_body := public.social_body(p_body);
  if v_body is null and v_attachment is null then raise exception 'A message is 1 to 1000 characters'; end if;
  if v_attachment is not null then
    if not public.social_attachment_ok(v_attachment) then raise exception 'That can''t be shared'; end if;
    if v_attachment->>'kind' = 'playlist_snapshot' then
      -- Name, songs, length and covers as they are, whatever the app said.
      select public.social_share_card(id) into v_attachment from public.shared_playlists
      where id = (v_attachment->>'shareId')::uuid and owner_id = me;
      if not found then raise exception 'That can''t be shared'; end if;
    end if;
  end if;
  if (select count(*) from public.messages where sender_id = me and created_at > clock_timestamp() - interval '10 seconds') >= 20 then
    raise exception 'You''re sending messages too fast';
  end if;
  return public.social_post_message(p_message_id, p_conversation, me, v_body, v_attachment, p_reply_to);
end $$;

-- Changes the text of one's own message.
create or replace function public.social_edit_message(p_message_id uuid, p_body text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  m public.messages;
  v_body text := public.social_body(p_body);
  v_at timestamptz;
begin
  if me is null then raise exception 'Sign in first'; end if;
  if v_body is null then raise exception 'A message is 1 to 1000 characters'; end if;
  select * into m from public.messages where id = p_message_id and sender_id = me;
  if not found then raise exception 'You can only change your own messages'; end if;
  perform 1 from public.conversations where id = m.conversation_id for update;
  if not public.social_can_message(m.conversation_id, me) then raise exception 'You can''t message this person'; end if;
  select * into m from public.messages where id = p_message_id for update;
  if m.deleted_at is not null then raise exception 'That message was deleted'; end if;
  v_at := greatest(date_trunc('milliseconds', clock_timestamp()), m.updated_at + interval '1 millisecond');
  update public.messages set body = v_body, edited_at = v_at, updated_at = v_at where id = m.id;
  update public.conversations set last_message_preview = public.social_message_preview(v_body, m.attachment, false)
  where id = m.conversation_id and last_message_id = m.id;
  perform public.social_notify_message(m.id, 'edit');
  return public.social_message_json(m.id);
end $$;

-- Deletes one's own message, always: also after being unfriended or blocked.
create or replace function public.social_delete_message(p_message_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  m public.messages;
  v_at timestamptz;
begin
  if me is null then raise exception 'Sign in first'; end if;
  select * into m from public.messages where id = p_message_id and sender_id = me;
  if not found then raise exception 'You can only delete your own messages'; end if;
  perform 1 from public.conversations where id = m.conversation_id for update;
  select * into m from public.messages where id = p_message_id for update;
  if m.deleted_at is null then
    v_at := greatest(date_trunc('milliseconds', clock_timestamp()), m.updated_at + interval '1 millisecond');
    update public.messages set body = null, attachment = null, reactions = '{}'::jsonb, deleted_at = v_at, updated_at = v_at where id = m.id;
    update public.conversations set last_message_preview = public.social_message_preview(null, null, true)
    where id = m.conversation_id and last_message_id = m.id;
    perform public.social_notify_message(m.id, 'delete');
  end if;
  return public.social_message_json(m.id);
end $$;

-- Adds one's reaction to a message, or takes it back.
create or replace function public.social_toggle_reaction(p_message_id uuid, p_emoji text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  m public.messages;
  v_users jsonb;
begin
  if me is null then raise exception 'Sign in first'; end if;
  if p_emoji is null or p_emoji <> all (array['❤️', '🔥', '🎵', '😂', '👀', '👍']) then raise exception 'Not a reaction'; end if;
  select * into m from public.messages where id = p_message_id;
  perform 1 from public.conversations where id = m.conversation_id for update;
  if not public.social_can_message(m.conversation_id, me) then raise exception 'You can''t message this person'; end if;
  select * into m from public.messages where id = p_message_id for update;
  if m.deleted_at is not null then raise exception 'That message was deleted'; end if;
  v_users := coalesce(m.reactions->p_emoji, '[]'::jsonb);
  v_users := case when v_users ? me::text then v_users - me::text else v_users || to_jsonb(me::text) end;
  update public.messages set
    reactions = case when v_users = '[]'::jsonb then reactions - p_emoji else reactions || jsonb_build_object(p_emoji, v_users) end,
    updated_at = greatest(date_trunc('milliseconds', clock_timestamp()), updated_at + interval '1 millisecond')
  where id = m.id;
  perform public.social_notify_message(m.id, 'reaction');
  return public.social_message_json(m.id);
end $$;

-- "I've read up to this message". Never moves back. The other person is told
-- only while the two can message each other.
create or replace function public.social_mark_read(p_conversation uuid, p_message_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  v_at timestamptz;
begin
  if me is null then raise exception 'Sign in first'; end if;
  select m.created_at into v_at from public.messages m
  join public.conversation_members mine on mine.conversation_id = m.conversation_id and mine.user_id = me
  where m.id = p_message_id and m.conversation_id = p_conversation;
  if not found then raise exception 'That chat isn''t available'; end if;
  update public.conversation_members set last_read_at = v_at, last_read_message_id = p_message_id
  where conversation_id = p_conversation and user_id = me
    and (last_read_at is null or (last_read_at, last_read_message_id) < (v_at, p_message_id));
  if found then
    perform public.social_notify(user_id, 'read', jsonb_build_object(
      'conversationId', p_conversation, 'userId', me, 'lastReadAtMs', public.social_ms(v_at), 'lastReadMessageId', p_message_id))
    from public.conversation_members
    where conversation_id = p_conversation and (user_id = me or public.social_can_message(p_conversation, me));
  end if;
end $$;

-- Stores a copy of a playlist to send to friends, and gives back its card.
create or replace function public.social_create_shared_playlist(p_name text, p_tracks jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  v_name text := btrim(p_name);
  v_id uuid;
begin
  if me is null then raise exception 'Sign in first'; end if;
  if v_name is null or char_length(v_name) not between 1 and 100 then raise exception 'A playlist name is 1 to 100 characters'; end if;
  if p_tracks is null or jsonb_typeof(p_tracks) <> 'array' or octet_length(p_tracks::text) > 262144 then raise exception 'That can''t be shared'; end if;
  if jsonb_array_length(p_tracks) not between 1 and 500
     or exists (select 1 from jsonb_array_elements(p_tracks) s where not public.social_track_ok(s)) then
    raise exception 'That can''t be shared';
  end if;
  perform public.social_lock_me(me);
  if (select count(*) from public.shared_playlists where owner_id = me and created_at > now() - interval '1 hour') >= 10
     or (select count(*) from public.shared_playlists where owner_id = me and created_at > now() - interval '1 day') >= 30 then
    raise exception 'You''ve shared too many playlists recently';
  end if;
  insert into public.shared_playlists (owner_id, name, tracks, cover_thumbs, track_count, total_duration_sec)
  values (
    me, v_name, p_tracks,
    -- The first four different covers.
    coalesce((
      select jsonb_agg(covers.thumb order by covers.n) from (
        select s->>'thumb' as thumb, min(n) as n from jsonb_array_elements(p_tracks) with ordinality as t(s, n)
        where s->>'thumb' <> '' group by 1 order by 2 limit 4
      ) covers), '[]'::jsonb),
    jsonb_array_length(p_tracks),
    -- A song is under a day long, as the app has it; anything else counts for nothing.
    (select coalesce(sum(case when jsonb_typeof(s->'duration') = 'number' and s->'duration' between '0'::jsonb and '86400'::jsonb
      then (s->>'duration')::numeric end), 0)::int from jsonb_array_elements(p_tracks) s)
  )
  returning id into v_id;
  -- Beyond 100 the oldest go: there's no screen to delete them on, so a limit would be for good.
  delete from public.shared_playlists where id in (
    select id from public.shared_playlists where owner_id = me order by created_at desc, id desc offset 100
  );
  return public.social_share_card(v_id);
end $$;

-- A shared playlist with its songs: for its owner, and for whoever is in a chat
-- where it was sent and not deleted, unless one of the two blocked the other.
create or replace function public.social_get_shared_playlist(p_share_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
begin
  if me is null then raise exception 'Sign in first'; end if;
  return (
    select (public.social_share_card(s.id) - 'kind') || jsonb_build_object('tracks', s.tracks)
    from public.shared_playlists s
    where s.id = p_share_id and (s.owner_id = me or (
      not public.social_is_blocked(me, s.owner_id) and exists (
        select 1 from public.messages m
        join public.conversation_members mine on mine.conversation_id = m.conversation_id and mine.user_id = me
        where m.attachment->>'kind' = 'playlist_snapshot' and m.attachment->>'shareId' = p_share_id::text and m.deleted_at is null
      )
    ))
  );
end $$;

-- Invites a friend to the room one is in, with a message in their chat.
create or replace function public.social_invite_to_room(p_friend uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  r public.rooms;
  v_invite public.room_invitations;
  v_track jsonb;
begin
  if me is null then raise exception 'Sign in first'; end if;
  perform public.social_lock_pair(me, p_friend);
  perform public.social_lock_me(me);
  select rooms.* into r from public.rooms
  where id in (select room_id from public.room_members where user_id = me) and expires_at > now()
  limit 1 for share;
  -- Asked again now that the room is locked: one may have been removed while waiting for it.
  if not found or not exists (select 1 from public.room_members where room_id = r.id and user_id = me) then
    raise exception 'You''re not in a room';
  end if;
  if not public.social_are_friends(me, p_friend) or public.social_is_blocked(me, p_friend)
     or not coalesce((select allow_room_invites from public.social_profiles where user_id = p_friend), true) then
    raise exception 'They aren''t taking Room invites';
  end if;
  if r.locked and r.host_id <> me then raise exception 'Only the host can invite to a locked room'; end if;
  if exists (select 1 from public.room_members where room_id = r.id and user_id = p_friend) then
    raise exception 'They''re already in this room';
  end if;
  if exists (
    select 1 from public.room_invitations
    where room_id = r.id and inviter_id = me and invitee_id = p_friend and status = 'pending' and created_at > now() - interval '60 seconds'
  ) then
    raise exception 'You just invited them';
  end if;
  if (select count(*) from public.room_invitations where inviter_id = me and created_at > now() - interval '1 hour') >= 20 then
    raise exception 'You''ve sent too many invites';
  end if;
  update public.room_invitations set status = 'expired'
  where room_id = r.id and inviter_id = me and invitee_id = p_friend and status = 'pending';
  -- Old ones are of no use any more. Any that somebody else is changing right now stay for the next time.
  delete from public.room_invitations where id in (
    select id from public.room_invitations where inviter_id = me and created_at < now() - interval '1 day' for update skip locked
  );
  insert into public.room_invitations (room_id, inviter_id, invitee_id) values (r.id, me, p_friend) returning * into v_invite;
  -- A room's song may carry any picture, and who added it: not in a message.
  v_track := r.track - array['addedBy', 'localPath', 'artistImage'];
  if not public.social_thumb_ok(v_track->>'thumb') then v_track := v_track || '{"thumb": ""}'::jsonb; end if;
  if not public.social_track_ok(v_track) then v_track := null; end if;
  perform public.social_notify(p_friend, 'room_invite', jsonb_build_object('invite', public.social_invite_json(v_invite.id)));
  return public.social_post_message(gen_random_uuid(), public.social_dm(me, p_friend), me, null, jsonb_build_object(
    'kind', 'room_invite', 'inviteId', v_invite.id, 'code', r.code, 'title', r.title,
    'hostName', public.room_member_name(r.host_id), 'track', v_track, 'expiresAtMs', public.social_ms(v_invite.expires_at)
  ), null);
end $$;

-- "Not now" to a Room invite. The inviter isn't told.
create or replace function public.social_decline_room_invite(p_invite_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
begin
  if me is null then raise exception 'Sign in first'; end if;
  update public.room_invitations set status = 'declined' where id = p_invite_id and invitee_id = me and status = 'pending';
  if found then perform public.social_notify(me, 'state_changed', '{}'::jsonb); end if;
end $$;

-- ---------------------------------------------------------------
-- 5. Rooms: an invite from the host opens a locked room
-- ---------------------------------------------------------------

-- As in 0009. New: the host's invite is a pass into the locked room for its
-- hour (so a phone that dropped off can come back) while the two are friends, and joining uses up one's invites.
create or replace function public.room_join(p_code text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  r public.rooms;
  old record;
begin
  if me is null then raise exception 'Sign in to join a room'; end if;
  select * into r from public.rooms where code = upper(trim(p_code)) and expires_at > now() for update;
  if not found then raise exception 'No room with that code'; end if;

  -- Evict stale/crashed members (and ghost hosts) before checking room capacity.
  perform public.room_drop_away(r.id);
  select * into r from public.rooms where id = r.id for update;
  if not found then raise exception 'No room with that code'; end if;

  if not exists (select 1 from public.room_members where room_id = r.id and user_id = me) then
    if r.locked and not exists (
      select 1 from public.room_invitations i
      where i.room_id = r.id and i.invitee_id = me and i.inviter_id = r.host_id
        and i.status in ('pending', 'accepted') and i.expires_at > now()
        and public.social_are_friends(me, r.host_id)
    ) then
      raise exception 'This room is locked';
    end if;
    if (select count(*) from public.room_members where room_id = r.id) >= r.max_members then
      raise exception 'That room is full';
    end if;
    for old in select room_id from public.room_members where user_id = me loop
      perform public.room_drop(old.room_id, me, public.room_member_name(me) || ' left');
    end loop;
    insert into public.room_members (room_id, user_id, name, avatar_url)
    values (r.id, me, public.room_member_name(me), public.room_member_avatar(me));
    update public.room_invitations set status = 'accepted' where room_id = r.id and invitee_id = me and status = 'pending';
    if found then perform public.social_notify(me, 'state_changed', '{}'::jsonb); end if;
    perform public.room_note(r.id, public.room_member_name(me) || ' joined');
    update public.rooms set seq = seq + 1, updated_at = now(), expires_at = now() + interval '6 hours' where id = r.id;
    perform public.room_broadcast(r.id);
  end if;
  return public.room_state(r.id);
end $$;

-- As in 0002. New: the room is locked first, and the invites of whoever is
-- removed stop working, so they can't walk back into a locked room.
create or replace function public.room_remove(p_room uuid, p_user uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
begin
  perform 1 from public.rooms where id = p_room and host_id = me for update;
  if not found then raise exception 'Only the host can do that'; end if;
  if p_user = me then raise exception 'Leave the room instead'; end if;
  perform public.room_drop(p_room, p_user, public.room_member_name(p_user) || ' was removed');
  update public.room_invitations set status = 'expired'
  where room_id = p_room and invitee_id = p_user and status in ('pending', 'accepted');
  if found then perform public.social_notify(p_user, 'state_changed', '{}'::jsonb); end if;
  return public.room_state(p_room);
end $$;

-- ---------------------------------------------------------------
-- 6. Live updates: who may hear and send what
--    - "user:<id>"       -> that person hears it; only the server writes to it
--    - "chat-live:<id>"  -> the chat's two people hear and send ("typing")
-- ---------------------------------------------------------------
-- The topic is compared as text: a cast to uuid would fail on a made-up one.
create or replace function public.social_user_topic_ok(p_topic text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(p_topic = 'user:' || (select auth.uid())::text, false);
$$;

create or replace function public.social_chat_live_topic_ok(p_topic text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.conversation_members m
    where m.user_id = (select auth.uid()) and 'chat-live:' || m.conversation_id::text = p_topic
      and public.social_can_message(m.conversation_id, m.user_id)
  );
$$;

drop policy if exists "people hear their own channel" on realtime.messages;
create policy "people hear their own channel" on realtime.messages
  for select to authenticated
  using (realtime.messages.extension = 'broadcast' and public.social_user_topic_ok(realtime.topic()));

drop policy if exists "chat members hear typing" on realtime.messages;
create policy "chat members hear typing" on realtime.messages
  for select to authenticated
  using (realtime.messages.extension = 'broadcast' and public.social_chat_live_topic_ok(realtime.topic()));

drop policy if exists "chat members send typing" on realtime.messages;
create policy "chat members send typing" on realtime.messages
  for insert to authenticated
  with check (realtime.messages.extension = 'broadcast' and public.social_chat_live_topic_ok(realtime.topic()));

-- ---------------------------------------------------------------
-- 7. Who may call what. New functions are callable by everyone by default:
--    first nobody may, then signed-in users get the app's functions.
-- ---------------------------------------------------------------
revoke all on function
  public.social_ms(timestamptz),
  public.social_lock_pair(uuid, uuid),
  public.social_ensure_profile(uuid),
  public.social_lock_me(uuid),
  public.social_is_blocked(uuid, uuid),
  public.social_are_friends(uuid, uuid),
  public.social_friend_count(uuid),
  public.social_can_message(uuid, uuid),
  public.social_person(uuid),
  public.social_profile_json(uuid),
  public.social_thumb_ok(text),
  public.social_track_ok(jsonb),
  public.social_text_ok(jsonb, int, int),
  public.social_attachment_ok(jsonb),
  public.social_body(text),
  public.social_message_preview(text, jsonb, boolean),
  public.social_message_json(uuid),
  public.social_conversation_head(uuid),
  public.social_conversation_json(uuid, uuid),
  public.social_share_card(uuid),
  public.social_invite_json(uuid),
  public.social_notify(uuid, text, jsonb),
  public.social_notify_message(uuid, text),
  public.social_dm(uuid, uuid),
  public.social_post_message(uuid, uuid, uuid, text, jsonb, uuid),
  public.social_guard_member()
from public, anon, authenticated;

revoke all on function
  public.social_bootstrap(),
  public.social_update_profile(text, boolean, boolean, boolean),
  public.social_lookup_user(text),
  public.social_send_friend_request(uuid),
  public.social_respond_friend_request(uuid, boolean),
  public.social_remove_friend(uuid),
  public.social_block_user(uuid),
  public.social_unblock_user(uuid),
  public.social_heartbeat(boolean, jsonb),
  public.social_friends_presence(),
  public.social_open_dm(uuid),
  public.social_list_conversations(),
  public.social_get_messages(uuid, uuid, int),
  public.social_send_message(uuid, uuid, text, jsonb, uuid),
  public.social_edit_message(uuid, text),
  public.social_delete_message(uuid),
  public.social_toggle_reaction(uuid, text),
  public.social_mark_read(uuid, uuid),
  public.social_create_shared_playlist(text, jsonb),
  public.social_get_shared_playlist(uuid),
  public.social_invite_to_room(uuid),
  public.social_decline_room_invite(uuid),
  public.social_user_topic_ok(text),
  public.social_chat_live_topic_ok(text),
  public.room_join(text),
  public.room_remove(uuid, uuid)
from public, anon, authenticated;

grant execute on function
  public.social_bootstrap(),
  public.social_update_profile(text, boolean, boolean, boolean),
  public.social_lookup_user(text),
  public.social_send_friend_request(uuid),
  public.social_respond_friend_request(uuid, boolean),
  public.social_remove_friend(uuid),
  public.social_block_user(uuid),
  public.social_unblock_user(uuid),
  public.social_heartbeat(boolean, jsonb),
  public.social_friends_presence(),
  public.social_open_dm(uuid),
  public.social_list_conversations(),
  public.social_get_messages(uuid, uuid, int),
  public.social_send_message(uuid, uuid, text, jsonb, uuid),
  public.social_edit_message(uuid, text),
  public.social_delete_message(uuid),
  public.social_toggle_reaction(uuid, text),
  public.social_mark_read(uuid, uuid),
  public.social_create_shared_playlist(text, jsonb),
  public.social_get_shared_playlist(uuid),
  public.social_invite_to_room(uuid),
  public.social_decline_room_invite(uuid),
  public.social_user_topic_ok(text),
  public.social_chat_live_topic_ok(text),
  public.room_join(text),
  public.room_remove(uuid, uuid)
to authenticated;
