import { useMemo } from 'react';
import { useCollectionStore } from '@/stores/collectionStore';
import { useDialogStore } from '@/stores/dialogStore';
import { useRequestStore } from '@/stores/requestStore';
import { ScriptEditor } from '@/features/scripts/ScriptEditor';
import { findRequestPath } from '@/utils/collectionTree';

export function ScriptsTab() {
  const scripts = useRequestStore((s) => s.request.scripts);
  const setPre = useRequestStore((s) => s.setPreRequestScript);
  const setPost = useRequestStore((s) => s.setPostResponseScript);
  const savedRequestId = useRequestStore((s) => s.savedRef?.requestId ?? null);
  const collections = useCollectionStore((s) => s.collections);
  const openContainerSettings = useDialogStore((s) => s.openContainerSettings);

  const path = useMemo(
    () => (savedRequestId ? findRequestPath(collections, savedRequestId) : []),
    [collections, savedRequestId],
  );

  return (
    <ScriptEditor
      scripts={scripts}
      onChange={(tab, code) => (tab === 'preRequest' ? setPre(code) : setPost(code))}
      notice={(tab) => {
        const inherited = path.filter((c) => c.scripts?.[tab].trim());
        if (!inherited.length) return null;
        return (
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Runs first:{' '}
            {inherited.map((c, i) => (
              <span key={c.id}>
                {i > 0 && ' → '}
                <button
                  type="button"
                  onClick={() => openContainerSettings(c.id)}
                  className="font-medium text-brand-600 hover:underline dark:text-brand-400"
                >
                  {c.name}
                </button>
              </span>
            ))}
          </p>
        );
      }}
    />
  );
}
