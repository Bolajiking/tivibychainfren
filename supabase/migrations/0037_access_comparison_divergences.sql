-- Durable compare-phase telemetry for the unified access rollout.
--
-- While access_feature_state.phase = 'compare', the app serves the legacy
-- decision and evaluates the new resolver alongside it. Every disagreement is
-- recorded here so the "no unexplained divergence" gate for new_reads can be
-- checked from data instead of short-lived runtime logs.
--
-- One row per distinct disagreement shape (route, resource, both decisions and
-- the new resolver's reason), counted rather than appended, so a busy resource
-- cannot grow the table without bound. Viewer wallets are never stored.
--
-- Review workflow: set explanation (and explained_at/explained_by) once a row
-- is understood. A row is "unexplained" while explanation is null.

create table if not exists access_comparison_divergences (
  id bigint generated always as identity primary key,
  route text not null check (route in ('playback', 'content_policy')),
  creator_id text not null,
  resource_kind text not null check (resource_kind in ('livestream', 'vod')),
  resource_id text not null,
  legacy_allowed boolean not null,
  new_allowed boolean not null,
  new_reason text not null,
  viewer_authenticated boolean not null,
  occurrences bigint not null default 1 check (occurrences > 0),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  explanation text,
  explained_at timestamptz,
  explained_by text,
  constraint access_comparison_divergences_differ check (legacy_allowed <> new_allowed),
  constraint access_comparison_divergences_identity unique (
    route, creator_id, resource_kind, resource_id, legacy_allowed, new_allowed, new_reason, viewer_authenticated
  )
);

create index if not exists access_comparison_divergences_unexplained_idx
  on access_comparison_divergences(last_seen_at desc) where explanation is null;

alter table access_comparison_divergences enable row level security;
revoke all on access_comparison_divergences from public, anon, authenticated;
grant select, update on access_comparison_divergences to service_role;

-- Only records while the rollout is in compare; returns false otherwise so a
-- stale caller cannot write rows after the phase has moved on.
create or replace function record_access_comparison_divergence(
  p_route text,
  p_creator_id text,
  p_resource_kind text,
  p_resource_id text,
  p_legacy_allowed boolean,
  p_new_allowed boolean,
  p_new_reason text,
  p_viewer_authenticated boolean
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_phase text;
begin
  if p_legacy_allowed is null or p_new_allowed is null or p_legacy_allowed = p_new_allowed then
    return false;
  end if;
  select phase into v_phase from access_feature_state where feature_key = 'unified_access';
  if v_phase is distinct from 'compare' then
    return false;
  end if;
  insert into access_comparison_divergences as d (
    route, creator_id, resource_kind, resource_id,
    legacy_allowed, new_allowed, new_reason, viewer_authenticated
  ) values (
    p_route, lower(trim(p_creator_id)), p_resource_kind, p_resource_id,
    p_legacy_allowed, p_new_allowed, left(coalesce(p_new_reason, 'unknown'), 64), coalesce(p_viewer_authenticated, false)
  )
  on conflict on constraint access_comparison_divergences_identity do update
    set occurrences = d.occurrences + 1,
        last_seen_at = now();
  return true;
end;
$$;
revoke all on function record_access_comparison_divergence(text, text, text, text, boolean, boolean, text, boolean)
  from public, anon, authenticated;
grant execute on function record_access_comparison_divergence(text, text, text, text, boolean, boolean, text, boolean)
  to service_role;
