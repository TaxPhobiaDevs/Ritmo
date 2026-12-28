-- 0013: friends see who is online but away from the computer ("Idle").
-- The app says so with its heartbeat; whoever is idle still counts as online, so older
-- versions of the app, which don't know about idle, keep showing them online.
--
-- Needs 0012. Safe to run twice. If 0011 is ever run again, run this again after it.

begin;

alter table public.social_presence add column if not exists idle boolean not null default false;

-- One function with an optional third argument: two of the same name would leave the older app's calls ambiguous.
drop function if exists public.social_heartbeat(boolean, jsonb);
create or replace function public.social_heartbeat(p_online boolean, p_track jsonb default null, p_idle boolean default false) returns void
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  v_track jsonb := case when public.social_track_ok(p_track) then p_track end;
  v_idle boolean := coalesce(p_idle, false);
begin
  if me is null then raise exception 'Sign in first'; end if;
  if p_online is not true then
    delete from public.social_presence where user_id = me;
    return;
  end if;
  insert into public.social_presence (user_id, track, idle) values (me, v_track, v_idle)
  on conflict (user_id) do update set track = v_track, idle = v_idle, updated_at = now();
end $$;
revoke all on function public.social_heartbeat(boolean, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.social_heartbeat(boolean, jsonb, boolean) to authenticated;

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
      'idle', s.online and p.idle,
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

-- Going idle, or coming back, is news too.
drop trigger if exists social_presence_updated on public.social_presence;
create trigger social_presence_updated after update on public.social_presence
  for each row when (old.track is distinct from new.track or old.idle is distinct from new.idle
    or old.updated_at < now() - interval '150 seconds')
  execute function public.social_presence_changed();

commit;

notify pgrst, 'reload schema';
