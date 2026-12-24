import { createContext, memo, useCallback, useContext, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FilePlus2,
  Folder,
  FolderPlus,
  Inbox,
  Pencil,
  ScrollText,
  Play,
  Plus,
  Search,
  Trash2,
  Upload,
  User,
  UserMinus,
  Users,
  Zap,
} from 'lucide-react';
import { useCollectionStore } from '@/stores/collectionStore';
import { useRequestStore } from '@/stores/requestStore';
import { useEnvironmentStore } from '@/stores/environmentStore';
import { useTeamStore } from '@/stores/teamStore';
import { useAccountStore } from '@/stores/accountStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useUiStore } from '@/stores/uiStore';
import { useDialogStore } from '@/stores/dialogStore';
import { useRunnerStore } from '@/stores/runnerStore';
import { usePendingAssignmentsStore } from '@/stores/pendingAssignmentsStore';
import { toast } from '@/stores/toastStore';
import { unshareCollection } from '@/services/syncService';
import { IconButton } from '@/components/ui/IconButton';
import { Menu, type MenuItem } from '@/components/ui/Menu';
import { MethodBadge } from '@/components/ui/Badge';
import { EmptyState } from '@/components/ui/EmptyState';
import { PromptDialog } from '@/components/PromptDialog';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { AssignmentRow } from '@/components/PendingAssignmentsBell';
import { ContainerSettingsDialog } from './ContainerSettingsDialog';
import { ShareToTeamDialog } from './ShareToTeamDialog';
import { RunnerPanel } from '@/features/runner/RunnerPanel';
import { useStressTestStore } from '@/stores/stressTestStore';
import { StressTestConfigModal } from '@/features/stressTest/StressTestConfigModal';
import { cn } from '@/utils/cn';
import { countRequests, flattenRequests, isCollection } from '@/utils/collectionTree';
import { exportContainer, parseCollectionExport, sanitizeFilename } from '@/utils/collectionIO';
import { exportToEnvironment, parseEnvironmentExport } from '@/utils/environmentIO';
import { parsePostmanFile } from '@/utils/postmanImport';
import { parseOpenApiFile } from '@/utils/openApiImport';
import { downloadJson, readFileAsText } from '@/services/backup';
import { createRequest } from '@/utils/defaults';
import type { ApiRequest, Collection, Container, TeamRole } from '@/types';

/**
 * What's currently being dragged. Tracked in React state (via context)
 * rather than read back from `dataTransfer` during dragover, because
 * Firefox only allows `dataTransfer.getData()` in the `drop` handler itself
 * — reading it during `dragenter`/`dragover` silently returns an empty
 * string there, which would break the live drop-zone highlighting in
 * Firefox specifically. `dataTransfer.setData` is still called on
 * dragstart (some browsers expect *something* set for the drag to visually
 * initiate), it's just never read back.
 */
interface DragPayload {
  kind: 'collection' | 'folder' | 'request';
  id: string;
}
const DRAG_MIME = 'application/x-apitab-drag';

const DragContext = createContext<{
  dragging: DragPayload | null;
  setDragging: (p: DragPayload | null) => void;
} | null>(null);
const useDrag = () => useContext(DragContext)!;

interface CollectionActions {
  activeRequestId: string | null;
  openRequest: (containerId: string, req: ApiRequest) => void;
  newFolder: (parentId: string) => void;
  newRequest: (parentId: string) => void;
  rename: (container: Container) => void;
  duplicate: (id: string) => void;
  runContainer: (container: Container) => void;
  removeContainer: (container: Container) => void;
  exportItem: (container: Container) => void;
  importInto: (containerId: string) => void;
  duplicateRequest: (id: string) => void;
  deleteRequest: (req: ApiRequest) => void;
  concurrentTest: (req: ApiRequest) => void;
  shareToTeam: (collectionId: string) => void;
  openSettings: (containerId: string) => void;
  unshare: (container: Container) => void;
  moveFolder: (folderId: string, targetContainerId: string, referenceId?: string, position?: 'before' | 'after') => void;
  moveRequest: (requestId: string, targetContainerId: string, referenceId?: string, position?: 'before' | 'after') => void;
  reorderCollections: (collectionId: string, referenceId: string, position: 'before' | 'after') => void;
}

const ActionsContext = createContext<CollectionActions | null>(null);
const useActions = () => useContext(ActionsContext)!;

const INDENT = 12;

