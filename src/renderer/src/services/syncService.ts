import { apiClient, ConflictError } from './apiClient';
import { useAccountStore } from '@/stores/accountStore';
import { useTeamStore } from '@/stores/teamStore';
import { useCollectionStore } from '@/stores/collectionStore';
import { useEnvironmentStore } from '@/stores/environmentStore';
import { useTeamVariablesStore } from '@/stores/teamVariablesStore';
import { usePendingAssignmentsStore } from '@/stores/pendingAssignmentsStore';
import { useAdminNotificationsStore } from '@/stores/adminNotificationsStore';
import { useDialogStore } from '@/stores/dialogStore';
import { toast } from '@/stores/toastStore';
import type { Collection, Environment, TeamVariable } from '@/types';

/*
 * Owns all awareness of "sync this to the server." collectionStore itself
 * stays pure local state; this module watches it, pushes team-tagged edits,
 * and pulls periodic changes.
 *
 * A pull merge must not immediately re-trigger a push of the very data it
 * just wrote (feedback loop) — the `applyingRemote` flag suppresses the
 * push-on-mutation watcher for the duration of any remote-origin write.
 *
 * Unlike the browser extension (multiple independent pages + a background
 * worker, each with its own in-memory store copy, needing a
 * `browser.storage.onChanged` listener to stay in sync), this desktop app
 * has exactly one window/renderer holding the one live store — so that
 * cross-context propagation problem doesn't exist here.
 */

let applyingRemote = false;
/** Last known pushed/pulled `updatedAt` per collection id, to diff future local edits. */
const pushedVersions = new Map<string, number>();

/** This device's role on `teamId`, or undefined if the team isn't known locally. */
function roleForTeam(teamId: string): string | undefined {
  return useTeamStore.getState().teams.find((t) => t.id === teamId)?.role;
}

async function pushTeamCollection(teamId: string, collection: Collection) {
  try {
    const updated = await apiClient.updateRemoteCollection(teamId, collection);
    pushedVersions.set(collection.id, updated.updatedAt);
    applyingRemote = true;
    useCollectionStore.setState((s) => ({
      collections: s.collections.map((c) =>
        c.id === collection.id ? { ...c, updatedAt: updated.updatedAt } : c,
      ),
    }));
  } catch (err) {
    if (err instanceof ConflictError) {
      // Confirmed rule: server wins, no merge UI. Adopt its copy.
      const current = err.current as Collection;
      pushedVersions.set(collection.id, current.updatedAt);
      applyingRemote = true;
      useCollectionStore.getState().mergeSync(teamId, [current], []);
      toast.info(`"${current.name}" was updated elsewhere — synced the latest version.`);
    }
    // Network/other errors: leave local state; the next mutation or poll retries.
  } finally {
    applyingRemote = false;
  }
}

function onCollectionsChanged(
  state: ReturnType<typeof useCollectionStore.getState>,
  prevState: ReturnType<typeof useCollectionStore.getState>,
) {
  if (applyingRemote) return;

  for (const c of state.collections) {
    if (!c.teamId) continue;
    const known = pushedVersions.get(c.id);
    if (known === undefined) {
      // First time we've seen this team-tagged collection in this context
      // (e.g. just rehydrated) — record its version without pushing.
      pushedVersions.set(c.id, c.updatedAt);
      continue;
    }
    if (c.updatedAt > known) {
      pushedVersions.set(c.id, c.updatedAt); // optimistic, avoids duplicate concurrent pushes
      // Plain members get a local-only, read-through view of shared
      // collections — the server rejects their writes anyway (403), so
      // don't even attempt the round trip; their edit just stays on-device.
      if (roleForTeam(c.teamId) === 'member') continue;
      void pushTeamCollection(c.teamId, c);
    }
  }

  const currentIds = new Set(state.collections.map((c) => c.id));
  for (const prev of prevState.collections) {
    if (prev.teamId && !currentIds.has(prev.id)) {
      const role = roleForTeam(prev.teamId);
      pushedVersions.delete(prev.id);
      if (role === 'member') {
        // A plain member can't persist a real delete (the server would
        // 403 an owner/admin-only destroy), so this instead declines their
        // own assignment — the fix for deleted shared collections
        // reappearing after re-login: previously this was a silent no-op,
        // meaning the server never learned about the removal at all and
        // the very next sync pull re-added its still-existing server copy.
        void apiClient.leaveTeamCollection(prev.teamId, prev.id).catch(() => {
          // Best-effort: if this fails, their assignment is still
          // 'accepted' server-side, so it may reappear on next pull, which is safe.
        });
        continue;
      }
      void apiClient.deleteRemoteCollection(prev.teamId, prev.id).catch(() => {
        // Best-effort: if this fails the item may reappear on next pull, which is safe.
      });
    }
  }
}

