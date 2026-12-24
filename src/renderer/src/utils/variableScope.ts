import type { Collection, KeyValue, VariableUpdates } from '@/types';
import type { VariableMap } from './variables';

export function rowsToMap(rows: KeyValue[] | undefined): VariableMap {
  const map: VariableMap = {};
  for (const r of rows ?? []) if (r.enabled && r.key.trim() !== '') map[r.key.trim()] = r.value;
  return map;
}

export function applyUpdates(map: VariableMap, updates: VariableUpdates | undefined): VariableMap {
  const next = { ...map };
  for (const [key, value] of Object.entries(updates ?? {})) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}

/** A collection's own variables with this device's script-assigned values on top. */
export function collectionVariableMap(
  collection: Collection | null | undefined,
  scriptValues: Record<string, VariableUpdates>,
): VariableMap {
  return collection ? applyUpdates(rowsToMap(collection.variables), scriptValues[collection.id]) : {};
}
