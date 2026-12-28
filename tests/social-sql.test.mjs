/**
 * Friends, 1-to-1 chat, shared playlists and Room invites (supabase/migrations/0011-friends-and-chat.sql)
 * on real Postgres (PGlite), on top of the Rooms migrations it builds on. Same stand-ins for Supabase as
 * rooms-sql.test.mjs; calls are made as the API makes them, through the anon / authenticated roles.
 * PGlite has one connection, so what two people do at the very same moment isn't tested here.
 *
 * The migrated database is built once (once per autoGrant setting) and every test loads its own copy.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const file = (name) => readFileSync(new URL(`../supabase/migrations/${name}.sql`, import.meta.url), "utf8");
const BEFORE = ["0002-rooms", "0003-display-names", "0004-room-queue-and-away", "0005-advisor-fixes", "0008-rooms-v2", "0009-rooms-hardening"].map(file);
const SOCIAL = file("0011-friends-and-chat");
const LIVE_PRESENCE = file("0012-live-presence");
const IDLE_PRESENCE = file("0013-idle-presence");
const ROLES = "create role anon nologin; create role authenticated nologin;";
// Supabase's defaults for new tables and functions in public; a project can switch them off.
const AUTO_GRANT = `
  alter default privileges in schema public grant all on tables to anon, authenticated;
  alter default privileges in schema public grant all on functions to anon, authenticated;
`;
const SUPABASE = `
  grant usage on schema public to anon, authenticated;
  create schema auth;
  create table auth.users (id uuid primary key, raw_user_meta_data jsonb default '{}'::jsonb);
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema auth to anon, authenticated;
  create schema realtime;
  create table realtime.messages (id bigserial primary key, topic text not null, extension text not null,
    payload jsonb, event text, private boolean);
  alter table realtime.messages enable row level security;
  grant usage on schema realtime to authenticated;
  grant select, insert on realtime.messages to authenticated;
  grant usage, select on sequence realtime.messages_id_seq to authenticated;
  create function realtime.topic() returns text language sql stable as $$ select current_setting('realtime.topic', true) $$;
  create function realtime.send(payload jsonb, event text, topic text, private boolean default true) returns void
    language sql as $$ insert into realtime.messages (topic, extension, payload, event, private) values (topic, 'broadcast', payload, event, private) $$;
  create table public.profiles (id uuid primary key references auth.users(id) on delete cascade, username text unique not null);
  create table public.user_data (user_id uuid not null references auth.users(id) on delete cascade, store_name text not null, payload jsonb not null, primary key (user_id, store_name));
  alter table public.profiles enable row level security;
  alter table public.user_data enable row level security;
  create policy "insert own profile" on public.profiles for insert with check (auth.uid() = id);
  create policy "update own profile" on public.profiles for update using (auth.uid() = id) with check (auth.uid() = id);
  create policy "read own data" on public.user_data for select using (auth.uid() = user_id);
  create policy "insert own data" on public.user_data for insert with check (auth.uid() = user_id);
  create policy "update own data" on public.user_data for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
`;
const ALICE = "00000000-0000-4000-8000-00000000000a";
const BOB = "00000000-0000-4000-8000-00000000000b";
const CAROL = "00000000-0000-4000-8000-00000000000c";
const DAVE = "00000000-0000-4000-8000-00000000000d"; // a Drive account: no username, so no profiles row
const TABLES = ["social_profiles", "friendships", "user_blocks", "social_presence", "conversations", "conversation_members", "messages", "shared_playlists", "room_invitations"];
const THUMB = "https://i.ytimg.com/vi/x/hq.jpg";
const YT = (n) => `yt${String(n).padStart(9, "0")}`;
const song = (n, more = {}) => ({ id: YT(n), title: `Song ${n}`, artist: "Artist", duration: 200, thumb: THUMB, ...more });
const uuid = () => crypto.randomUUID();

const templates = new Map();
function template(autoGrant) {
  if (!templates.has(autoGrant)) {
    templates.set(autoGrant, (async () => {
      const db = new PGlite();
      await db.exec(ROLES + (autoGrant ? AUTO_GRANT : "") + SUPABASE);
      for (const [id, name] of [[ALICE, "alice"], [BOB, "bob"], [CAROL, "carol"], [DAVE, null]]) {
        await db.query("insert into auth.users (id) values ($1)", [id]);
        if (name) await db.query("insert into public.profiles (id, username) values ($1, $2)", [id, name]);
      }
      for (const sql of [...BEFORE, SOCIAL, LIVE_PRESENCE, IDLE_PRESENCE]) await db.exec(sql);
      const dump = await db.dumpDataDir("none");
      await db.close();
      return dump;
    })());
  }
  return templates.get(autoGrant);
}

async function database(t, { autoGrant = true } = {}) {
  const db = new PGlite({ loadDataDir: await template(autoGrant) });
  t.after(() => db.close());
  // Runs one statement as a signed-in user (or signed out with user null), as Supabase's API would.
  const as = async (user, sql, params = [], topic = "") => {
    await db.query("select set_config('request.jwt.claim.sub', $1, false), set_config('realtime.topic', $2, false)", [user ?? "", topic]);
    await db.exec(`set role ${user ? "authenticated" : "anon"}`);
    try {
      return (await db.query(sql, params)).rows;
    } finally {
      await db.exec("reset role");
    }
  };
  const call = async (user, fn, args = []) => {
    const list = args.map((_, i) => `$${i + 1}`).join(", ");
    const [row] = await as(user, `select public.${fn}(${list}) as r`, args);
    return row.r;
  };
  const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
  const befriend = async (a, b) => {
    await call(a, "social_send_friend_request", [b]);
    await call(b, "social_respond_friend_request", [a, true]);
  };
  // Two friends with their chat open: the conversation's id.
  const dm = async (a, b) => {
    await befriend(a, b);
    return (await call(a, "social_open_dm", [b])).id;
  };
  const send = (user, conversation, body, attachment = null, replyTo = null, id = uuid()) =>
    call(user, "social_send_message", [id, conversation, body, attachment, replyTo]);
  const lists = (user) => call(user, "social_list_conversations");
  const page = (user, conversation, before = null, limit = 40) => call(user, "social_get_messages", [conversation, before, limit]);
  // What was sent live to this person, oldest first.
  const events = async (user, event) =>
    (await db.query("select payload from realtime.messages where topic = $1 and event = $2 order by id", [`user:${user}`, event])).rows.map((r) => r.payload);
  return { db, as, call, one, befriend, dm, send, lists, page, events };
}

const failure = async (promise) => {
  try {
    await promise;
  } catch (e) {
    return e.message;
  }
  assert.fail("it should have been refused");
};

test("running 0011 (and 0013 after it) twice changes nothing and raises nothing", async (t) => {
  const { db, dm, send, lists } = await database(t);
  const chat = await dm(ALICE, BOB);
  await send(ALICE, chat, "hello");
  const snapshot = async () => {
    const rows = {};
    for (const table of TABLES) rows[table] = (await db.query(`select to_jsonb(x) as r from public.${table} x order by to_jsonb(x)::text`)).rows;
    rows.functions = (await db.query("select proname, prosrc, proacl::text from pg_proc where pronamespace = 'public'::regnamespace order by oid::regprocedure::text")).rows;
    rows.policies = (await db.query("select schemaname, tablename, policyname, roles::text, cmd, qual, with_check from pg_policies order by 1, 2, 3")).rows;
    rows.indexes = (await db.query("select indexdef from pg_indexes where schemaname = 'public' order by 1")).rows;
    rows.triggers = (await db.query("select tgrelid::regclass::text, tgname from pg_trigger where not tgisinternal order by 1, 2")).rows;
    return rows;
  };
  const before = await snapshot();
  await db.exec(SOCIAL);
  await db.exec(IDLE_PRESENCE); // 0011 puts back the two functions 0013 replaced
  assert.deepEqual(await snapshot(), before);
  assert.equal((await lists(BOB))[0].unreadCount, 1);
});

const RPCS = {
  social_bootstrap: [],
  social_update_profile: [null, null, null, null],
  social_lookup_user: ["alice"],
  social_send_friend_request: [BOB],
  social_respond_friend_request: [BOB, true],
  social_remove_friend: [BOB],
  social_block_user: [BOB],
  social_unblock_user: [BOB],
  social_heartbeat: [true, null],
  social_friends_presence: [],
  social_open_dm: [BOB],
  social_list_conversations: [],
  social_get_messages: [ALICE, null, 40],
  social_send_message: [ALICE, ALICE, "x", null, null],
  social_edit_message: [ALICE, "x"],
  social_delete_message: [ALICE],
  social_toggle_reaction: [ALICE, "🔥"],
  social_mark_read: [ALICE, ALICE],
  social_create_shared_playlist: ["x", []],
  social_get_shared_playlist: [ALICE],
  social_invite_to_room: [BOB],
  social_decline_room_invite: [ALICE],
};

for (const autoGrant of [true, false]) {
  test(`nobody reads or writes the tables directly (autoGrant ${autoGrant})`, async (t) => {
    const { db, as } = await database(t, { autoGrant });
    for (const user of [ALICE, null]) {
      for (const table of TABLES) {
        const column = { social_presence: "updated_at", conversation_members: "joined_at" }[table] ?? "created_at";
        for (const sql of [`select * from public.${table}`, `insert into public.${table} default values`, `update public.${table} set ${column} = now()`, `delete from public.${table}`]) {
          await assert.rejects(as(user, sql), /permission denied/, `${user ? "signed in" : "signed out"}: ${sql}`);
        }
      }
    }
    // Every social_ function that isn't one of the app's: found in the database, so a new one can't be missed.
    const open = [...Object.keys(RPCS), "social_user_topic_ok", "social_chat_live_topic_ok"];
    const { rows } = await db.query(
      `select p.proname, p.prosecdef, p.proconfig::text as config, p.prorettype = 'trigger'::regtype as is_trigger,
         has_function_privilege('authenticated', p.oid, 'execute') as signed_in, has_function_privilege('anon', p.oid, 'execute') as signed_out,
         (select coalesce(string_agg('null::' || format_type(a, null), ', '), '') from unnest(p.proargtypes) a) as args
       from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'social\\_%'`
    );
    assert.deepEqual(rows.filter((r) => r.signed_in).map((r) => r.proname).sort(), open.sort());
    for (const r of rows) {
      assert.equal(r.signed_out, false, r.proname);
      assert.equal(r.prosecdef, true, `${r.proname} is security definer`);
      assert.match(r.config, /search_path=/, r.proname);
    }
    const helpers = rows.filter((r) => !open.includes(r.proname));
    for (const name of ["social_lock_pair", "social_ensure_profile", "social_is_blocked", "social_are_friends", "social_person", "social_conversation_json",
      "social_message_json", "social_message_preview", "social_thumb_ok", "social_attachment_ok", "social_post_message", "social_notify"]) {
      assert.ok(helpers.some((r) => r.proname === name), name);
    }
    for (const r of helpers) await assert.rejects(as(ALICE, `select public.${r.proname}(${r.args})`), /permission denied/, r.proname);
  });
}

test("a signed-out caller can call none of the 22 functions", async (t) => {
  const { call } = await database(t);
  assert.equal(Object.keys(RPCS).length, 22);
  for (const [fn, args] of Object.entries(RPCS)) await assert.rejects(call(null, fn, args), /permission denied/, fn);
});

test("everyone gets a friend code, even without a username", async (t) => {
  const { call } = await database(t);
  const dave = await call(DAVE, "social_bootstrap");
  assert.match(dave.profile.friendCode, /^[A-HJKMNP-Z2-9]{8}$/);
  assert.equal(dave.profile.suggestedHandle, null);
  assert.deepEqual([dave.friends, dave.incoming, dave.outgoing, dave.blocked, dave.roomInvites], [[], [], [], [], []]);
  const { profile } = await call(ALICE, "social_bootstrap");
  assert.deepEqual(profile, {
    userId: ALICE, displayName: "alice", handle: null, avatarUrl: null, friendCode: profile.friendCode,
    suggestedHandle: "alice", showOnline: true, shareListening: true, allowRoomInvites: true,
  });
  assert.equal((await call(ALICE, "social_bootstrap")).profile.friendCode, profile.friendCode, "the code stays the same");

  await assert.rejects(call(BOB, "social_update_profile", ["alice"]), /That name is taken/, "alice is somebody else's username");
  assert.equal((await call(BOB, "social_update_profile", ["Bobby_1"])).handle, "bobby_1");
  await assert.rejects(call(CAROL, "social_update_profile", ["bobby_1"]), /That name is taken/, "and bobby_1 somebody else's handle");
  for (const bad of ["ab", "a".repeat(21), "a b c", "a@bc", "ünal"]) await assert.rejects(call(CAROL, "social_update_profile", [bad]), /3 to 20/, bad);
  const changed = await call(BOB, "social_update_profile", [null, false, null, false]);
  assert.deepEqual([changed.handle, changed.showOnline, changed.shareListening, changed.allowRoomInvites], ["bobby_1", false, true, false], "null leaves a setting as it is");
  assert.equal(changed.suggestedHandle, null, "nothing to suggest once a handle is set");
  assert.equal((await call(BOB, "social_update_profile", [""])).handle, null, "an empty string clears it");
  assert.equal((await call(ALICE, "social_update_profile", ["alice"])).handle, "alice", "one's own username is fine");
});

test("lookup is exact", async (t) => {
  const { call, befriend } = await database(t);
  const { friendCode } = (await call(ALICE, "social_bootstrap")).profile;
  await call(ALICE, "social_update_profile", ["alice_99"]);
  const typed = ` ${friendCode.slice(0, 4)}-${friendCode.slice(4)} `.toLowerCase();
  for (const query of [typed, friendCode, "@alice_99", "alice_99", " @Alice_99 "]) {
    assert.deepEqual(await call(BOB, "social_lookup_user", [query]), { userId: ALICE, displayName: "alice", handle: "alice_99", avatarUrl: null, relation: "none" }, query);
  }
  for (const query of [friendCode.slice(0, 7), "%", "_", "alice", "alice__9", "%alice%", "@", "", null, `@${friendCode}`]) {
    assert.equal(await call(BOB, "social_lookup_user", [query]), null, String(query));
  }
  assert.equal((await call(ALICE, "social_lookup_user", ["@alice_99"])).relation, "self");
  await call(BOB, "social_send_friend_request", [ALICE]);
  assert.equal((await call(BOB, "social_lookup_user", [friendCode])).relation, "pending_out");
  const bobCode = (await call(BOB, "social_bootstrap")).profile.friendCode;
  assert.equal((await call(ALICE, "social_lookup_user", [bobCode])).relation, "pending_in");
  await befriend(CAROL, ALICE);
  assert.equal((await call(CAROL, "social_lookup_user", [friendCode])).relation, "friends");
});

test("crossed requests make one friendship", async (t) => {
  const { db, call, one, events } = await database(t);
  assert.deepEqual(await call(ALICE, "social_send_friend_request", [BOB]), { relation: "pending_out" });
  assert.deepEqual(await call(ALICE, "social_send_friend_request", [BOB]), { relation: "pending_out" }, "asking again changes nothing");
  assert.equal((await call(BOB, "social_bootstrap")).incoming[0].userId, ALICE);
  assert.equal((await call(ALICE, "social_bootstrap")).outgoing[0].userId, BOB);
  assert.deepEqual(await call(BOB, "social_send_friend_request", [ALICE]), { relation: "friends" });
  assert.equal((await one("select count(*)::int as n from public.friendships")).n, 1);
  const { friends, incoming } = await call(BOB, "social_bootstrap");
  assert.deepEqual([friends.map((f) => f.userId), incoming], [[ALICE], []]);
  assert.ok(Math.abs(friends[0].sinceMs - Date.now()) < 60_000);
  assert.equal((await events(ALICE, "state_changed")).length, 2);
  assert.equal((await events(BOB, "state_changed")).length, 2);
  assert.deepEqual((await events(BOB, "state_changed"))[0], {});

  await assert.rejects(call(ALICE, "social_send_friend_request", [ALICE]), /Couldn't find that person/);
  await assert.rejects(call(ALICE, "social_send_friend_request", [uuid()]), /Couldn't find that person/);
  // Somebody on an older app has no social profile yet: the request makes one, so they can be shown.
  await call(ALICE, "social_send_friend_request", [DAVE]);
  assert.ok(await one("select 1 as ok from public.social_profiles where user_id = $1", [DAVE]));

  // The limits: 50 requests waiting, 500 friends.
  await db.query("insert into auth.users (id) select ('00000000-0000-4000-9000-' || lpad(n::text, 12, '0'))::uuid from generate_series(1, 550) n");
  await db.query(`insert into public.friendships (user_a, user_b, requester_id, status)
    select $1, id, $1, 'pending' from auth.users where id::text like '%-9000-%' order by id limit 49`, [ALICE]);
  await assert.rejects(call(ALICE, "social_send_friend_request", [CAROL]), /too many requests/, "49 and Dave's");
  await db.query("delete from public.friendships where status = 'pending'");
  await db.query(`insert into public.friendships (user_a, user_b, requester_id, status)
    select $1, id, $1, 'accepted' from auth.users where id::text like '%-9000-%' order by id limit 499`, [ALICE]);
  await assert.rejects(call(ALICE, "social_send_friend_request", [CAROL]), /up to 500 friends/);
  await call(CAROL, "social_send_friend_request", [ALICE]);
  await assert.rejects(call(ALICE, "social_respond_friend_request", [CAROL, true]), /up to 500 friends/);
});

test("declining stops repeats", async (t) => {
  const { db, call } = await database(t);
  await call(ALICE, "social_send_friend_request", [BOB]);
  await assert.rejects(call(ALICE, "social_respond_friend_request", [BOB, true]), /no longer there/, "one can't accept one's own request");
  await call(BOB, "social_respond_friend_request", [ALICE, false]);
  await assert.rejects(call(ALICE, "social_send_friend_request", [BOB]), /again in a few days/);
  // Neither removing nor blocking and unblocking wipes the answer.
  await call(ALICE, "social_remove_friend", [BOB]);
  await call(ALICE, "social_block_user", [BOB]);
  await call(ALICE, "social_unblock_user", [BOB]);
  await assert.rejects(call(ALICE, "social_send_friend_request", [BOB]), /again in a few days/);
  await db.query("update public.friendships set updated_at = now() - interval '8 days'");
  assert.deepEqual(await call(ALICE, "social_send_friend_request", [BOB]), { relation: "pending_out" }, "a week later it's fine");
  await call(BOB, "social_respond_friend_request", [ALICE, false]);
  assert.deepEqual(await call(BOB, "social_send_friend_request", [ALICE]), { relation: "pending_out" }, "the one who declined can ask at any time");
  await call(BOB, "social_remove_friend", [ALICE]);
  assert.deepEqual((await call(ALICE, "social_bootstrap")).incoming, [], "a request can be taken back");
});

test("a block isolates both ways", async (t) => {
  const { call, dm, send, lists, page, events } = await database(t);
  const chat = await dm(ALICE, BOB);
  const fromAlice = await send(ALICE, chat, "from alice");
  const fromBob = await send(BOB, chat, "from bob");
  const code = { [ALICE]: (await call(ALICE, "social_bootstrap")).profile.friendCode, [BOB]: (await call(BOB, "social_bootstrap")).profile.friendCode };
  for (const user of [ALICE, BOB]) {
    await call(user, "social_heartbeat", [true, song(1)]);
    await call(user, "room_create");
  }
  await call(BOB, "social_invite_to_room", [ALICE]);
  assert.equal((await call(ALICE, "social_bootstrap")).roomInvites.length, 1);
  await call(ALICE, "social_block_user", [BOB]);
  await call(ALICE, "social_block_user", [BOB]);

  const errors = [];
  for (const [me, other, mine] of [[ALICE, BOB, fromAlice], [BOB, ALICE, fromBob]]) {
    assert.equal(await call(me, "social_lookup_user", [code[other]]), null);
    assert.deepEqual(await call(me, "social_friends_presence"), []);
    assert.deepEqual((await call(me, "social_bootstrap")).roomInvites, []);
    for (const [fn, args, message] of [
      ["social_send_friend_request", [other], /Couldn't find that person/],
      ["social_open_dm", [other], /can't message this person/],
      ["social_send_message", [uuid(), chat, "hey", null, null], /can't message this person/],
      ["social_edit_message", [mine.id, "changed"], /can't message this person/],
      ["social_toggle_reaction", [mine.id, "🔥"], /can't message this person/],
      ["social_invite_to_room", [other], /aren't taking Room invites/],
    ]) {
      const error = await failure(call(me, fn, args));
      assert.match(error, message, fn);
      if (me === BOB) errors.push(error);
    }
  }
  for (const error of errors) assert.doesNotMatch(error, /block/i);

  const [seen] = await lists(BOB);
  assert.equal(seen.id, chat);
  assert.equal(seen.canMessage, false);
  assert.deepEqual((await call(BOB, "social_bootstrap")).blocked, []);
  assert.deepEqual((await events(BOB, "state_changed")).at(-1), {}, "he's told that something changed, not what");
  assert.deepEqual(await lists(ALICE), []);
  assert.deepEqual((await call(ALICE, "social_bootstrap")).blocked.map((p) => p.userId), [BOB]);
  const gone = await call(BOB, "social_delete_message", [fromBob.id]);
  assert.ok(gone.deletedAtMs);
  assert.equal((await page(BOB, chat)).messages.length, 3, "the history stays readable");

  await call(ALICE, "social_unblock_user", [BOB]);
  assert.deepEqual((await lists(ALICE)).map((c) => [c.id, c.canMessage]), [[chat, false]], "unblocking brings back the chat, not the friendship");
  await assert.rejects(call(ALICE, "social_block_user", [ALICE]), /Couldn't find that person/);
  await assert.rejects(call(ALICE, "social_block_user", [uuid()]), /Couldn't find that person/);
});

test("live events and read receipts stop at a block", async (t) => {
  const { db, call, befriend, dm, send, lists } = await database(t);
  const chat = await dm(ALICE, BOB);
  await send(BOB, chat, "from bob");
  await send(ALICE, chat, "from alice");
  // What a call sends live, as "whose channel: which event".
  const live = async (fn) => {
    const { max } = (await db.query("select max(id) from realtime.messages")).rows[0];
    await fn();
    const { rows } = await db.query("select topic, event from realtime.messages where id > $1 order by topic", [max]);
    return rows.map((r) => `${{ [`user:${ALICE}`]: "alice", [`user:${BOB}`]: "bob" }[r.topic]}: ${r.event}`);
  };
  const say = async (user) => (await send(user, chat, "to read and delete")).id;
  const read = (user, id) => live(() => call(user, "social_mark_read", [chat, id]));
  const remove = (user, id) => live(() => call(user, "social_delete_message", [id]));
  const receipt = async (user) => (await lists(user))[0].peerLastReadAtMs;

  let [a1, a2, b1, b2] = [await say(ALICE), await say(ALICE), await say(BOB), await say(BOB)];
  assert.deepEqual(await read(ALICE, a1), ["alice: read", "bob: read"], "friends hear it");
  assert.deepEqual(await read(BOB, a1), ["alice: read", "bob: read"]);
  assert.ok(await receipt(BOB));

  await call(ALICE, "social_remove_friend", [BOB]);
  assert.deepEqual(await read(ALICE, a2), ["alice: read"], "no longer friends: one's own devices only");
  assert.deepEqual(await read(BOB, a2), ["bob: read"]);
  assert.deepEqual([await receipt(ALICE), await receipt(BOB)], [null, null]);
  assert.deepEqual(await remove(ALICE, a1), ["alice: message", "bob: message"], "a deleted message goes from both screens");
  assert.deepEqual(await remove(BOB, b1), ["alice: message", "bob: message"]);

  await befriend(ALICE, BOB);
  assert.ok(await receipt(BOB));
  await call(ALICE, "social_block_user", [BOB]);
  assert.deepEqual(await read(BOB, b2), ["bob: read"]);
  assert.deepEqual(await read(ALICE, b2), ["alice: read"]);
  assert.equal(await receipt(BOB), null, "as if unfriended");
  assert.deepEqual(await remove(BOB, b2), ["bob: message"]);
  assert.deepEqual(await remove(ALICE, a2), ["alice: message"]);
});

test("mutual blocks are independent", async (t) => {
  const { call, dm, send, lists } = await database(t);
  await send(ALICE, await dm(ALICE, BOB), "hi");
  const code = (await call(ALICE, "social_bootstrap")).profile.friendCode;
  await call(ALICE, "social_block_user", [BOB]);
  await call(BOB, "social_block_user", [ALICE]);
  await call(ALICE, "social_unblock_user", [BOB]);
  assert.deepEqual((await call(BOB, "social_bootstrap")).blocked.map((p) => p.userId), [ALICE]);
  await assert.rejects(call(ALICE, "social_send_friend_request", [BOB]), /Couldn't find that person/);
  assert.equal(await call(BOB, "social_lookup_user", [code]), null);
  assert.deepEqual(await lists(BOB), []);
  assert.equal((await lists(ALICE)).length, 1);
});

test("the group guard", async (t) => {
  const { db, call, one } = await database(t);
  const group = (await one("insert into public.conversations (kind, title, created_by) values ('group', 'One', $1) returning id", [ALICE])).id;
  const second = (await one("insert into public.conversations (kind, title, created_by) values ('group', 'Two', $1) returning id", [ALICE])).id;
  assert.notEqual(group, second, "two groups with no dm pair can coexist");
  await call(ALICE, "social_block_user", [BOB]);
  const add = (conversation, user) => db.query("insert into public.conversation_members (conversation_id, user_id) values ($1, $2)", [conversation, user]);
  await add(group, ALICE);
  await add(group, CAROL);
  await assert.rejects(add(group, BOB), /Can't add this person/);
  await assert.rejects(db.query("update public.conversation_members set user_id = $1 where user_id = $2", [BOB, CAROL]), /Can't add this person/);
  await add(second, BOB);
  await assert.rejects(add(second, ALICE), /Can't add this person/, "whoever of the two did it");
  await assert.rejects(db.query("insert into public.conversations (kind) values ('dm')"), /check constraint/);
});

test("sending the same id twice stores one message", async (t) => {
  const { db, call, one, befriend, dm, send, events } = await database(t);
  const chat = await dm(ALICE, BOB);
  const id = uuid();
  const first = await send(ALICE, chat, " hello\n", null, null, id);
  assert.deepEqual(first, {
    id, conversationId: chat, senderId: ALICE, body: "hello", attachment: null, replyTo: null, reactions: {},
    createdAtMs: first.createdAtMs, updatedAtMs: first.createdAtMs, editedAtMs: null, deletedAtMs: null,
  });
  assert.deepEqual(await send(ALICE, chat, "something else", null, null, id), first, "the retry gets the stored message back");
  assert.equal((await one("select count(*)::int as n from public.messages")).n, 1);
  for (const user of [ALICE, BOB]) {
    const sent = await events(user, "message");
    assert.equal(sent.length, 1, "one live event each, the sender's other devices included");
    assert.deepEqual(sent[0], {
      change: "new", message: first,
      conversation: { id: chat, lastMessageId: id, lastMessagePreview: "hello", lastMessageAtMs: first.createdAtMs, lastMessageSenderId: ALICE },
    });
  }
  await assert.rejects(send(BOB, chat, "mine", null, null, id), /Message id already used/);
  await befriend(ALICE, CAROL);
  const other = (await call(ALICE, "social_open_dm", [CAROL])).id;
  await assert.rejects(send(ALICE, other, "hello", null, null, id), /Message id already used/);
  await assert.rejects(send(CAROL, chat, "let me in"), /can't message this person/, "not a member");

  // 20 messages in 10 seconds, and the retry of a stored one is still answered.
  for (let i = 0; i < 19; i++) await send(ALICE, chat, `m${i}`);
  await assert.rejects(send(ALICE, chat, "one more"), /sending messages too fast/);
  assert.deepEqual(await send(ALICE, chat, "hello", null, null, id), first);
  await send(BOB, chat, "bob's own count");
  // The answer was lost and they unfriended meanwhile: the retry still says it was sent.
  await call(BOB, "social_remove_friend", [ALICE]);
  assert.deepEqual(await send(ALICE, chat, "hello", null, null, id), first);
  await db.query("update public.messages set created_at = created_at - interval '11 seconds'");
  await assert.rejects(send(ALICE, chat, "a new one"), /can't message this person/);
});

test("both people open the same DM", async (t) => {
  const { call, befriend, send, lists } = await database(t);
  await assert.rejects(call(ALICE, "social_open_dm", [BOB]), /can't message this person/);
  await call(ALICE, "social_send_friend_request", [BOB]);
  await assert.rejects(call(ALICE, "social_open_dm", [BOB]), /can't message this person/, "asking isn't being friends");
  await assert.rejects(call(ALICE, "social_open_dm", [ALICE]), /can't message this person/);
  await befriend(ALICE, BOB);
  const mine = await call(ALICE, "social_open_dm", [BOB]);
  assert.deepEqual(mine, {
    id: mine.id, kind: "dm", peer: { userId: BOB, displayName: "bob", handle: null, avatarUrl: null }, canMessage: true, unreadCount: 0,
    peerLastReadAtMs: null, lastMessageId: null, lastMessagePreview: null, lastMessageAtMs: null, lastMessageSenderId: null,
  });
  const theirs = await call(BOB, "social_open_dm", [ALICE]);
  assert.deepEqual([theirs.id, theirs.peer.userId], [mine.id, ALICE]);
  // Nothing written yet: only the one who started the chat has it in the list.
  assert.deepEqual((await lists(ALICE)).map((c) => c.id), [mine.id]);
  assert.deepEqual(await lists(BOB), []);
  await send(ALICE, mine.id, "hi");
  assert.deepEqual((await lists(BOB)).map((c) => c.id), [mine.id]);
  await assert.rejects(call(CAROL, "social_get_messages", [mine.id]), /isn't available/);
});

test("preview follows edit and delete", async (t) => {
  const { call, dm, send, lists, page, events } = await database(t);
  const chat = await dm(ALICE, BOB);
  const preview = async () => (await lists(BOB))[0].lastMessagePreview;
  const first = await send(ALICE, chat, "SECRET first");
  const quote = await send(BOB, chat, "quoting", null, first.id);
  assert.deepEqual(quote.replyTo, { id: first.id, senderId: ALICE, preview: "SECRET first" });
  const last = await send(ALICE, chat, `SECRET\n${"x".repeat(200)}`);
  assert.equal(await preview(), `SECRET ${"x".repeat(113)}`, "one line of 120 characters");

  const edited = await call(ALICE, "social_edit_message", [last.id, "SECRET edited"]);
  assert.ok(edited.editedAtMs > last.updatedAtMs && edited.updatedAtMs === edited.editedAtMs && edited.createdAtMs === last.createdAtMs);
  assert.equal(await preview(), "SECRET edited");
  await call(ALICE, "social_edit_message", [first.id, "SECRET first, edited"]);
  assert.equal(await preview(), "SECRET edited", "editing an earlier one doesn't touch it");
  await assert.rejects(call(BOB, "social_edit_message", [last.id, "not mine"]), /your own messages/);
  await assert.rejects(call(BOB, "social_delete_message", [last.id]), /your own messages/);
  await assert.rejects(call(ALICE, "social_edit_message", [last.id, "  "]), /1 to 1000/);
  await call(BOB, "social_toggle_reaction", [last.id, "❤️"]);

  const deleted = await call(ALICE, "social_delete_message", [last.id]);
  assert.deepEqual([deleted.body, deleted.attachment, deleted.reactions], [null, null, {}]);
  assert.equal(await preview(), "Message deleted");
  const count = (await events(BOB, "message")).length;
  assert.deepEqual(await call(ALICE, "social_delete_message", [last.id]), deleted, "a second delete returns the row");
  assert.equal((await events(BOB, "message")).length, count, "without telling anyone again");
  await assert.rejects(call(ALICE, "social_edit_message", [last.id, "back"]), /That message was deleted/);
  await assert.rejects(call(BOB, "social_toggle_reaction", [last.id, "🔥"]), /That message was deleted/);

  await call(ALICE, "social_edit_message", [first.id, "SECRET again"]);
  assert.equal(await preview(), "Message deleted");
  await call(ALICE, "social_delete_message", [first.id]);
  assert.equal(await preview(), "Message deleted");
  const { messages } = await page(BOB, chat);
  assert.equal(messages[1].replyTo.preview, "Message deleted");
  assert.equal((await lists(BOB))[0].unreadCount, 0, "deleted messages aren't unread");
  await call(BOB, "social_delete_message", [quote.id]);
  for (const user of [ALICE, BOB]) {
    assert.equal((await lists(user))[0].unreadCount, 0);
    assert.doesNotMatch(JSON.stringify([await lists(user), await page(user, chat)]), /SECRET/);
  }
  assert.deepEqual((await events(ALICE, "message")).map((e) => e.change), ["new", "new", "new", "edit", "edit", "reaction", "delete", "edit", "delete", "delete"]);
});

test("reactions: the six emoji, on and off", async (t) => {
  const { call, dm, send } = await database(t);
  const chat = await dm(ALICE, BOB);
  const { id, updatedAtMs } = await send(ALICE, chat, "hi");
  let latest = updatedAtMs;
  for (const emoji of ["❤️", "🔥", "🎵", "😂", "👀", "👍"]) {
    const on = await call(BOB, "social_toggle_reaction", [id, emoji]);
    assert.deepEqual(on.reactions, { [emoji]: [BOB] });
    assert.ok(on.updatedAtMs > latest, "every change is newer than the last");
    assert.deepEqual((await call(ALICE, "social_toggle_reaction", [id, emoji])).reactions, { [emoji]: [BOB, ALICE] });
    assert.deepEqual((await call(BOB, "social_toggle_reaction", [id, emoji])).reactions, { [emoji]: [ALICE] });
    const off = await call(ALICE, "social_toggle_reaction", [id, emoji]);
    assert.deepEqual(off.reactions, {}, "an emoji nobody uses any more is gone");
    latest = off.updatedAtMs;
  }
  for (const bad of ["💣", "❤", "", null]) await assert.rejects(call(BOB, "social_toggle_reaction", [id, bad]), /Not a reaction/);
  await assert.rejects(call(CAROL, "social_toggle_reaction", [id, "🔥"]), /can't message this person/);
});

test("unread counts with equal timestamps", async (t) => {
  const { db, call, dm, send, lists, events } = await database(t);
  const chat = await dm(ALICE, BOB);
  const unread = async (user) => (await lists(user))[0].unreadCount;
  const low = "10000000-0000-4000-8000-000000000000";
  const high = "20000000-0000-4000-8000-000000000000";
  await db.query(`insert into public.messages (id, conversation_id, sender_id, body, created_at, updated_at)
    select id, $1, $2, 'hi', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z' from unnest($3::uuid[]) id`, [chat, ALICE, [low, high]]);
  await db.query("update public.conversations set last_message_id = $1 where id = $2", [high, chat]);
  assert.equal(await unread(BOB), 2);
  await call(BOB, "social_mark_read", [chat, low]);
  assert.equal(await unread(BOB), 1);
  await call(BOB, "social_mark_read", [chat, high]);
  assert.equal(await unread(BOB), 0);
  await call(BOB, "social_mark_read", [chat, low]);
  assert.equal(await unread(BOB), 0, "the cursor never goes back");
  assert.equal(await unread(ALICE), 0, "one's own messages never count");
  const read = { conversationId: chat, userId: BOB, lastReadAtMs: Date.parse("2026-01-01T00:00:00Z") };
  assert.deepEqual(await events(ALICE, "read"), [{ ...read, lastReadMessageId: low }, { ...read, lastReadMessageId: high }]);
  assert.equal((await lists(ALICE))[0].peerLastReadAtMs, read.lastReadAtMs);

  await send(ALICE, chat, "one");
  const two = await send(ALICE, chat, "two");
  assert.equal(await unread(BOB), 2);
  await call(ALICE, "social_delete_message", [two.id]);
  assert.equal(await unread(BOB), 1, "deleting an unread message lowers the count");
  await assert.rejects(call(CAROL, "social_mark_read", [chat, high]), /isn't available/);
  await assert.rejects(call(BOB, "social_mark_read", [chat, uuid()]), /isn't available/);
});

test("messages in one transaction never tie", async (t) => {
  const { db, dm } = await database(t);
  const chat = await dm(ALICE, BOB);
  await db.exec(`do $$ begin
    for i in 1..50 loop
      perform public.social_post_message(gen_random_uuid(), '${chat}', '${ALICE}', 'n' || i, null, null);
    end loop;
  end $$`);
  const { rows } = await db.query("select body, extract(epoch from created_at) * 1000 as ms from public.messages order by created_at, id");
  assert.deepEqual(rows.map((r) => r.body), Array.from({ length: 50 }, (_, i) => `n${i + 1}`), "in the order they were sent");
  const times = rows.map((r) => Number(r.ms));
  assert.equal(new Set(times).size, 50);
  assert.ok(times.every(Number.isInteger), "whole milliseconds");
});

test("pages are disjoint and complete across ties", async (t) => {
  const { db, dm, page } = await database(t);
  const chat = await dm(ALICE, BOB);
  // 25 messages, 5 at each moment.
  await db.query(`insert into public.messages (id, conversation_id, sender_id, body, created_at, updated_at)
    select gen_random_uuid(), $1, $2, 'm' || n, ts, ts from generate_series(0, 24) n, lateral (select '2026-01-01T00:00:00Z'::timestamptz + (n / 5) * interval '1 second') x(ts)`, [chat, ALICE]);
  const all = (await db.query("select id from public.messages order by created_at, id")).rows.map((r) => r.id);
  let seen = [];
  let before = null;
  const more = [];
  for (let i = 0; i < 4; i++) {
    const { messages, hasMore } = await page(BOB, chat, before, 7);
    seen = [...messages.map((m) => m.id), ...seen];
    before = messages[0].id;
    more.push(hasMore);
  }
  assert.deepEqual(seen, all, "oldest first, nothing twice, nothing missing");
  assert.deepEqual(more, [true, true, true, false]);
  assert.deepEqual(await page(BOB, chat, before, 7), { messages: [], hasMore: false });
  assert.equal((await page(BOB, chat, null, 25)).hasMore, false, "exactly a page");
  assert.equal((await page(BOB, chat, null, 0)).messages.length, 1, "the size is kept within bounds");
  await assert.rejects(page(BOB, chat, uuid()), /isn't available/);
});

test("body and attachment checks", async (t) => {
  const { db, call, dm, send, page } = await database(t);
  const chat = await dm(ALICE, BOB);
  assert.equal((await send(ALICE, chat, "a\nb")).body, "a\nb");
  assert.equal((await send(ALICE, chat, "é🎧".repeat(500))).body.length, 1500, "1000 characters, however many bytes");
  for (const [body, message] of [["a\tb", /can't be sent/], ["a\u0007b", /can't be sent/], ["a\u007fb", /can't be sent/], ["x".repeat(1001), /1 to 1000/], ["", /1 to 1000/], [" \n ", /1 to 1000/], [null, /1 to 1000/]]) {
    await assert.rejects(send(ALICE, chat, body), message, JSON.stringify(body)?.slice(0, 20));
  }

  const share = await call(ALICE, "social_create_shared_playlist", ["Mix", [song(1)]]);
  const album = { kind: "album", browseId: "MPREb_abc", title: "Album", artist: "Artist", year: "2020", thumb: THUMB };
  const accepted = [
    [{ kind: "track", track: song(1) }, "Shared a song"],
    [album, "Shared an album"],
    [{ kind: "artist", browseId: "UCabc", name: "Artist", thumb: "" }, "Shared an artist"],
    [{ kind: "yt_playlist", browseId: "VLPLabc", title: "Hits", thumb: "https://yt3.ggpht.com/x" }, "Shared a playlist"],
    [share, "Shared a playlist"],
    [{ kind: "podcast", browseId: "MPSPabc", title: "Show", author: "Host", thumb: "https://lh3.googleusercontent.com/x=w60" }, "Shared a podcast"],
    [{ kind: "replay_snapshot", periodLabel: "2026", totalMs: 123456, plays: 42, topTrack: { title: "T", artist: "A", thumb: THUMB }, topArtist: { name: "A", thumb: "" }, topAlbum: null }, "Shared a Replay"],
  ];
  assert.equal(new Set(accepted.map(([a]) => a.kind)).size, 7);
  await db.query("update public.messages set created_at = created_at - interval '1 minute'");
  for (const [attachment, preview] of accepted) {
    assert.deepEqual((await send(ALICE, chat, null, attachment)).attachment, attachment, attachment.kind);
    assert.equal((await call(BOB, "social_list_conversations"))[0].lastMessagePreview, preview);
  }
  assert.equal((await send(ALICE, chat, "listen", album)).body, "listen", "a body and a card together");

  for (const [name, attachment] of Object.entries({
    "an unknown kind": { ...album, kind: "video" },
    "no kind": { track: song(1) },
    "not an object": [album],
    "a javascript: thumb": { ...album, thumb: "javascript:alert(1)" },
    "an http:// thumb": { ...album, thumb: "http://i.ytimg.com/x.jpg" },
    "another host": { ...album, thumb: "https://evil.example/ytimg.com/x.jpg" },
    "a host that only ends alike": { ...album, thumb: "https://evilytimg.com/x.jpg" },
    "a host that only starts alike": { ...album, thumb: "https://ytimg.com.evil.example/x.jpg" },
    "a user name in the address": { ...album, thumb: "https://i.ytimg.com@evil.example/x.jpg" },
    "no thumb": { kind: "album", browseId: "x", title: "t", artist: "a" },
    "a missing id": { kind: "album", title: "t", artist: "a", thumb: "" },
    "a long title": { ...album, title: "x".repeat(301) },
    "a number for a title": { ...album, title: 5 },
    "a song's thumb elsewhere": { kind: "track", track: song(1, { thumb: "https://evil.example/x.jpg" }) },
    "a song's artist photo elsewhere": { kind: "track", track: song(1, { artistImage: "https://evil.example/x.jpg" }) },
    "a song from this computer": { kind: "track", track: song(1, { id: "local:abc" }) },
    "a song's path on this computer": { kind: "track", track: song(1, { localPath: "C:/Music/x.mp3" }) },
    "who added a song": { kind: "track", track: song(1, { addedBy: { userId: ALICE, name: "alice" } }) },
    "a song whose title isn't text": { kind: "track", track: song(1, { title: { x: 1 } }) },
    "a song with no artist": { kind: "track", track: song(1, { artist: undefined }) },
    "a song with a long title": { kind: "track", track: song(1, { title: "x".repeat(301) }) },
    "no song": { kind: "track" },
    "a Replay cover elsewhere": { ...accepted[6][0], topArtist: { name: "A", thumb: "https://evil.example/x" } },
    "a Replay with words for numbers": { ...accepted[6][0], plays: "many" },
    "above 8192 bytes": { ...album, junk: "x".repeat(8192) },
    "a playlist nobody shared": { ...share, shareId: uuid() },
    "a playlist id that isn't one": { ...share, shareId: "x" },
  })) {
    await assert.rejects(send(ALICE, chat, "x", attachment), /That can't be shared/, name);
  }
  await assert.rejects(send(ALICE, chat, "x", { kind: "room_invite", inviteId: uuid(), code: "ABCDEF", title: null, hostName: "alice", track: null, expiresAtMs: 1 }), /That can't be shared/);
  await assert.rejects(send(BOB, chat, null, share), /That can't be shared/, "only the owner sends a share");

  const other = await dm(BOB, CAROL);
  const elsewhere = await send(BOB, other, "elsewhere");
  await assert.rejects(send(BOB, chat, "x", null, elsewhere.id), /isn't in this chat/);
  assert.equal((await page(BOB, chat)).messages.length, 10, "nothing refused was stored");
});

test("playlist limits", async (t) => {
  const { db, call, one, dm, send } = await database(t);
  const create = (tracks, name = "Mix", user = ALICE) => call(user, "social_create_shared_playlist", [name, tracks]);
  const many = (n) => Array.from({ length: n }, (_, i) => song(i));
  for (const [tracks, name] of [
    [[], "Mix"], [many(501), "Mix"], [{}, "Mix"], [null, "Mix"], [[song(1), song(2, { id: "local:x" })], "Mix"], [[song(1, { addedBy: { userId: ALICE, name: "a" } })], "Mix"],
    [[song(1, { thumb: "https://evil.example/x" })], "Mix"], [[song(1, { title: { x: 1 } })], "Mix"], [many(100).map((s) => ({ ...s, album: "x".repeat(3000) })), "Mix"],
  ]) await assert.rejects(create(tracks, name), /That can't be shared/);
  for (const name of ["", "  ", "x".repeat(101), null]) await assert.rejects(create([song(1)], name), /1 to 100/);

  const share = await create([song(1), song(2, { thumb: "https://i.ytimg.com/2" }), song(3), song(4, { thumb: "", duration: 0 })], " My mix ");
  assert.deepEqual(share, { kind: "playlist_snapshot", shareId: share.shareId, name: "My mix", trackCount: 4, totalDurationSec: 600, coverThumbs: [THUMB, "https://i.ytimg.com/2"] });
  assert.equal((await create(many(500))).trackCount, 500);

  const chat = await dm(ALICE, BOB);
  assert.equal(await call(BOB, "social_get_shared_playlist", [share.shareId]), null, "not before it's sent to him");
  const sent = await send(ALICE, chat, null, { ...share, name: "A lie", trackCount: 9999, totalDurationSec: 1, coverThumbs: ["https://evil.example/x"], extra: 1 });
  assert.deepEqual(sent.attachment, share, "the card says what the server knows");
  const read = await call(BOB, "social_get_shared_playlist", [share.shareId]);
  assert.deepEqual([read.shareId, read.name, read.trackCount, read.totalDurationSec, read.coverThumbs, read.tracks.map((s) => s.id)],
    [share.shareId, "My mix", 4, 600, share.coverThumbs, [1, 2, 3, 4].map(YT)]);
  assert.equal((await call(ALICE, "social_get_shared_playlist", [share.shareId])).name, "My mix");
  assert.equal(await call(CAROL, "social_get_shared_playlist", [share.shareId]), null);
  await call(ALICE, "social_remove_friend", [BOB]);
  assert.ok(await call(BOB, "social_get_shared_playlist", [share.shareId]), "still readable after unfriending");
  await call(ALICE, "social_block_user", [BOB]);
  assert.equal(await call(BOB, "social_get_shared_playlist", [share.shareId]), null, "not after a block");
  await call(ALICE, "social_unblock_user", [BOB]);
  assert.ok(await call(BOB, "social_get_shared_playlist", [share.shareId]));
  await call(ALICE, "social_delete_message", [sent.id]);
  assert.equal(await call(BOB, "social_get_shared_playlist", [share.shareId]), null, "nor once the message is deleted");

  for (let i = 2; i < 10; i++) await create([song(i)]);
  await assert.rejects(create([song(1)]), /shared too many playlists recently/, "the 11th in an hour");
  await db.query("update public.shared_playlists set created_at = created_at - interval '2 hours'");
  await create([song(1)]);
  await db.query(`insert into public.shared_playlists (owner_id, name, tracks, cover_thumbs, track_count, total_duration_sec, created_at)
    select $1, 'day', '[]', '[]', 1, 1, now() - interval '3 hours' from generate_series(1, 19)`, [ALICE]);
  await assert.rejects(create([song(1)]), /shared too many playlists recently/, "the 31st in a day");

  await db.query("delete from public.shared_playlists");
  await db.query(`insert into public.shared_playlists (owner_id, name, tracks, cover_thumbs, track_count, total_duration_sec, created_at)
    select $1, 'old ' || n, '[]', '[]', 1, 1, now() - n * interval '2 days' from generate_series(1, 100) n`, [ALICE]);
  const newest = await create([song(1)]);
  const kept = await one("select count(*)::int as n, bool_or(name = 'old 100') as oldest, bool_or(name = 'old 99') as next, bool_or(id = $1) as newest from public.shared_playlists", [newest.shareId]);
  assert.deepEqual(kept, { n: 100, oldest: false, next: true, newest: true });
});

test("the locked-room pass", async (t) => {
  const { db, call, one, befriend, events } = await database(t);
  await befriend(ALICE, BOB);
  await befriend(BOB, CAROL);
  await assert.rejects(call(ALICE, "social_invite_to_room", [BOB]), /not in a room/);
  let room = await call(ALICE, "room_create", ["Night shift"]);
  const hot = { ...song(1), thumb: "https://evil.example/pixel", addedBy: { userId: ALICE, name: "alice" } };
  room = await call(ALICE, "room_update", [room.id, room.seq, hot, 0, true, [], true, ""]);
  const lock = (on) => call(ALICE, "room_update_settings", [room.id, null, null, null, null, on]);
  const join = (user) => call(user, "room_join", [room.code]);
  const status = async () => (await one("select status from public.room_invitations order by created_at desc, id limit 1")).status;
  const older = (what) => db.query(`update public.room_invitations set created_at = created_at - interval '${what}'`);
  await lock(true);
  await assert.rejects(join(CAROL), /locked/);
  await assert.rejects(join(BOB), /locked/);
  await assert.rejects(call(ALICE, "social_invite_to_room", [CAROL]), /aren't taking Room invites/, "not a friend");

  const invited = await call(ALICE, "social_invite_to_room", [BOB]);
  assert.equal(invited.senderId, ALICE);
  assert.deepEqual(invited.attachment, {
    kind: "room_invite", inviteId: invited.attachment.inviteId, code: room.code, title: "Night shift", hostName: "alice",
    track: { ...song(1), thumb: "" }, expiresAtMs: invited.attachment.expiresAtMs,
  });
  assert.ok(Math.abs(invited.attachment.expiresAtMs - Date.now() - 3_600_000) < 60_000);
  const invite = {
    inviteId: invited.attachment.inviteId, inviter: { userId: ALICE, displayName: "alice", handle: null, avatarUrl: null },
    roomCode: room.code, roomTitle: "Night shift", locked: true, expiresAtMs: invited.attachment.expiresAtMs,
  };
  assert.deepEqual(await events(BOB, "room_invite"), [{ invite }]);
  assert.deepEqual(await events(ALICE, "room_invite"), []);
  assert.deepEqual((await call(BOB, "social_bootstrap")).roomInvites, [invite]);
  assert.equal((await call(BOB, "social_list_conversations"))[0].lastMessagePreview, "Room invite");
  await assert.rejects(call(ALICE, "social_invite_to_room", [BOB]), /You just invited them/);
  await assert.rejects(join(CAROL), /locked/, "the pass is Bob's alone");

  const told = (await events(BOB, "state_changed")).length;
  assert.equal((await join(BOB)).members.length, 2);
  assert.equal(await status(), "accepted");
  assert.equal((await events(BOB, "state_changed")).length, told + 1);
  assert.deepEqual((await call(BOB, "social_bootstrap")).roomInvites, []);
  await assert.rejects(call(ALICE, "social_invite_to_room", [BOB]), /already in this room/);
  await assert.rejects(call(BOB, "social_invite_to_room", [CAROL]), /Only the host can invite to a locked room/);
  await call(BOB, "room_leave", [room.id]);
  assert.equal((await join(BOB)).members.length, 2, "it's good for its hour");

  await call(ALICE, "room_remove", [room.id, BOB]);
  assert.equal(await status(), "expired");
  await assert.rejects(join(BOB), /locked/, "removed: the earlier invite no longer opens the door");

  // A non-host invites while the room is open; it's locked before the guest arrives.
  await lock(false);
  await join(BOB);
  await call(BOB, "social_invite_to_room", [CAROL]);
  await lock(true);
  await assert.rejects(join(CAROL), /locked/);

  await call(ALICE, "room_remove", [room.id, BOB]);
  await older("2 minutes");
  await call(ALICE, "social_invite_to_room", [BOB]);
  await call(ALICE, "room_update_settings", [room.id, null, null, null, 2, null]);
  await db.query("insert into public.room_members (room_id, user_id, name) values ($1, $2, 'dave')", [room.id, DAVE]);
  await assert.rejects(join(BOB), /full/);
  assert.equal(await status(), "pending");
  await call(ALICE, "room_remove", [room.id, DAVE]);
  await db.query("update public.room_invitations set expires_at = now() - interval '1 second'");
  await assert.rejects(join(BOB), /locked/, "after its hour");
  assert.deepEqual((await call(BOB, "social_bootstrap")).roomInvites, []);

  // An older pending invite is replaced; a declined one is no pass.
  await older("2 minutes");
  const again = await call(ALICE, "social_invite_to_room", [BOB]);
  assert.equal((await one("select count(*)::int as n from public.room_invitations where status = 'pending' and invitee_id = $1", [BOB])).n, 1);
  await call(CAROL, "social_decline_room_invite", [again.attachment.inviteId]);
  assert.equal(await status(), "pending", "nobody declines somebody else's");
  await call(BOB, "social_decline_room_invite", [again.attachment.inviteId]);
  await assert.rejects(join(BOB), /locked/);

  // The pass is the current host's: it goes when the host changes.
  await older("2 minutes");
  await call(ALICE, "social_invite_to_room", [BOB]);
  await db.query("update public.rooms set max_members = 10, host_id = $1 where id = $2", [DAVE, room.id]);
  await assert.rejects(join(BOB), /locked/);
  await db.query("update public.rooms set host_id = $1 where id = $2", [ALICE, room.id]);
  // It counts only between friends: gone after a block, even one taken back, and after unfriending.
  const listed = async () => (await call(BOB, "social_bootstrap")).roomInvites.length;
  assert.equal(await listed(), 1);
  await call(BOB, "social_block_user", [ALICE]);
  await assert.rejects(join(BOB), /locked/);
  await call(BOB, "social_unblock_user", [ALICE]);
  await assert.rejects(join(BOB), /locked/);
  assert.equal(await listed(), 0);
  await befriend(ALICE, BOB);
  assert.equal(await listed(), 1);
  await call(ALICE, "social_remove_friend", [BOB]);
  await assert.rejects(join(BOB), /locked/);
  assert.equal(await listed(), 0);
  await assert.rejects(call(ALICE, "social_invite_to_room", [BOB]), /aren't taking Room invites/);
  await befriend(ALICE, BOB);
  await call(BOB, "social_update_profile", [null, null, null, false]);
  await assert.rejects(call(ALICE, "social_invite_to_room", [BOB]), /aren't taking Room invites/);
  await call(BOB, "social_update_profile", [null, null, null, true]);
  await older("2 minutes");
  await db.query(`insert into public.room_invitations (room_id, inviter_id, invitee_id, status)
    select $1, $2, $3, 'expired' from generate_series(1, 20)`, [room.id, ALICE, CAROL]);
  await assert.rejects(call(ALICE, "social_invite_to_room", [BOB]), /too many invites/);
});

test("closing the room and deleting the message doesn't reset the invite limit", async (t) => {
  const { db, call, one, befriend, events } = await database(t);
  await befriend(ALICE, BOB);
  let room;
  for (let i = 0; i < 20; i++) {
    room = await call(ALICE, "room_create");
    const invited = await call(ALICE, "social_invite_to_room", [BOB]);
    await call(ALICE, "social_delete_message", [invited.id]);
    await call(ALICE, "room_leave", [room.id]);
  }
  assert.deepEqual((await call(BOB, "social_bootstrap")).roomInvites, [], "the invites to closed rooms aren't listed");
  room = await call(ALICE, "room_create");
  await assert.rejects(call(ALICE, "social_invite_to_room", [BOB]), /too many invites/);
  assert.equal((await events(BOB, "room_invite")).length, 20);

  await db.query("update public.room_invitations set created_at = now() - interval '25 hours'");
  // A room's song isn't checked as closely as a message's: one that can't be shown is left out.
  await call(ALICE, "room_update", [room.id, room.seq, song(1, { title: { x: 1 } }), 0, true, [], true, ""]);
  assert.equal((await call(ALICE, "social_invite_to_room", [BOB])).attachment.track, null);
  assert.equal((await one("select count(*)::int as n from public.room_invitations")).n, 1, "yesterday's are cleared away");
});

test("a refused join changes nothing", async (t) => {
  const { db, call } = await database(t);
  const locked = await call(ALICE, "room_create");
  await call(ALICE, "room_update_settings", [locked.id, null, null, null, null, true]);
  const own = await call(BOB, "room_create");
  await assert.rejects(call(BOB, "room_join", [locked.code]), /locked/);
  assert.deepEqual((await db.query("select room_id from public.room_members where user_id = $1", [BOB])).rows, [{ room_id: own.id }]);
  assert.equal((await call(BOB, "room_ping", [own.id])).hostId, BOB);
});

test("presence", async (t) => {
  const { db, call, befriend } = await database(t);
  await befriend(ALICE, BOB);
  const bob = async () => {
    const list = await call(ALICE, "social_friends_presence");
    assert.equal(list.length, 1);
    return list[0];
  };
  const offline = { userId: BOB, status: "offline", idle: false, track: null, roomCode: null, roomTitle: null, updatedAtMs: 0 };
  assert.deepEqual(await bob(), offline);
  await call(BOB, "social_heartbeat", [true]);
  const online = await bob();
  assert.ok(Math.abs(online.updatedAtMs - Date.now()) < 60_000);
  assert.deepEqual(online, { ...offline, status: "online", updatedAtMs: online.updatedAtMs });
  await call(BOB, "social_heartbeat", [true, song(1)]);
  assert.deepEqual([(await bob()).status, (await bob()).track], ["listening", song(1)]);
  for (const bad of [song(1, { thumb: "https://evil.example/x" }), song(1, { id: "local:x" }), song(1, { title: { x: 1 } }), "x", { id: 1 }]) {
    await call(BOB, "social_heartbeat", [true, JSON.stringify(bad)]);
    assert.equal((await bob()).status, "online", "a song that can't be shown is nothing playing");
  }

  await call(BOB, "social_heartbeat", [true, song(2)]);
  const room = await call(BOB, "room_create", ["Bob's"]);
  const inRoom = async () => {
    const p = await bob();
    return [p.status, p.track?.id, p.roomCode, p.roomTitle];
  };
  assert.deepEqual(await inRoom(), ["in_room", YT(2), room.code, "Bob's"]);
  const settings = (max, locked) => call(BOB, "room_update_settings", [room.id, null, null, null, max, locked]);
  await settings(null, true);
  assert.deepEqual(await inRoom(), ["in_room", YT(2), null, "Bob's"], "no code for a locked room");
  await settings(2, false);
  await call(CAROL, "room_join", [room.code]);
  assert.deepEqual(await inRoom(), ["in_room", YT(2), null, "Bob's"], "nor for a full one");
  await settings(10, false);
  await call(BOB, "room_make_host", [room.id, CAROL]);
  assert.deepEqual(await inRoom(), ["in_room", YT(2), null, "Bob's"], "nor for somebody else's");

  await call(BOB, "social_update_profile", [null, null, false]);
  assert.deepEqual(await bob(), { ...offline, status: "online", updatedAtMs: (await bob()).updatedAtMs }, "not sharing: online and nothing more");
  await call(BOB, "social_update_profile", [null, false, true]);
  assert.deepEqual(await bob(), offline);
  await call(BOB, "social_update_profile", [null, true, true]);
  assert.equal((await bob()).status, "in_room");
  await db.query("update public.social_presence set updated_at = now() - interval '151 seconds'");
  assert.deepEqual(await bob(), offline);
  await call(BOB, "social_heartbeat", [true]);
  await call(BOB, "social_heartbeat", [false]);
  assert.deepEqual((await db.query("select * from public.social_presence")).rows, []);
  assert.deepEqual(await call(CAROL, "social_friends_presence"), [], "friends only");
});

test("realtime policies", async (t) => {
  const { db, as, call, dm, send, events } = await database(t);
  const chat = await dm(ALICE, BOB);
  await send(BOB, chat, "hi");
  const hears = async (user, topic) => (await as(user, "select 1 from realtime.messages where topic = $1", [topic], topic)).length > 0;
  const speaks = (user, topic) => as(user, "insert into realtime.messages (topic, extension, payload, event, private) values ($1, 'broadcast', '{}', 'typing', true)", [topic], topic);
  const mine = `user:${ALICE}`;
  const live = `chat-live:${chat}`;
  assert.equal(await hears(ALICE, mine), true);
  assert.equal(await hears(BOB, mine), false);
  await assert.rejects(speaks(ALICE, mine), /row-level security/);
  await assert.rejects(speaks(BOB, mine), /row-level security/);
  await speaks(ALICE, live);
  await speaks(BOB, live);
  assert.equal(await hears(ALICE, live), true);
  assert.equal(await hears(BOB, live), true);
  assert.equal(await hears(CAROL, live), false);
  await assert.rejects(speaks(CAROL, live), /row-level security/);
  for (const topic of ["chat-live:not-a-uuid", "chat-live:", "user:", "user:x", ""]) {
    await db.query("insert into realtime.messages (topic, extension) values ($1, 'broadcast')", [topic]);
    assert.equal(await hears(ALICE, topic), false, topic);
    await assert.rejects(speaks(ALICE, topic), /row-level security/, topic);
  }
  await call(ALICE, "social_block_user", [BOB]);
  for (const user of [ALICE, BOB]) {
    assert.equal(await hears(user, live), false);
    await assert.rejects(speaks(user, live), /row-level security/);
  }

  // Realtime down: the change still stands.
  const friends = await dm(BOB, CAROL);
  await db.exec("alter function realtime.send(jsonb, text, text, boolean) rename to send_gone");
  const sent = await send(BOB, friends, "still here");
  assert.equal((await call(CAROL, "social_get_messages", [friends])).messages[0].id, sent.id);
  assert.equal((await events(CAROL, "message")).length, 0);
});

test("deleting an account leaves nothing behind", async (t) => {
  const { db, call, dm, send, lists } = await database(t);
  const chat = await dm(ALICE, BOB);
  await dm(ALICE, CAROL);
  const first = await send(ALICE, chat, "from alice");
  await send(BOB, chat, "from bob", null, first.id);
  await call(BOB, "social_toggle_reaction", [first.id, "🔥"]);
  await call(BOB, "social_mark_read", [chat, first.id]);
  const share = await call(ALICE, "social_create_shared_playlist", ["Mix", [song(1)]]);
  await send(ALICE, chat, null, share);
  await call(ALICE, "social_heartbeat", [true, song(1)]);
  await call(ALICE, "social_block_user", [DAVE]);
  await call(ALICE, "room_create");
  await call(ALICE, "social_invite_to_room", [BOB]);
  await db.query("delete from auth.users where id = $1", [ALICE]);
  for (const table of TABLES) {
    const { rows } = await db.query(`select to_jsonb(x)::text as r from public.${table} x`);
    for (const { r } of rows) assert.ok(!r.includes(ALICE), `${table}: ${r}`);
  }
  assert.deepEqual(await lists(BOB), []);
  assert.deepEqual((await call(BOB, "social_bootstrap")).friends, []);
});

test("room_join and room_remove keep their 0009/0002 behaviour", async (t) => {
  const { db, call } = await database(t);
  const room = await call(ALICE, "room_create", [null, null, 15, 2]);
  await assert.rejects(call(BOB, "room_join", ["ZZZZZZ"]), /No room with that code/);
  const joined = await call(BOB, "room_join", [` ${room.code.toLowerCase()} `]);
  assert.deepEqual(joined.members.map((m) => m.name), ["alice", "bob"]);
  assert.equal(joined.activity[0].text, "bob joined");
  assert.equal(joined.seq, room.seq + 1);
  assert.equal((await call(BOB, "room_join", [room.code])).seq, joined.seq, "joining again changes nothing");
  await assert.rejects(call(CAROL, "room_join", [room.code]), /full/);
  // The host's app crashed: joining takes them out first, so the room isn't full and has a host.
  await db.query("update public.room_members set last_seen = now() - interval '4 minutes' where user_id = $1", [ALICE]);
  let state = await call(CAROL, "room_join", [room.code]);
  assert.deepEqual([state.members.map((m) => m.name), state.hostId], [["bob", "carol"], BOB]);

  await assert.rejects(call(CAROL, "room_remove", [room.id, BOB]), /Only the host can do that/);
  await assert.rejects(call(BOB, "room_remove", [room.id, BOB]), /Leave the room instead/);
  state = await call(BOB, "room_remove", [room.id, CAROL]);
  assert.deepEqual(state.members.map((m) => m.name), ["bob"]);
  assert.equal(state.activity[0].text, "carol was removed");
  assert.equal((await call(BOB, "room_remove", [room.id, CAROL])).seq, state.seq, "somebody who isn't there: nothing happens");
  await assert.rejects(call(CAROL, "room_ping", [room.id]), /not in this room/);
  // Joining another room leaves this one, which closes when it's empty.
  const other = await call(ALICE, "room_create");
  await call(BOB, "room_join", [other.code]);
  assert.equal((await db.query("select 1 from public.rooms where id = $1", [room.id])).rows.length, 0);
  await db.query("update public.rooms set expires_at = now() - interval '1 minute'");
  await assert.rejects(call(CAROL, "room_join", [other.code]), /No room with that code/);
});

test("0012: friends hear at once who comes, goes or does something else; nobody hears a plain heartbeat or someone hidden", async (t) => {
  const { db, call, befriend, events } = await database(t);
  for (const sql of [LIVE_PRESENCE, IDLE_PRESENCE, IDLE_PRESENCE]) await db.exec(sql); // twice does no harm
  await befriend(ALICE, BOB);
  let seen = 0;
  const heard = async (user = ALICE) => {
    const all = (await events(user, "presence_changed")).length;
    const news = all - seen;
    seen = all;
    return news;
  };
  await call(BOB, "social_heartbeat", [true]);
  assert.equal(await heard(), 1, "online");
  await call(BOB, "social_heartbeat", [true]);
  assert.equal(await heard(), 0, "still here");
  await call(BOB, "social_heartbeat", [true, song(1)]);
  assert.equal(await heard(), 1, "a song");
  await db.query("update public.social_presence set updated_at = now() - interval '10 minutes' where user_id = $1", [BOB]);
  await heard();
  await call(BOB, "social_heartbeat", [true, song(1)]);
  assert.equal(await heard(), 1, "back after being lost");
  const room = await call(BOB, "room_create");
  assert.equal(await heard(), 1, "in a room");
  await call(BOB, "room_leave", [room.id ?? room.state?.id]);
  assert.equal(await heard(), 1, "out of it");
  await call(BOB, "social_heartbeat", [false]);
  assert.equal(await heard(), 1, "offline");
  await call(BOB, "social_update_profile", [null, false, null, null]);
  assert.equal(await heard(), 1, "hidden from now on");
  await call(BOB, "social_heartbeat", [true]);
  await call(BOB, "room_create");
  assert.equal(await heard(), 0, "nothing gives a hidden person away");
  assert.equal((await events(CAROL, "presence_changed")).length, 0, "strangers hear nothing");
  assert.deepEqual((await events(ALICE, "presence_changed"))[0], {}, "and it says nothing by itself");
});

test("0013: idle is online but away: friends hear of it once, and an older app's heartbeat still works", async (t) => {
  const { db, call, befriend, events } = await database(t);
  await befriend(ALICE, BOB);
  const bob = async () => {
    const [p] = await call(ALICE, "social_friends_presence");
    return [p.status, p.idle];
  };
  const heard = async () => (await events(ALICE, "presence_changed")).length;
  await call(BOB, "social_heartbeat", [true]);
  assert.deepEqual(await bob(), ["online", false]);
  const before = await heard();
  await call(BOB, "social_heartbeat", [true, null, true]);
  assert.deepEqual(await bob(), ["online", true]);
  await call(BOB, "social_heartbeat", [true, null, true]);
  assert.equal(await heard(), before + 1, "said once");
  await call(BOB, "social_heartbeat", [true, null]);
  assert.deepEqual(await bob(), ["online", false], "back");
  assert.equal(await heard(), before + 2);
  await call(BOB, "social_heartbeat", [true, null, true]);
  await call(BOB, "social_update_profile", [null, false, null]);
  assert.deepEqual(await bob(), ["offline", false], "hidden: not even that");
  assert.equal((await db.query("select count(*)::int as n from pg_proc where proname = 'social_heartbeat'")).rows[0].n, 1);
});