/**
 * Clears team-tagged collections from local state on logout. Without the
 * `applyingRemote` guard, the collections.subscribe() watcher above sees
 * this the same as a user deleting every team collection they can see — and
 * for an owner/admin, that pushes a *real* DELETE to the server for each
 * one. This wrapper is the only safe way to call `clearTeamCollections()`;
 * never call it directly from a logout handler.
 */
export function clearTeamCollectionsOnLogout(): void {
  applyingRemote = true;
  try {
    useCollectionStore.getState().clearTeamCollections();
  } finally {
    applyingRemote = false;
  }
}

/**
 * Last known pushed/pulled `{teamId, updatedAt}` per *environment variable*
 * id, but ONLY for ids this device itself shares (i.e. ones that appear, or
 * once appeared, in `desiredSharedVariables()` below) — never for a
 * teammate's own shared variable, even though those live in the exact same
 * per-team pool and flow through the exact same `/sync` response.
 *
 * This distinction is load-bearing, not cosmetic: `onEnvironmentsChanged`'s
 * delete-detection loop deletes (locally AND on the server) anything in this
 * map that's no longer in `desired`. A teammate's variable can never be in
 * this device's `desired` — it only ever exists in a DIFFERENT device's
 * local environments — so if it ever ended up in this map, the very next
 * `onEnvironmentsChanged` run (triggered by literally any environment-store
 * change: switching the active environment, editing an unrelated variable,
 * creating an environment) would delete it for real, for every teammate.
 * This exact thing used to happen: `runSyncTick` unconditionally copied every
 * pulled row (including teammates') into this map, and `initSyncService`
 * seeded it the same way at startup. Never populate this map from a team's
 * full pool again — only ever add an id that's already confirmed present in
 * `desired`, via `seedPushedVariableVersions()` or a successful push.
 */
const pushedVariableVersions = new Map<string, { teamId: string; updatedAt: number }>();

/** Every `shared` variable across all local environments, by id. Empty keys are dropped. */
function desiredSharedVariables(
  environments: Environment[],
): Map<string, { envId: string; key: string; value: string; teamId?: string }> {
  const map = new Map<string, { envId: string; key: string; value: string; teamId?: string }>();
  for (const env of environments) {
    for (const v of env.variables) {
      if (v.shared && v.key.trim() !== '') {
        map.set(v.id, { envId: env.id, key: v.key.trim(), value: v.value, teamId: v.sharedTeamId });
      }
    }
  }
  return map;
}

/**
 * Seeds `pushedVariableVersions` for every variable this device itself
 * shares locally, by matching it against the already-synced team pool(s) —
 * never the other way around (iterating a team's pool and importing
 * whatever's in it), which is what let a teammate's variable leak into this
 * map in the first place. A pinned variable only ever needs to be checked
 * against its own pinned team; an unpinned (legacy, pre-`sharedTeamId`)
 * share's team isn't known yet, so every team the user belongs to is
 * checked for a matching id.
 */
function seedPushedVariableVersions(): void {
  const desired = desiredSharedVariables(useEnvironmentStore.getState().environments);
  const teamIds = useTeamStore.getState().teams.map((t) => t.id);
  for (const [id, { teamId: pinnedTeamId }] of desired) {
    if (pushedVariableVersions.has(id)) continue;
    for (const teamId of pinnedTeamId ? [pinnedTeamId] : teamIds) {
      const found = useTeamVariablesStore.getState().variablesByTeam[teamId]?.find((v) => v.id === id);
      if (found) {
        pushedVariableVersions.set(id, { teamId, updatedAt: found.updatedAt });
        break;
      }
    }
  }
}