// Memoized: without this, every row in the (potentially hundreds-of-rows)
// collection tree re-renders whenever CollectionsPanel re-renders for any
// reason (e.g. unrelated local state like the search box or a dialog's open
// flag) — React re-renders all children of a re-rendered parent by default,
// regardless of whether their own props/context actually changed. Paired
// with the stable `actions` (useMemo, below) and `toggle` (useCallback,
// below) so memo's shallow prop comparison can actually take effect.
const RequestNode = memo(function RequestNode({
  request,
  containerId,
  depth,
}: {
  request: ApiRequest;
  containerId: string;
  depth: number;
}) {
  const actions = useActions();
  const { dragging, setDragging } = useDrag();
  const active = actions.activeRequestId === request.id;
  const isDirty = useRequestStore((s) => s.isDirty);
  const [dropZone, setDropZone] = useState<'before' | 'after' | null>(null);
  const items: MenuItem[] = [
    { label: 'Duplicate', icon: Copy, onClick: () => actions.duplicateRequest(request.id) },
    { label: 'Concurrent Test', icon: Zap, onClick: () => actions.concurrentTest(request) },
    { label: 'Delete', icon: Trash2, danger: true, onClick: () => actions.deleteRequest(request) },
  ];

  return (
    <div
      draggable
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData(DRAG_MIME, request.id);
        setDragging({ kind: 'request', id: request.id });
      }}
      onDragEnd={() => setDragging(null)}
      onDragOver={(e) => {
        // Only another request can be positioned relative to this one — a
        // folder dropped here has no "before/after a request" position in
        // this data model (folders and requests are separate arrays, always
        // rendered folders-first); see the folder/collection drop handlers
        // for where a dragged folder actually lands instead.
        if (dragging?.kind !== 'request' || dragging.id === request.id) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        const rect = e.currentTarget.getBoundingClientRect();
        setDropZone(e.clientY < rect.top + rect.height / 2 ? 'before' : 'after');
      }}
      onDragLeave={() => setDropZone(null)}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
        const zone = dropZone;
        setDropZone(null);
        if (dragging?.kind !== 'request' || dragging.id === request.id || !zone) return;
        actions.moveRequest(dragging.id, containerId, request.id, zone);
      }}
      onClick={() => actions.openRequest(containerId, request)}
      style={{ paddingLeft: depth * INDENT + 6 }}
      className={cn(
        'group relative flex cursor-pointer items-center gap-1.5 rounded-md py-0.5 pr-1 hover:bg-slate-100 dark:hover:bg-slate-800/70',
        active && 'bg-brand-100 dark:bg-brand-900/40',
        dropZone === 'before' && 'shadow-[inset_0_2px_0_0_var(--tw-shadow-color)] shadow-brand-500',
        dropZone === 'after' && 'shadow-[inset_0_-2px_0_0_var(--tw-shadow-color)] shadow-brand-500',
      )}
    >
      <span className="w-10 shrink-0 text-left">
        <MethodBadge method={request.method} className="text-[9px]!" />
      </span>
      <span className="min-w-0 flex-1 truncate text-xs text-slate-600 dark:text-slate-300">
        {request.name || request.url || 'Untitled'}
      </span>
      {active && isDirty && (
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full bg-red-500"
          title="Unsaved changes — saving shortly"
          aria-label="Unsaved changes"
        />
      )}
      <div className="opacity-0 group-hover:opacity-100">
        <Menu items={items} label="Request actions" />
      </div>
    </div>
  );
});

