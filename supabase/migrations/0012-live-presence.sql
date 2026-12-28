-- 0012: friends hear at once that someone came online, went offline, changed song or
-- entered or left a Room. Until now the app only found out when it next asked (every 45 s).
-- The event says nothing about who or what: the app then asks social_friends_presence(),
-- which decides what each friend may see.
--
-- Needs 0011. Safe to run twice. Older versions of the app ignore the new event.

create or replace function public.social_presence_changed() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := case when tg_op = 'DELETE' then old.user_id else new.user_id end;
begin
  -- Someone who hides being online stays silent; hiding or showing it is itself a change.
  if tg_table_name <> 'social_profiles'
    and exists (select 1 from public.social_profiles where user_id = v_user and not show_online) then
    return null;
  end if;
  perform public.social_notify(case when f.user_a = v_user then f.user_b else f.user_a end, 'presence_changed', '{}'::jsonb)
  from public.friendships f
  where v_user in (f.user_a, f.user_b) and f.status = 'accepted';
  return null;
end $$;

revoke all on function public.social_presence_changed() from public, anon, authenticated;

drop trigger if exists social_presence_came_or_went on public.social_presence;
create trigger social_presence_came_or_went after insert or delete on public.social_presence
  for each row execute function public.social_presence_changed();

-- A heartbeat that only says "still here" tells nobody. After 150 s without one they were offline.
drop trigger if exists social_presence_updated on public.social_presence;
create trigger social_presence_updated after update on public.social_presence
  for each row when (old.track is distinct from new.track or old.updated_at < now() - interval '150 seconds')
  execute function public.social_presence_changed();

drop trigger if exists social_presence_shared on public.social_profiles;
create trigger social_presence_shared after update on public.social_profiles
  for each row when (old.show_online is distinct from new.show_online or old.share_listening is distinct from new.share_listening)
  execute function public.social_presence_changed();

drop trigger if exists social_presence_room on public.room_members;
create trigger social_presence_room after insert or delete on public.room_members
  for each row execute function public.social_presence_changed();
