import { useMemo } from 'react';
import { useEnvironmentStore } from '@/stores/environmentStore';
import { useTeamStore } from '@/stores/teamStore';
import { useTeamVariablesStore } from '@/stores/teamVariablesStore';
import { useCollectionStore } from '@/stores/collectionStore';
import { useRequestStore } from '@/stores/requestStore';
import { useScriptVariablesStore } from '@/stores/scriptVariablesStore';
import { findRequestPath } from '@/utils/collectionTree';
import { collectionVariableMap, rowsToMap } from '@/utils/variableScope';
import type { VariableMap } from '@/utils/variables';

/**
 * Reactively resolves the active environment's enabled variables to a map,
 * with the active team's shared-variable pool as a lower-priority base layer
 * (environment values win on a key collision — see EnvVariable.shared). Below
 * those come the open request's collection variables, then globals — the same
 * order sendWithScripts resolves them in.
 */
export function useActiveVariables(): VariableMap {
  const environments = useEnvironmentStore((s) => s.environments);
  const activeId = useEnvironmentStore((s) => s.activeEnvironmentId);
  const activeTeamId = useTeamStore((s) => s.activeTeamId);
  const teamVariables = useTeamVariablesStore((s) =>
    activeTeamId ? s.variablesByTeam[activeTeamId] : undefined,
  );

  const globals = useScriptVariablesStore((s) => s.globals);
  const collectionValues = useScriptVariablesStore((s) => s.collectionValues);
  const savedRequestId = useRequestStore((s) => s.savedRef?.requestId ?? null);
  const collections = useCollectionStore((s) => s.collections);
  const collectionVariables = useMemo(() => {
    const rootId = savedRequestId ? findRequestPath(collections, savedRequestId)[0]?.id : undefined;
    return collectionVariableMap(collections.find((c) => c.id === rootId), collectionValues);
  }, [collections, collectionValues, savedRequestId]);

  return useMemo(() => {
    const map: VariableMap = { ...rowsToMap(globals), ...collectionVariables };
    for (const v of teamVariables ?? []) map[v.key] = v.value;
    const env = environments.find((e) => e.id === activeId);
    if (env) {
      for (const v of env.variables) {
        if (v.enabled && v.key.trim() !== '') map[v.key.trim()] = v.value;
      }
    }
    return map;
  }, [environments, activeId, teamVariables, globals, collectionVariables]);
}