const ContainerNode = memo(function ContainerNode({
  container,
  depth,
  collapsed,
  toggle,
  role,
  currentUserId,
  parentId,
}: {
  container: Container;
  depth: number;
  collapsed: Record<string, boolean>;
  toggle: (id: string) => void;
  /** This device's role on the owning team, when `container` is a shared root collection. */
  role?: TeamRole;
  currentUserId?: string | null;
  /** This container's own parent container id — undefined for a root collection (top-level, not nested in anything). Needed so a folder dropped in this row's before/after zone knows which container to reorder within. */
  parentId?: string;
}) {
  const actions = useActions();
  const { dragging, setDragging } = useDrag();
  const [dropZone, setDropZone] = useState<'before' | 'after' | 'into' | null>(null);
  const root = isCollection(container);
  const teamId = root ? (container as Collection).teamId : undefined;
  const createdBy = root ? (container as Collection).createdBy : undefined;
  const canManageAccess =
    root && !!teamId && (role === 'owner' || role === 'admin' || createdBy === currentUserId);
  const isCollapsed = !!collapsed[container.id];
  const empty = container.folders.length === 0 && container.requests.length === 0;

  const items: MenuItem[] = [
    { label: 'New folder', icon: FolderPlus, onClick: () => actions.newFolder(container.id) },
    { label: 'New request', icon: FilePlus2, onClick: () => actions.newRequest(container.id) },
    {
      label: root ? 'Run collection' : 'Run folder',
      icon: Play,
      onClick: () => actions.runContainer(container),
    },
    {
      label: root ? 'Scripts & variables…' : 'Scripts…',
      icon: ScrollText,
      onClick: () => actions.openSettings(container.id),
    },
    { label: 'Rename', icon: Pencil, onClick: () => actions.rename(container) },
    { label: 'Duplicate', icon: Copy, onClick: () => actions.duplicate(container.id) },
    { label: 'Export', icon: Download, separatorBefore: true, onClick: () => actions.exportItem(container) },
    { label: 'Import here', icon: Upload, onClick: () => actions.importInto(container.id) },
    ...(root && !teamId
      ? [{ label: 'Share to team…', icon: Users, onClick: () => actions.shareToTeam(container.id) }]
      : []),
    ...(canManageAccess
      ? [{ label: 'Manage access…', icon: Users, onClick: () => actions.shareToTeam(container.id) }]
      : []),
    ...(canManageAccess
      ? [{ label: 'Unshare…', icon: UserMinus, onClick: () => actions.unshare(container) }]
      : []),
    {
      label: root ? 'Delete collection' : 'Delete folder',
      icon: Trash2,
      danger: true,
      separatorBefore: true,
      onClick: () => actions.removeContainer(container),
    },
  ];

  return (
    <div>
      <div
        draggable
        onDragStart={(e) => {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData(DRAG_MIME, container.id);
          setDragging({ kind: root ? 'collection' : 'folder', id: container.id });
        }}
        onDragEnd={() => setDragging(null)}
        onDragOver={(e) => {
          if (!dragging || dragging.id === container.id) return;
          if (dragging.kind === 'collection') {
            // Collections only reorder among each other — a folder row can't receive one.
            if (!root) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'move';
            const rect = e.currentTarget.getBoundingClientRect();
            setDropZone(e.clientY < rect.top + rect.height / 2 ? 'before' : 'after');
          } else if (dragging.kind === 'folder') {
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'move';
            if (root) {
              // A folder dropped on a collection row always means "file it
              // directly under this collection" — collections aren't a
              // folder's siblings at any level, so before/after has no
              // meaning here.
              setDropZone('into');
            } else {
              const rect = e.currentTarget.getBoundingClientRect();
              const relY = (e.clientY - rect.top) / rect.height;
              setDropZone(relY < 0.25 ? 'before' : relY > 0.75 ? 'after' : 'into');
            }
          } else {
            // Dragging a request: this row is a whole-row "file it in here" target.
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'move';
            setDropZone('into');
          }
        }}
        onDragLeave={() => setDropZone(null)}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          const zone = dropZone;
          setDropZone(null);
          if (!dragging || dragging.id === container.id || !zone) return;
          if (dragging.kind === 'collection') {
            if (root && zone !== 'into') actions.reorderCollections(dragging.id, container.id, zone);
          } else if (dragging.kind === 'folder') {
            if (zone === 'into') actions.moveFolder(dragging.id, container.id);
            else if (parentId) actions.moveFolder(dragging.id, parentId, container.id, zone);
          } else if (dragging.kind === 'request' && zone === 'into') {
            actions.moveRequest(dragging.id, container.id);
          }
        }}
        style={{ paddingLeft: depth * INDENT + 4 }}
        className={cn(
          'group flex items-center gap-1 rounded-md py-0.5 pr-1 hover:bg-slate-100 dark:hover:bg-slate-800/70',
          dropZone === 'into' && 'bg-brand-100 dark:bg-brand-900/40',
          dropZone === 'before' && 'shadow-[inset_0_2px_0_0_var(--tw-shadow-color)] shadow-brand-500',
          dropZone === 'after' && 'shadow-[inset_0_-2px_0_0_var(--tw-shadow-color)] shadow-brand-500',
        )}
      >
        <button
          onClick={() => toggle(container.id)}
          className="flex min-w-0 flex-1 items-center gap-1 text-left"
        >
          {isCollapsed ? (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          )}
          <Folder className={cn('h-3.5 w-3.5 shrink-0', root ? 'text-brand-500' : 'text-slate-400')} />
          <span
            className={cn(
              'truncate text-xs',
              root ? 'font-semibold text-slate-700 dark:text-slate-200' : 'text-slate-600 dark:text-slate-300',
            )}
          >
            {container.name}
          </span>
          {teamId && (
            <span
              title={
                role === 'member'
                  ? 'Shared with team — your edits stay local to this device'
                  : 'Shared with team — you can edit for everyone'
              }
              className="shrink-0"
            >
              <Users className="h-3 w-3 text-brand-500" />
            </span>
          )}
          <span className="shrink-0 text-[10px] text-slate-400">{countRequests(container)}</span>
        </button>
        <div className="flex items-center opacity-0 group-hover:opacity-100">
          <IconButton
            size="sm"
            title="New request"
            aria-label="New request"
            onClick={(e) => {
              e.stopPropagation();
              actions.newRequest(container.id);
            }}
          >
            <Plus className="h-3.5 w-3.5" />
          </IconButton>
          <Menu items={items} label={root ? 'Collection actions' : 'Folder actions'} />
        </div>
      </div>

      {!isCollapsed && (
        <div>
          {container.folders.map((f) => (
            <ContainerNode
              key={f.id}
              container={f}
              depth={depth + 1}
              collapsed={collapsed}
              toggle={toggle}
              parentId={container.id}
            />
          ))}
          {container.requests.map((r) => (
            <RequestNode key={r.id} request={r} containerId={container.id} depth={depth + 1} />
          ))}
          {empty && (
            <p style={{ paddingLeft: (depth + 1) * INDENT + 6 }} className="py-1 text-[11px] text-slate-400">
              Empty
            </p>
          )}
        </div>
      )}
    </div>
  );
});