/**
 * Pins a variable to the team it's shared to, recorded on the variable
 * itself (`sharedTeamId`) rather than re-derived later from whatever team
 * happens to be active — see that field's doc comment for the bug this
 * fixes. Guarded with `applyingRemote` like every other self-write in this
 * module: without it, this `set()` would synchronously re-enter
 * `onEnvironmentsChanged` (zustand calls subscribers synchronously) before
 * `pendingVariablePushes` is marked below, firing a second concurrent push
 * for the same id.
 */
function pinSharedVariableTeam(envId: string, varId: string, teamId: string): void {
  applyingRemote = true;
  try {
    useEnvironmentStore.getState().updateVariable(envId, varId, { sharedTeamId: teamId });
  } finally {
    applyingRemote = false;
  }
}

/**
 * ids currently mid-flight to the server. Guards `onEnvironmentsChanged`
 * against firing a second concurrent push for the same id before the first
 * resolves — without conflating "attempted" with "confirmed" the way
 * optimistically pre-setting `pushedVariableVersions` used to: a failed
 * create looked identical to a successful one afterward, so every future
 * edit retried it as an *update* against a row that was never created — a
 * 404 that never surfaces and never recovers. `pushedVariableVersions` now
 * only ever changes on a confirmed server response (success or conflict).
 */
const pendingVariablePushes = new Set<string>();

async function pushSharedVariableUpsert(
  teamId: string,
  id: string,
  key: string,
  value: string,
  isNew: boolean,
): Promise<void> {
  const now = Date.now();
  const draft: TeamVariable = { id, key, value, createdAt: now, updatedAt: now };
  try {
    const saved = isNew
      ? await apiClient.createTeamVariable(teamId, draft)
      : await apiClient.updateTeamVariable(teamId, draft);
    pushedVariableVersions.set(id, { teamId, updatedAt: saved.updatedAt });
    useTeamVariablesStore.getState().upsertLocal(teamId, saved);
  } catch (err) {
    // A conflict response doesn't always carry `current` (e.g. the
    // cross-team id-reuse case below rejects with just a message) — treat
    // it the same as a network error rather than crash on a missing field.
    if (err instanceof ConflictError && err.current) {
      // Same rule as collections: server wins, no merge UI.
      const current = err.current as TeamVariable;
      pushedVariableVersions.set(id, { teamId, updatedAt: current.updatedAt });
      useTeamVariablesStore.getState().upsertLocal(teamId, current);
      toast.info(`Shared variable "${current.key}" was updated elsewhere — synced the latest version.`);
    }
    // Otherwise: leave pushedVariableVersions untouched (still absent for a
    // failed create) so the next environment edit or poll correctly retries
    // as whichever operation it actually still needs to be.
  } finally {
    pendingVariablePushes.delete(id);
  }
}

async function pushSharedVariableDelete(teamId: string, id: string): Promise<void> {
  pushedVariableVersions.delete(id);
  try {
    await apiClient.deleteTeamVariable(teamId, id);
  } catch {
    // Best-effort: if this fails the item may reappear on next pull, which is safe.
  } finally {
    useTeamVariablesStore.getState().removeLocal(teamId, id);
  }
}

