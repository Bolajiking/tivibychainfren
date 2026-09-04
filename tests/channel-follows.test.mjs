import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("follow route delegates one atomic, idempotent relationship write", async () => {
  const source = await read("src/app/api/channels/[username]/follow/route.ts");
  assert.match(source, /\.rpc\(["']follow_channel["']/);
  assert.match(source, /followerCount/);
  assert.doesNotMatch(source, /\.from\(["']subscriptions["']\)/);
  assert.doesNotMatch(source, /channel_access_grants|content_entitlements/);
  assert.doesNotMatch(source, /subscriberCount\s*:/);
});

test("follow transaction writes canonical follows and only a rollback-safe free mirror", async () => {
  const sql = await read("supabase/migrations/0031_access_domains.sql");
  const body = sql.match(/create or replace function follow_channel\([\s\S]*?revoke all on function follow_channel/i)?.[0] ?? "";
  assert.match(sql, /create or replace function follow_channel\(/i);
  assert.match(sql, /insert into channel_follows[\s\S]*on conflict \(creator_id, follower_address\) do nothing/i);
  assert.match(sql, /select phase[\s\S]*from access_feature_state/i);
  assert.match(sql, /where feature_key = 'unified_access'[\s\S]*for share/i);
  assert.match(sql, /v_phase <> 'legacy_rollback_closed'[\s\S]*insert into subscriptions/i);
  assert.match(sql, /view_mode[\s\S]*'free'/i);
  assert.match(sql, /not exists[\s\S]*s\.view_mode = 'free'/i);
  assert.doesNotMatch(body, /insert into channel_access_grants|insert into content_entitlements/i);
});

test("follower and active-member counts come from separate domains", async () => {
  const data = await read("src/lib/data.ts");
  const profile = await read("src/app/api/profile/route.ts");
  const sql = await read("supabase/migrations/0031_access_domains.sql");
  assert.match(data, /getCreatorFollowerCount[\s\S]*getCreatorAudienceCounts/);
  assert.match(data, /getCreatorMemberCount[\s\S]*getCreatorAudienceCounts/);
  assert.match(data, /\.rpc\(["']get_channel_audience_counts["']/);
  assert.match(sql, /get_channel_audience_counts[\s\S]*from channel_follows[\s\S]*from channel_access_grants/i);
  assert.match(profile, /followerCount/);
  assert.match(profile, /activeMemberCount/);
  assert.match(profile, /\.rpc\(["']get_channel_audience_counts["']/);
  assert.doesNotMatch(`${data}\n${profile}`, /\.limit\(5000\)/);
});

test("client follow state and navigation use follower language", async () => {
  const [session, rails] = await Promise.all([
    read("src/lib/store/session.ts"),
    read("src/components/nav/Rails.tsx"),
  ]);
  assert.match(session, /followingIds/);
  assert.match(session, /followedChannels/);
  assert.match(session, /follow:/);
  assert.match(session, /isFollowing:/);
  assert.doesNotMatch(session, /subscribedTo|subscriptions:/);
  assert.match(rails, /followedChannels/);
  assert.doesNotMatch(rails, /subscriptions/);
  assert.doesNotMatch(`${session}\n${rails}`, /Subscribers/);
});

test("legacy playback explicitly rejects free follow mirrors", async () => {
  const source = await read("src/app/api/livepeer/playback/[playbackId]/route.ts");
  assert.match(source, /\.from\(["']subscriptions["']\)[\s\S]*\.eq\(["']view_mode["'],\s*["']monthly["']\)/);
});

test("database verification covers rollback-window and closed-window follow writes", async () => {
  const checker = await read("scripts/access-migration-check.mjs");
  assert.match(checker, /follow transaction rollback mirror/i);
  assert.match(checker, /follow transaction wrote a mirror after rollback closed/i);
  assert.match(checker, /PERFORM follow_channel/i);
  assert.match(checker, /database-side audience aggregation mismatch/i);
  assert.match(checker, /canonical follow hydration projection mismatch/i);
});

test("canonical follows hydrate the navigation and failed writes never become local follows", async () => {
  const [api, hydrator, providers, addChannel, channel, live, vod] = await Promise.all([
    read("src/app/api/follows/route.ts"),
    read("src/lib/auth/FollowsHydrator.tsx"),
    read("src/app/providers.tsx"),
    read("src/components/nav/AddChannel.tsx"),
    read("src/components/channel/ChannelLanding.tsx"),
    read("src/components/watch/LiveWatch.tsx"),
    read("src/components/watch/VodWatch.tsx"),
  ]);
  assert.match(api, /follower_address/);
  assert.match(api, /followedChannels/);
  assert.match(hydrator, /getFollowedChannels/);
  assert.match(hydrator, /replaceFollows/);
  assert.match(hydrator, /expectedRevision/);
  assert.match(hydrator, /followRevision/);
  assert.match(hydrator, /!applied[\s\S]*load\(attempt \+ 1\)/);
  assert.match(providers, /<FollowsHydrator/);
  for (const [source, commitPattern] of [
    [addChannel, /\n\s*follow\(creator\.creatorId/],
    [channel, /\n\s*follow\(creator\.creatorId/],
    [live, /\n\s*follow\(creator\.creatorId/],
    [vod, /\n\s*rememberFollow\(creator\.creatorId/],
  ]) {
    const request = source.indexOf("followCreator(");
    const relativeCommit = source.slice(request + 1).search(commitPattern);
    const commit = relativeCommit < 0 ? -1 : request + 1 + relativeCommit;
    assert.ok(request >= 0 && commit > request, "local follow state must be committed only after the request");
    assert.match(source, /Couldn't save that follow/);
  }
});

test("new user-facing surfaces consistently say followers and members", async () => {
  const sources = await Promise.all([
    "src/components/dashboard/StoreManager.tsx",
    "src/components/dashboard/ChatDashboard.tsx",
    "src/components/dashboard/StreamsManager.tsx",
    "src/components/dashboard/VideoManager.tsx",
    "src/components/dashboard/MonetizationDashboard.tsx",
    "src/components/money/PurchaseSheet.tsx",
    "src/components/money/UnlockGate.tsx",
    "src/components/cards/Cards.tsx",
    "src/lib/mock/seed.ts",
    "src/lib/usePaymentFlow.ts",
    "src/lib/payments/PaymentRecoveryBridge.tsx",
    "src/app/[username]/layout.tsx",
  ].map(read));
  assert.doesNotMatch(sources.join("\n"), /SUBSCRIBERS|Subscribers|subscriber content|New subscriber|Subscribed|Subscribe to|Subscription price|Subscription tier|Confirm subscription|shop and subscribe/);
});

test("follow confirmation fails closed and rejects non-confirming responses", async () => {
  const [route, client] = await Promise.all([
    read("src/app/api/channels/[username]/follow/route.ts"),
    read("src/lib/profile-client.ts"),
  ]);
  assert.match(route, /if \(!MOCK_MODE\)[\s\S]*server_unconfigured[\s\S]*503/);
  assert.match(client, /data\?\.following !== true/);
});