interface WorkspaceGroup {
  key: string;
  label: string;
  isTeam: boolean;
  role?: TeamRole;
  collections: Collection[];
}

/** Groups collections into a personal section + one per team, so shared and own collections read as visually distinct spaces. */
function groupByWorkspace(
  collections: Collection[],
  teams: { id: string; name: string; role: TeamRole }[],
  personalLabel: string,
  currentUserId: string | null,
): WorkspaceGroup[] {
  const groups: WorkspaceGroup[] = [];

  const personal = collections.filter((c) => !c.teamId);
  if (personal.length > 0) {
    groups.push({ key: 'personal', label: personalLabel, isTeam: false, collections: personal });
  }

  for (const team of teams) {
    const teamCollections = collections.filter((c) => c.teamId === team.id);
    if (teamCollections.length > 0) {
      groups.push({ key: team.id, label: team.name, isTeam: true, role: team.role, collections: teamCollections });
    }
  }

  // A collection tagged with a team this device no longer recognizes (left
  // the team, or the team was deleted). Only keep showing it if it might be
  // this user's own (created it, or we can't tell because it predates
  // `createdBy` / came from an older sync) — someone else's collection in a
  // team we no longer belong to should simply disappear, not linger forever.
  const knownTeamIds = new Set(teams.map((t) => t.id));
  const orphaned = collections.filter(
    (c) => c.teamId && !knownTeamIds.has(c.teamId) && (!c.createdBy || c.createdBy === currentUserId),
  );
  if (orphaned.length > 0) {
    groups.push({ key: 'orphaned', label: 'Shared (team unavailable)', isTeam: true, collections: orphaned });
  }

  return groups;
}

function filterContainer<T extends Container>(container: T, q: string): T | null {
  // `name`/`url` are typed as non-nullable `string`, but this is synced,
  // local-first data that isn't actually validated against that type (e.g.
  // an older import can leave a request with a null/empty url) — a crash
  // here takes down the whole sidebar, not just that one row, so treat a
  // bad value as "doesn't match" instead of trusting the type.
  if ((container.name ?? '').toLowerCase().includes(q)) return container;
  const folders = container.folders
    .map((f) => filterContainer(f, q))
    .filter((f): f is NonNullable<typeof f> => f !== null);
  const requests = container.requests.filter(
    (r) => (r.name ?? '').toLowerCase().includes(q) || (r.url ?? '').toLowerCase().includes(q),
  );
  if (folders.length || requests.length) return { ...container, folders, requests };
  return null;
}

/** Condenses an OpenAPI import's non-fatal warnings into one toast-sized line. */
function summarizeOpenApiWarnings(warnings: string[]): string {
  const MAX_SHOWN = 3;
  const shown = warnings.slice(0, MAX_SHOWN).join(' • ');
  const more = warnings.length > MAX_SHOWN ? ` (+${warnings.length - MAX_SHOWN} more)` : '';
  return `Imported with ${warnings.length} warning${warnings.length === 1 ? '' : 's'}: ${shown}${more}`;
}