function onEnvironmentsChanged(
  state: ReturnType<typeof useEnvironmentStore.getState>,
  _prevState: ReturnType<typeof useEnvironmentStore.getState>,
) {
  if (applyingRemote) return;
  const activeTeamId = useTeamStore.getState().activeTeamId;

  const desired = desiredSharedVariables(state.environments);

  for (const [id, { envId, key, value, teamId: pinnedTeamId }] of desired) {
    if (pendingVariablePushes.has(id)) continue; // already pushing this one — let it finish before re-evaluating

    const known = pushedVariableVersions.get(id);
    if (!known) {
      // Never pushed in this process yet. A variable keeps the team it was
      // first shared to forever after (pinned via `sharedTeamId`) — only an
      // explicit unshare ever removes it from that team's pool, so this
      // never re-targets an already-pinned variable at whatever team
      // happens to be active right now.
      const teamId = pinnedTeamId ?? activeTeamId;
      if (!teamId) continue; // nothing shared yet and no team active — can't pick a target
      if (!pinnedTeamId) pinSharedVariableTeam(envId, id, teamId);
      pendingVariablePushes.add(id);
      void pushSharedVariableUpsert(teamId, id, key, value, true);
      continue;
    }
    // Already confirmed to live under `known.teamId` — always push further
    // edits there, regardless of which team is currently active on this
    // device. Backfills the pin for a variable shared before this field
    // existed.
    if (!pinnedTeamId) pinSharedVariableTeam(envId, id, known.teamId);
    const local = useTeamVariablesStore.getState().variablesByTeam[known.teamId]?.find((v) => v.id === id);
    if (!local || local.key !== key || local.value !== value) {
      pendingVariablePushes.add(id);
      void pushSharedVariableUpsert(known.teamId, id, key, value, false);
    }
  }

  // Safe only because `pushedVariableVersions` is guaranteed to hold
  // nothing but ids this device itself shares (see its doc comment) — every
  // one of those really did just disappear from this device's own
  // `desired`, i.e. the user unshared or deleted it locally, which is the
  // only case that should ever delete a teammate-visible row.
  for (const [id, known] of pushedVariableVersions) {
    if (!desired.has(id)) void pushSharedVariableDelete(known.teamId, id);
  }
}

/**
 * Removes a variable from a team's shared pool. If it originated from one of
 * this device's own environments (flagged `shared`), unsharing it locally is
 * enough — `onEnvironmentsChanged` picks up the flip and pushes the delete.
 * Otherwise (e.g. a variable shared by a teammate, not present in any local
 * environment) it's removed from the pool directly.
 */
export function unshareTeamVariable(teamId: string, variableId: string): void {
  for (const env of useEnvironmentStore.getState().environments) {
    const match = env.variables.find((v) => v.id === variableId);
    if (match?.shared) {
      // Clears the pin too, so a future re-share starts fresh from whatever
      // team is active at that point rather than reusing this one.
      useEnvironmentStore
        .getState()
        .updateVariable(env.id, variableId, { shared: false, sharedTeamId: undefined });
      return;
    }
  }
  void pushSharedVariableDelete(teamId, variableId);
}

let initialized = false;

/**
 * Wires the push-on-mutation watchers (once per page). Safe to call
 * repeatedly. Poll *scheduling* itself lives in `hooks/useTeamSync.ts`
 * (focus-aware fast/slow cadence), not here.
 */
export function initSyncService(): void {
  if (initialized) return;
  initialized = true;

  for (const c of useCollectionStore.getState().collections) {
    if (c.teamId) pushedVersions.set(c.id, c.updatedAt);
  }

  // Only ever seeds ids this device itself shares (see
  // `seedPushedVariableVersions` and the invariant on `pushedVariableVersions`
  // above) — checked against every team the user belongs to, not just the
  // currently active one, since a shared variable can be pinned to a team
  // other than whichever one is active (see `sharedTeamId`), and
  // `runAllTeamsSync` already syncs every team's pool locally.
  seedPushedVariableVersions();

  useCollectionStore.subscribe(onCollectionsChanged);
  useEnvironmentStore.subscribe(onEnvironmentsChanged);
}

/** Shares a local (untagged) collection with a team: creates it remotely, optionally assigning it to specific member(s) right away. */
export async function shareCollectionToTeam(
  collectionId: string,
  teamId: string,
  userIds: string[] = [],
): Promise<void> {
  const collection = useCollectionStore.getState().collections.find((c) => c.id === collectionId);
  if (!collection) throw new Error('Collection not found');

  const created = await apiClient.createRemoteCollection(teamId, collection, userIds);
  pushedVersions.set(collectionId, created.updatedAt);
  applyingRemote = true;
  try {
    useCollectionStore.setState((s) => ({
      collections: s.collections.map((c) =>
        c.id === collectionId
          ? { ...c, teamId, updatedAt: created.updatedAt, createdBy: created.createdBy }
          : c,
      ),
    }));
  } finally {
    applyingRemote = false;
  }
}

