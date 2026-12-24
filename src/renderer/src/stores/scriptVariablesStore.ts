import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { emptyKeyValue } from '@/utils/defaults';
import { browserLocalStorage } from './persist';
import type { KeyValue, VariableUpdates } from '@/types';

/**
 * Global variables, plus the values scripts assign to collection variables.
 * Both are device-only: a script typically stores a fresh token here, and
 * writing it into the collection itself would sync it to the whole team.
 */
interface ScriptVariablesState {
  globals: KeyValue[];
  /** Per collection id: values set by scripts, overriding the collection's own (null = unset). */
  collectionValues: Record<string, VariableUpdates>;
  setGlobals: (rows: KeyValue[]) => void;
  applyGlobalUpdates: (updates: VariableUpdates) => void;
  applyCollectionUpdates: (collectionId: string, updates: VariableUpdates) => void;
  clearCollectionValues: (collectionId: string) => void;
}

export const useScriptVariablesStore = create<ScriptVariablesState>()(
  persist(
    (set) => ({
      globals: [],
      collectionValues: {},

      setGlobals: (globals) => set({ globals }),

      applyGlobalUpdates: (updates) =>
        set((s) => {
          let globals = s.globals.filter((g) => g.key.trim() !== '');
          for (const [key, value] of Object.entries(updates)) {
            const exists = globals.some((g) => g.key.trim() === key);
            if (value === null) globals = globals.filter((g) => g.key.trim() !== key);
            else if (exists) globals = globals.map((g) => (g.key.trim() === key ? { ...g, value, enabled: true } : g));
            else globals = [...globals, emptyKeyValue({ key, value })];
          }
          return { globals };
        }),

      applyCollectionUpdates: (collectionId, updates) =>
        set((s) => ({
          collectionValues: {
            ...s.collectionValues,
            [collectionId]: { ...s.collectionValues[collectionId], ...updates },
          },
        })),

      clearCollectionValues: (collectionId) =>
        set((s) => {
          const { [collectionId]: _removed, ...collectionValues } = s.collectionValues;
          return { collectionValues };
        }),
    }),
    {
      name: 'apitab:script-variables',
      storage: createJSONStorage(() => browserLocalStorage),
      partialize: ({ globals, collectionValues }) => ({ globals, collectionValues }),
    },
  ),
);