export function CollectionsPanel() {
  const collections = useCollectionStore((s) => s.collections);
  const createCollection = useCollectionStore((s) => s.createCollection);
  const createFolder = useCollectionStore((s) => s.createFolder);
  const addRequest = useCollectionStore((s) => s.addRequest);
  const renameContainer = useCollectionStore((s) => s.renameContainer);
  const deleteContainer = useCollectionStore((s) => s.deleteContainer);
  const duplicateContainer = useCollectionStore((s) => s.duplicateContainer);
  const duplicateRequest = useCollectionStore((s) => s.duplicateRequest);
  const deleteRequest = useCollectionStore((s) => s.deleteRequest);
  const importAsCollection = useCollectionStore((s) => s.importAsCollection);
  const importIntoContainer = useCollectionStore((s) => s.importIntoContainer);
  const moveFolder = useCollectionStore((s) => s.moveFolder);
  const moveRequest = useCollectionStore((s) => s.moveRequest);
  const reorderCollections = useCollectionStore((s) => s.reorderCollections);
  const [dragging, setDragging] = useState<DragPayload | null>(null);
  // Same reasoning as `actions` below — useContext consumption bypasses
  // React.memo's prop comparison entirely, so this Provider's value must
  // itself be stable or every memoized consumer re-renders whenever this
  // component does, regardless of memo.
  const dragContextValue = useMemo(() => ({ dragging, setDragging }), [dragging, setDragging]);

  const loadRequest = useRequestStore((s) => s.loadRequest);
  const activeRequestId = useRequestStore((s) => s.savedRef?.requestId ?? null);
  const openShareToTeam = useDialogStore((s) => s.openShareToTeam);
  const teams = useTeamStore((s) => s.teams);
  const activeTeamId = useTeamStore((s) => s.activeTeamId);
  const setActiveTeam = useTeamStore((s) => s.setActiveTeam);
  const pendingAssignments = usePendingAssignmentsStore((s) => s.assignments);
  const currentUserId = useAccountStore((s) => s.session?.user.id ?? null);
  const personalWorkspaceName = useSettingsStore((s) => s.personalWorkspaceName);
  const setPersonalWorkspaceName = useSettingsStore((s) => s.setPersonalWorkspaceName);

  const environments = useEnvironmentStore((s) => s.environments);
  const activeEnvId = useEnvironmentStore((s) => s.activeEnvironmentId);
  const createEnvironment = useEnvironmentStore((s) => s.createEnvironment);
  const setActiveEnvironment = useEnvironmentStore((s) => s.setActiveEnvironment);
  const upsertVariable = useEnvironmentStore((s) => s.upsertVariable);
  const mergeImportedEnvironments = useEnvironmentStore((s) => s.mergeImported);

  const collapsed = useUiStore((s) => s.collapsedContainers);
  const toggleContainerCollapsed = useUiStore((s) => s.toggleContainerCollapsed);

  const [search, setSearch] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [folderParent, setFolderParent] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<{ id: string; name: string } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<
    { id: string; name: string; kind: 'container' | 'request' } | null
  >(null);
  const [unshareTarget, setUnshareTarget] = useState<{ id: string; name: string; teamId: string } | null>(
    null,
  );
  const [personalRenameOpen, setPersonalRenameOpen] = useState(false);

  const fileRef = useRef<HTMLInputElement>(null);
  const importTarget = useRef<string | null>(null);

  // Stable reference (like `actions` below) — ContainerNode is memoized, so
  // a fresh function here on every render would defeat that memoization.
  const toggle = useCallback(
    (id: string) => toggleContainerCollapsed(id),
    [toggleContainerCollapsed],
  );

  const q = search.trim().toLowerCase();
  const visible = useMemo(
    () =>
      q
        ? (collections
            .map((c) => filterContainer(c, q))
            .filter((c): c is Collection => c !== null))
        : collections,
    [collections, q],
  );

  const groups = useMemo(
    () => groupByWorkspace(visible, teams, personalWorkspaceName, currentUserId),
    [visible, teams, personalWorkspaceName, currentUserId],
  );

  // Only the current workspace's own section shows — "orphaned" (a
  // collection whose team this device no longer recognizes) stays visible
  // regardless, since it doesn't belong to any selectable workspace and
  // hiding it further would make that data seem to vanish.
  const activeWorkspaceKey = activeTeamId ?? 'personal';
  const visibleGroups = useMemo(
    () => groups.filter((g) => g.key === 'orphaned' || g.key === activeWorkspaceKey),
    [groups, activeWorkspaceKey],
  );

  // Sharing a collection with a team only grants the *sharer* an immediate
  // 'accepted' assignment — every other member gets a 'pending' one that
  // needs an explicit Accept before it's pulled into their `collections`
  // (see server SyncController). groupByWorkspace only creates a group when
  // a team has at least one already-accepted collection, so a team with
  // ONLY pending shares produces no group at all — the sidebar then falls
  // back to a generic "No collections" empty state with zero indication
  // anything is waiting. Surface pending shares directly in the sidebar
  // (not just the easy-to-miss topbar bell) so that's never a silent dead end.
  const pendingForActiveTeam = useMemo(
    () => (activeTeamId ? pendingAssignments.filter((a) => a.teamId === activeTeamId) : []),
    [pendingAssignments, activeTeamId],
  );

  // Memoized so its identity only changes when one of its actual inputs
  // does — this is the Context value passed down to the entire (potentially
  // hundreds-of-rows) collection tree below, and rebuilding it as a fresh
  // object on every render (e.g. on every keystroke in the search box above,
  // which is unrelated state in this same component) forced every row in
  // the tree to re-render on every keystroke.
  const actions: CollectionActions = useMemo(
    () => ({
      activeRequestId,
      openRequest: (containerId, req) => loadRequest(req, { containerId, requestId: req.id }),
      newFolder: (parentId) => setFolderParent(parentId),
      newRequest: (parentId) => {
        const created = addRequest(parentId, createRequest(), 'Untitled Request');
        if (created) {
          // A collapsed folder would otherwise hide the very request just
          // created inside it — expand it so the new (already-active/
          // highlighted via loadRequest below) row is immediately visible.
          useUiStore.getState().expandContainer(parentId);
          loadRequest(created, { containerId: parentId, requestId: created.id });
        }
      },
      rename: (c) => setRenameTarget({ id: c.id, name: c.name }),
      duplicate: (id) => duplicateContainer(id),
      runContainer: (c) => useRunnerStore.getState().openFor(c.name, flattenRequests(c)),
      removeContainer: (c) => setDeleteTarget({ id: c.id, name: c.name, kind: 'container' }),
      unshare: (c) => {
        const teamId = (c as Collection).teamId;
        if (teamId) setUnshareTarget({ id: c.id, name: c.name, teamId });
      },
      exportItem: (c) => {
        const activeEnv = environments.find((e) => e.id === activeEnvId);
        const sharedVars = (activeEnv?.variables ?? [])
          .filter((v) => v.shared && v.key.trim() !== '')
          .map((v) => ({ key: v.key.trim(), value: v.value }));
        downloadJson(`apitab-${sanitizeFilename(c.name)}.json`, exportContainer(c, sharedVars));
        toast.success(
          sharedVars.length
            ? `Exported with ${sharedVars.length} shared variable${sharedVars.length === 1 ? '' : 's'}`
            : 'Exported',
        );
      },
      importInto: (containerId) => {
        importTarget.current = containerId;
        fileRef.current?.click();
      },
      duplicateRequest,
      deleteRequest: (req) => setDeleteTarget({ id: req.id, name: req.name, kind: 'request' }),
      concurrentTest: (req) => useStressTestStore.getState().openConfig(req),
      shareToTeam: (collectionId) => openShareToTeam(collectionId),
      openSettings: (containerId) => useDialogStore.getState().openContainerSettings(containerId),
      moveFolder,
      moveRequest,
      reorderCollections,
    }),
    [
      activeRequestId,
      loadRequest,
      setFolderParent,
      addRequest,
      setRenameTarget,
      duplicateContainer,
      setDeleteTarget,
      environments,
      activeEnvId,
      importTarget,
      fileRef,
      duplicateRequest,
      openShareToTeam,
      moveFolder,
      moveRequest,
      reorderCollections,
    ],
  );

  const importCollectionExport = (data: NonNullable<ReturnType<typeof parseCollectionExport>['data']>) => {
    const target = importTarget.current;
    if (target) importIntoContainer(target, data);
    else {
      importAsCollection(data);
      // New imports always land in the personal workspace — switch there so
      // the result isn't immediately hidden by the active-workspace filter.
      if (activeTeamId !== null) setActiveTeam(null);
    }

    const sharedVars = data.environmentVariables;
    if (sharedVars?.length) {
      let envId = activeEnvId;
      let envName = environments.find((e) => e.id === envId)?.name;
      if (!envId) {
        const created = createEnvironment('Imported');
        envId = created.id;
        envName = created.name;
        setActiveEnvironment(envId);
      }
      for (const v of sharedVars) upsertVariable(envId, v.key, v.value);
      toast.success(
        `Imported with ${sharedVars.length} shared variable${sharedVars.length === 1 ? '' : 's'} into "${envName}"`,
      );
    } else {
      toast.success('Imported');
    }
  };

  const onFile = async (file: File) => {
    const raw = await readFileAsText(file);

    const native = parseCollectionExport(raw);
    if (native.ok && native.data) {
      importCollectionExport(native.data);
      return;
    }

    // Not a collection/folder export — try it as an ApiTab environment
    // export (see features/environments/EnvironmentsPanel.tsx for the
    // dedicated import button; this lets the same file also work from the
    // general "Import collection" picker).
    const nativeEnv = parseEnvironmentExport(raw);
    if (nativeEnv.ok && nativeEnv.data) {
      const env = exportToEnvironment(nativeEnv.data);
      mergeImportedEnvironments([env]);
      toast.success(`Imported "${env.name}" with ${env.variables.length} variables`);
      return;
    }

    // Not an ApiTab export — try it as a Postman collection or environment.
    const postman = parsePostmanFile(raw);
    if (postman.ok && postman.data) {
      importCollectionExport(postman.data);
      return;
    }
    if (postman.ok && postman.environment) {
      const created = createEnvironment(postman.environment.name);
      setActiveEnvironment(created.id);
      for (const v of postman.environment.variables) upsertVariable(created.id, v.key, v.value);
      toast.success(`Imported "${created.name}" with ${postman.environment.variables.length} variables`);
      return;
    }

    // Not Postman either — try it as an OpenAPI/Swagger document (JSON or YAML).
    const openApi = parseOpenApiFile(raw);
    if (openApi.ok && openApi.data) {
      importCollectionExport(openApi.data);
      if (openApi.warnings?.length) toast.error(summarizeOpenApiWarnings(openApi.warnings));
      return;
    }

    toast.error(native.error ?? 'Invalid file — not an ApiTab, Postman, or OpenAPI export');
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1.5 p-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search requests"
            className="h-8 w-full rounded-md border border-slate-200 bg-slate-50 pl-7 pr-2 text-xs text-slate-700 placeholder:text-slate-400 focus:border-brand-500 focus:outline-none dark:border-slate-800 dark:bg-slate-800/50 dark:text-slate-200"
          />
        </div>
        <IconButton
          size="sm"
          title="Import collection"
          onClick={() => {
            importTarget.current = null;
            fileRef.current?.click();
          }}
        >
          <Upload className="h-4 w-4" />
        </IconButton>
        <IconButton size="sm" title="New collection" onClick={() => setCreateOpen(true)}>
          <FolderPlus className="h-4 w-4" />
        </IconButton>
      </div>

      <div className="min-h-0 flex-1 overflow-auto px-1 pb-2">
        {visibleGroups.length === 0 && pendingForActiveTeam.length === 0 ? (
          <EmptyState
            icon={Folder}
            title={q ? 'No matches' : 'No collections'}
            description={q ? undefined : 'Save a request or import a collection to get started.'}
          />
        ) : visibleGroups.length === 0 ? (
          // This team has only pending shares — no accepted collection yet,
          // so groupByWorkspace produced no group to attach them to. Show
          // the accept flow directly instead of a misleading "No collections".
          <div>
            <EmptyState
              icon={Inbox}
              title={`${pendingForActiveTeam.length} shared collection${pendingForActiveTeam.length === 1 ? '' : 's'} awaiting your approval`}
              description="Accept below to add them to this workspace."
              className="pb-3"
            />
            <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-slate-700/60 dark:border-slate-700">
              {pendingForActiveTeam.map((a) => (
                <AssignmentRow key={a.id} assignment={a} />
              ))}
            </ul>
          </div>
        ) : (
          <ActionsContext.Provider value={actions}>
          <DragContext.Provider value={dragContextValue}>
            {visibleGroups.map((group) => (
              <div key={group.key} className="mb-3">
                <div
                  className={cn(
                    'group/ws mb-1 flex items-center gap-1.5 px-2 py-1 text-[11px] font-semibold uppercase tracking-wide',
                    group.isTeam ? 'text-brand-600 dark:text-brand-400' : 'text-slate-400 dark:text-slate-500',
                  )}
                >
                  {group.isTeam ? (
                    <Users className="h-3 w-3 shrink-0" />
                  ) : (
                    <User className="h-3 w-3 shrink-0" />
                  )}
                  <span className="truncate">{group.label}</span>
                  {group.role && (
                    <span
                      className={cn(
                        'shrink-0 rounded-full px-1.5 py-0.5 text-[9px] font-medium normal-case',
                        group.role === 'member'
                          ? 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400'
                          : 'bg-brand-100 text-brand-700 dark:bg-brand-950 dark:text-brand-300',
                      )}
                    >
                      {group.role}
                    </span>
                  )}
                  {!group.isTeam && (
                    <button
                      onClick={() => setPersonalRenameOpen(true)}
                      title="Rename workspace"
                      aria-label="Rename workspace"
                      className="ml-auto shrink-0 rounded p-0.5 text-slate-400 opacity-0 hover:bg-slate-200 hover:text-slate-600 group-hover/ws:opacity-100 dark:hover:bg-slate-700 dark:hover:text-slate-300"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                  )}
                </div>
                <div
                  className={cn(group.isTeam && 'rounded-md border-l border-brand-200 dark:border-brand-900')}
                >
                  {group.collections.map((c) => (
                    <ContainerNode
                      key={c.id}
                      container={c}
                      depth={0}
                      collapsed={q ? {} : collapsed}
                      toggle={toggle}
                      role={group.role}
                      currentUserId={currentUserId}
                    />
                  ))}
                </div>
                {group.key === activeTeamId && pendingForActiveTeam.length > 0 && (
                  // A newer collection shared into a team this member already
                  // has other accepted collections from — acceptance is
                  // per-collection, so this can appear even for an
                  // established member (see comment on pendingForActiveTeam).
                  <ul className="mt-1.5 divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-slate-700/60 dark:border-slate-700">
                    {pendingForActiveTeam.map((a) => (
                      <AssignmentRow key={a.id} assignment={a} />
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </DragContext.Provider>
          </ActionsContext.Provider>
        )}
      </div>

      <input
        ref={fileRef}
        type="file"
        accept="application/json,.json,.yaml,.yml,application/yaml,text/yaml,application/x-yaml"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void onFile(f);
          e.target.value = '';
        }}
      />

      <PromptDialog
        open={createOpen}
        title="New Collection"
        label="Collection name"
        placeholder="My Collection"
        confirmLabel="Create"
        onConfirm={(v) => {
          createCollection(v);
          // New collections always land in the personal workspace — switch
          // there so it isn't immediately hidden by the active-workspace filter.
          if (activeTeamId !== null) setActiveTeam(null);
        }}
        onClose={() => setCreateOpen(false)}
      />
      <PromptDialog
        open={folderParent !== null}
        title="New Folder"
        label="Folder name"
        placeholder="My Folder"
        confirmLabel="Create"
        onConfirm={(v) => folderParent && createFolder(folderParent, v)}
        onClose={() => setFolderParent(null)}
      />
      <PromptDialog
        open={!!renameTarget}
        title="Rename"
        label="Name"
        initialValue={renameTarget?.name ?? ''}
        confirmLabel="Rename"
        onConfirm={(v) => renameTarget && renameContainer(renameTarget.id, v)}
        onClose={() => setRenameTarget(null)}
      />
      <PromptDialog
        open={personalRenameOpen}
        title="Rename Workspace"
        label="Workspace name"
        initialValue={personalWorkspaceName}
        confirmLabel="Rename"
        onConfirm={(v) => setPersonalWorkspaceName(v)}
        onClose={() => setPersonalRenameOpen(false)}
      />
      <ConfirmDialog
        open={!!deleteTarget}
        title={deleteTarget?.kind === 'request' ? 'Delete Request' : 'Delete'}
        message={
          <>
            Delete <b>{deleteTarget?.name || 'this item'}</b>
            {deleteTarget?.kind === 'container' ? ' and everything inside it' : ''}? This cannot be
            undone.
          </>
        }
        onConfirm={() => {
          if (!deleteTarget) return;
          if (deleteTarget.kind === 'request') deleteRequest(deleteTarget.id);
          else deleteContainer(deleteTarget.id);
        }}
        onClose={() => setDeleteTarget(null)}
      />
      <ConfirmDialog
        open={!!unshareTarget}
        title="Unshare"
        confirmLabel="Unshare"
        message={
          <>
            Unshare <b>{unshareTarget?.name || 'this collection'}</b>? Everyone else on the team
            loses access, but it stays in your own workspace as a personal collection.
          </>
        }
        onConfirm={() => {
          if (!unshareTarget) return;
          unshareCollection(unshareTarget.id, unshareTarget.teamId)
            .then(() => {
              toast.success(`"${unshareTarget.name}" is no longer shared`);
              // It's personal again now — follow it there so it doesn't
              // vanish from the sidebar's active-workspace-only filter.
              setActiveTeam(null);
            })
            .catch(() => toast.error('Could not unshare this collection'));
        }}
        onClose={() => setUnshareTarget(null)}
      />
      <ShareToTeamDialog />
      <ContainerSettingsDialog />
      <RunnerPanel />
      <StressTestConfigModal />
    </div>
  );
}