/**
 * Unshares a collection: removes it from the team on the server (soft
 * delete — every other assignee's next /sync reports it in
 * deletedCollectionIds, same as a real delete) while keeping this device's
 * copy, converted back into a personal (non-team) collection instead of
 * being removed locally too.
 */
export async function unshareCollection(collectionId: string, teamId: string): Promise<void> {
  await apiClient.unshareCollection(teamId, collectionId);
  pushedVersions.delete(collectionId);
  applyingRemote = true;
  try {
    useCollectionStore.setState((s) => ({
      collections: s.collections.map((c) =>
        c.id === collectionId ? { ...c, teamId: undefined, createdBy: undefined } : c,
      ),
    }));
  } finally {
    applyingRemote = false;
  }
}

// `lastSyncedAt` is a persisted cursor — the server's `/sync` only returns
// collections/variables *changed since* it, so anything that ever let the
// cursor advance past data the client hadn't actually durably saved (the
// collectionStore hydration race fixed above is one concrete way this
// happened) leaves that data permanently invisible: nothing about it will
// ever look "changed" to the server again. Forcing one full resync
// (since=0) per team the first time it's synced in this process's lifetime
// self-heals that class of drift automatically — for every current or
// future cause of it, not just the one bug already found — without
// requiring the user to notice anything or take any action. Cheap: once
// per team per cold start (fresh app launch), not on every periodic poll tick.
const fullyResyncedTeams = new Set<string>();

/**
 * `silent` skips the `isSyncing` flag that drives the toolbar's spinning
 * icon — for a periodic background poll, spinning on every tick reads as
 * constant activity even though nothing visibly changed; the icon should
 * only animate for a sync the user actually asked for (manual click).
 */
export async function runSyncTick(teamId: string, opts?: { silent?: boolean }): Promise<void> {
  if (!opts?.silent) useTeamStore.getState().setSyncing(true);
  try {
    const forceFullResync = !fullyResyncedTeams.has(teamId);
    const since = forceFullResync ? 0 : (useTeamStore.getState().lastSyncedAt[teamId] ?? 0);
    const res = await apiClient.fetchSync(teamId, since);
    fullyResyncedTeams.add(teamId);

    applyingRemote = true;
    try {
      useCollectionStore.getState().mergeSync(teamId, res.collections, res.deletedCollectionIds);
      useTeamVariablesStore.getState().mergeSync(teamId, res.variables, res.deletedVariableIds);
    } finally {
      applyingRemote = false;
    }

    for (const c of res.collections) pushedVersions.set(c.id, c.updatedAt);
    for (const id of res.deletedCollectionIds) pushedVersions.delete(id);

    // Only refreshes an id already tracked (one this device itself shares)
    // — never adds a new one straight from the pulled rows. `res.variables`
    // includes every teammate's shared variable too, and adding those here
    // is exactly the bug `pushedVariableVersions`'s doc comment warns about:
    // the next `onEnvironmentsChanged` run would see them as "no longer
    // desired" (they were never in this device's own `desired` to begin
    // with) and delete them, locally and on the server, for every teammate.
    for (const v of res.variables) {
      if (pushedVariableVersions.has(v.id)) {
        pushedVariableVersions.set(v.id, { teamId, updatedAt: v.updatedAt });
      }
    }
    for (const id of res.deletedVariableIds) pushedVariableVersions.delete(id);

    useTeamStore.getState().recordSync(teamId, res.serverTime);
    useTeamStore.getState().setSyncError(null);
  } catch (err) {
    useTeamStore.getState().setSyncError(err instanceof Error ? err.message : 'Sync failed');
  } finally {
    if (!opts?.silent) useTeamStore.getState().setSyncing(false);
  }
}

