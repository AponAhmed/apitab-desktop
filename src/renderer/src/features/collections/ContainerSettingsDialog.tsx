import { useEffect, useRef, useState } from 'react';
import { useCollectionStore } from '@/stores/collectionStore';
import { useDialogStore } from '@/stores/dialogStore';
import { withTrailingRow } from '@/stores/requestStore';
import { useScriptVariablesStore } from '@/stores/scriptVariablesStore';
import { KeyValueEditor } from '@/components/KeyValueEditor';
import { ScriptEditor } from '@/features/scripts/ScriptEditor';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { Tabs, type TabItem } from '@/components/ui/Tabs';
import { findContainer, isCollection } from '@/utils/collectionTree';
import { defaultScripts } from '@/utils/defaults';
import type { Collection, Container, KeyValue, RequestScripts } from '@/types';

type Tab = 'scripts' | 'variables';

const SAVE_DELAY_MS = 800;

function SettingsForm({ container, onClose }: { container: Container; onClose: () => void }) {
  const root = isCollection(container);
  const [tab, setTab] = useState<Tab>('scripts');
  const [scripts, setScripts] = useState<RequestScripts>(container.scripts ?? defaultScripts());
  const [variables, setVariables] = useState<KeyValue[]>(
    withTrailingRow((container as Collection).variables ?? []),
  );
  const scriptValues = useScriptVariablesStore((s) => s.collectionValues[container.id]);
  const clearScriptValues = useScriptVariablesStore((s) => s.clearCollectionValues);

  // Saves shortly after typing stops, and whatever is left when the dialog
  // closes. Each half is written only if edited here, so an untouched one
  // can't overwrite a teammate's change that synced in meanwhile.
  const unsaved = useRef<{ scripts?: RequestScripts; variables?: KeyValue[] }>({});
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const save = useRef(() => {
    clearTimeout(timer.current);
    const { scripts: nextScripts, variables: nextVariables } = unsaved.current;
    unsaved.current = {};
    const store = useCollectionStore.getState();
    if (nextScripts) store.setContainerScripts(container.id, nextScripts);
    if (nextVariables) {
      store.setCollectionVariables(container.id, nextVariables.filter((v) => v.key.trim() !== '' || v.value !== ''));
    }
  });
  const queueSave = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => save.current(), SAVE_DELAY_MS);
  };
  useEffect(() => {
    const flush = save.current;
    return () => flush();
  }, []);

  const changeVariables = (rows: KeyValue[]) => {
    const next = withTrailingRow(rows);
    setVariables(next);
    unsaved.current.variables = next;
    queueSave();
  };

  const overrides = Object.entries(scriptValues ?? {}).filter((e): e is [string, string] => e[1] !== null);
  const variableCount = variables.filter((v) => v.enabled && v.key.trim() !== '').length;
  const tabs: TabItem<Tab>[] = [
    { id: 'scripts', label: 'Scripts' },
    { id: 'variables', label: 'Variables', badge: variableCount || undefined },
  ];

  return (
    <Modal
      open
      onClose={onClose}
      title={container.name}
      className="max-w-3xl"
      footer={
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      }
    >
      {root && <Tabs tabs={tabs} active={tab} onChange={setTab} className="-mt-2 mb-2" size="sm" />}
      <div className="h-[55vh] overflow-auto">
        {tab === 'scripts' ? (
          <ScriptEditor
            scripts={scripts}
            onChange={(which, code) => {
              const next = { ...scripts, [which]: code };
              setScripts(next);
              unsaved.current.scripts = next;
              queueSave();
            }}
            notice={() => (
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Runs for every request in this {root ? 'collection' : 'folder'}, before the request&apos;s own script.
              </p>
            )}
          />
        ) : (
          <div className="space-y-3 p-0.5">
            <KeyValueEditor
              rows={variables}
              onChange={(id, patch) => changeVariables(variables.map((v) => (v.id === id ? { ...v, ...patch } : v)))}
              onRemove={(id) => changeVariables(variables.filter((v) => v.id !== id))}
              keyPlaceholder="Variable"
              valuePlaceholder="Value"
              enableVariables={false}
              showNotes
            />
            <p className="text-[11px] text-slate-400">
              Use as {'{{name}}'} in any request here. Shared with the team when the collection is. An environment
              variable with the same name wins.
            </p>
            {overrides.length > 0 && (
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
                    Set by scripts (this device only, used instead of the values above)
                  </p>
                  <Button size="sm" variant="ghost" onClick={() => clearScriptValues(container.id)}>
                    Reset
                  </Button>
                </div>
                <div className="overflow-hidden rounded-lg border border-slate-200 font-mono text-xs dark:border-slate-800">
                  {overrides.map(([key, value]) => (
                    <div
                      key={key}
                      className="grid grid-cols-2 border-t border-slate-200 first:border-t-0 dark:border-slate-800"
                    >
                      <span className="truncate px-2 py-1.5 text-slate-700 dark:text-slate-200">{key}</span>
                      <span className="truncate px-2 py-1.5 text-slate-500 dark:text-slate-400" title={value}>
                        {value}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

export function ContainerSettingsDialog() {
  const id = useDialogStore((s) => s.containerSettingsId);
  const close = useDialogStore((s) => s.closeContainerSettings);
  const container = useCollectionStore((s) => (id ? findContainer(s.collections, id) : null));
  if (!container) return null;
  return <SettingsForm key={container.id} container={container} onClose={close} />;
}