/**
 * Runs one polling pass across every team the user belongs to. No-op if logged out.
 *
 * `skipRehydrate` must be passed by callers that just wrote `session`/`teams`
 * themselves in this same tick (e.g. right after login). Rehydrating there
 * races that write's own (unawaited) persist to storage — if the read wins,
 * it silently overwrites the fresh in-memory state with the still-in-flight
 * or stale on-disk copy (session reverts to null, or teams to []), aborting
 * the sync below with no error and an empty workspace.
 *
 * Re-entrancy guarded: `useTeamSync.ts`'s mount effect, its timer/focus tick,
 * and `LoginDialog.tsx`'s post-login call can all fire within the same
 * moment (e.g. logging in bumps `teamCount`, which independently re-triggers
 * the mount effect). Without a guard, two overlapping passes could both hit
 * the same push conflict and each show their own toast — the concrete cause
 * of reported duplicate sync notifications. A caller that arrives while a
 * pass is already running just joins that same in-flight promise instead of
 * starting a second one.
 */
let syncInFlight: Promise<void> | null = null;

export function runAllTeamsSync(opts?: { skipRehydrate?: boolean; silent?: boolean }): Promise<void> {
  if (syncInFlight) return syncInFlight;
  syncInFlight = runAllTeamsSyncInner(opts).finally(() => {
    syncInFlight = null;
  });
  return syncInFlight;
}

async function runAllTeamsSyncInner(opts?: { skipRehydrate?: boolean; silent?: boolean }): Promise<void> {
  if (!opts?.skipRehydrate) {
    // Storage hydration is async (IPC round-trip to the main process) — make
    // sure it has finished before trusting `session`/`teams`, otherwise a poll
    // that fires very early (e.g. on first mount) could read stale (empty)
    // initial state and silently skip.
    //
    // collections/teamVariables need the same guard for a different reason:
    // mergeSync (below, via runSyncTick) upserts the *pulled delta* onto
    // whatever's currently in memory — `{ ...current, ...incoming }` — so if
    // this sync's network round trip resolves before that store's own
    // (separate, unawaited) persist hydration finishes, mergeSync runs
    // against an empty in-memory array, and the truncated result (just this
    // delta) gets persisted, silently overwriting the real on-disk data.
    //
    // This rehydrate is itself a remote-origin write to collectionStore, so
    // it must suppress onCollectionsChanged like every other one does
    // (clearTeamCollectionsOnLogout, runSyncTick's mergeSync below). Without
    // `applyingRemote` here, a share/create whose own persist-to-disk write
    // is still in flight gets clobbered back to its pre-share on-disk
    // snapshot by this read — which looks exactly like "the user deleted
    // every team collection" to the owner/admin branch, and pushes a real
    // server-side DELETE for something that was never actually removed.
    applyingRemote = true;
    try {
      await useAccountStore.persist.rehydrate();
      await useTeamStore.persist.rehydrate();
      await useCollectionStore.persist.rehydrate();
      await useTeamVariablesStore.persist.rehydrate();
    } finally {
      applyingRemote = false;
    }
  }

  const session = useAccountStore.getState().session;
  if (!session) return;

  // An unverified account is inactive server-side (every team/collection
  // endpoint 403s) — surface the verification screen instead of spending a
  // poll cycle on requests that can't succeed yet. Covers reopening the app
  // with an already-unverified session, not just the register/login moment.
  if (!session.user.emailVerified) {
    useDialogStore.getState().openLogin();
    return;
  }

  // Refresh the team membership list itself before syncing each team's
  // collections/variables. Without this, being newly added to a team (or a
  // team gaining collections you'd never synced before) stays invisible
  // until the next login — polling only ever synced teams already known
  // locally, never discovered new ones.
  try {
    const { teams } = await apiClient.fetchTeams();
    useTeamStore.getState().setTeams(teams);
  } catch {
    // Offline or a transient failure — fall back to the already-known list.
  }

  for (const team of useTeamStore.getState().teams) {
    await runSyncTick(team.id, { silent: opts?.silent });
  }

  try {
    const { assignments } = await apiClient.fetchPendingAssignments();
    usePendingAssignmentsStore.getState().setAll(assignments);
  } catch {
    // Offline/transient — keep showing the last known list.
  }

  try {
    const { notifications } = await apiClient.fetchPendingNotifications();
    useAdminNotificationsStore.getState().setAll(notifications);
  } catch {
    // Offline/transient — keep showing the last known list.
  }
}
