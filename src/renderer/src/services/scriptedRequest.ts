import { useCollectionStore } from '@/stores/collectionStore';
import { useEnvironmentStore } from '@/stores/environmentStore';
import { useScriptVariablesStore } from '@/stores/scriptVariablesStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { findRequestPath } from '@/utils/collectionTree';
import { applyUpdates, collectionVariableMap, rowsToMap } from '@/utils/variableScope';
import { applyEnvUpdates, executeRequest, prepareWithOps } from './requestService';
import { runScript } from './scriptRunner';
import type {
  ApiError,
  ApiRequest,
  ApiResponse,
  Container,
  PreparedRequest,
  RequestOp,
  RequestScripts,
  ScriptAuth,
  ScriptContext,
  ScriptRun,
  ScriptRunResult,
} from '@/types';
import { resolveString, type VariableMap } from '@/utils/variables';

export interface ScriptedRequestInput {
  request: ApiRequest;
  /** Id of the saved request, which locates the collection/folders whose scripts and variables apply. Null for an unsaved draft. */
  savedRequestId: string | null;
  iteration?: number;
  iterationCount?: number;
  iterationData?: Record<string, unknown>;
  /** Values from `variables.set(...)`; mutated in place so a Runner can carry them across requests. */
  locals?: VariableMap;
  /** Called as soon as the response arrives, before post-response scripts run. */
  onResponse?: (response: ApiResponse) => void;
}

export interface ScriptedRequestOutcome {
  prepared: PreparedRequest;
  /** False when even preparing the request failed, so `prepared` is only a stub. */
  resolved: boolean;
  response: ApiResponse | null;
  error: ApiError | null;
  skipped: boolean;
  scriptRun: ScriptRunResult | null;
  /** From `execution.setNextRequest(...)`; undefined when no script called it. */
  nextRequest?: string | null;
}

interface ScriptLevel {
  label: string | null;
  scripts: RequestScripts;
}

function mergeRuns(a: ScriptRun | undefined, b: ScriptRun): ScriptRun {
  if (!a) return b;
  return {
    tests: [...a.tests, ...b.tests],
    logs: [...a.logs, ...b.logs],
    envUpdates: { ...a.envUpdates, ...b.envUpdates },
    error: [a.error, b.error].filter(Boolean).join('\n') || undefined,
  };
}

/** Mirrors the auth `prepareRequest` really applies, so an incomplete setup reads as `noauth`. */
function scriptAuth({ auth }: ApiRequest, vars: VariableMap): ScriptAuth {
  const params = (values: Record<string, string>) =>
    Object.entries(values).map(([key, value]) => ({ key, value: resolveString(value, vars) }));
  if (auth.type === 'bearer' && auth.bearer.token) return { type: 'bearer', params: params({ token: auth.bearer.token }) };
  if (auth.type === 'basic') {
    return { type: 'basic', params: params({ username: auth.basic.username, password: auth.basic.password }) };
  }
  if (auth.type === 'apikey' && auth.apiKey.key) {
    const { key, value, addTo } = auth.apiKey;
    return { type: 'apikey', params: params({ key, value, in: addTo }) };
  }
  return { type: 'noauth', params: [] };
}

function scriptLevels(path: Container[], request: ApiRequest): ScriptLevel[] {
  return [
    ...path.map((c, i) => ({
      label: `${i === 0 ? 'Collection' : 'Folder'} "${c.name}"`,
      scripts: { preRequest: c.scripts?.preRequest ?? '', postResponse: c.scripts?.postResponse ?? '' },
    })),
    { label: null, scripts: request.scripts },
  ];
}

/**
 * Sends a request the way both Send and the Collection Runner do: collection,
 * folder, then request pre-request scripts; the request itself; then
 * post-response scripts in the same order.
 */
export async function sendWithScripts(input: ScriptedRequestInput): Promise<ScriptedRequestOutcome> {
  const { request, savedRequestId, iterationData = {}, locals = {} } = input;
  const envStore = useEnvironmentStore.getState();
  const activeEnvId = envStore.activeEnvironmentId;
  const environmentName = envStore.environments.find((e) => e.id === activeEnvId)?.name ?? '';
  const path = savedRequestId ? findRequestPath(useCollectionStore.getState().collections, savedRequestId) : [];
  const collection = useCollectionStore.getState().collections.find((c) => c.id === path[0]?.id) ?? null;
  const levels = scriptLevels(path, request);

  let environment: VariableMap = { ...envStore.getActiveVariables() };
  let globals = rowsToMap(useScriptVariablesStore.getState().globals);
  let collectionVariables = collectionVariableMap(collection, useScriptVariablesStore.getState().collectionValues);
  const data = Object.fromEntries(
    Object.entries(iterationData).map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : String(v)]),
  );
  const vars = (): VariableMap => ({ ...globals, ...collectionVariables, ...environment, ...data, ...locals });

  const ops: RequestOp[] = [];
  const scriptRun: ScriptRunResult = {};
  let nextRequest: string | null | undefined;

  const run = async (
    level: ScriptLevel,
    phase: 'pre' | 'post',
    prepared: PreparedRequest,
    response?: ApiResponse,
  ): Promise<ScriptRun | null> => {
    const code = phase === 'pre' ? level.scripts.preRequest : level.scripts.postResponse;
    if (!code.trim()) return null;
    const context: ScriptContext = {
      info: {
        eventName: phase === 'pre' ? 'prerequest' : 'test',
        requestId: savedRequestId ?? request.id,
        requestName: request.name,
        iteration: input.iteration ?? 0,
        iterationCount: input.iterationCount ?? 1,
        location: [...path.map((c) => c.name), request.name],
      },
      request: {
        method: prepared.method,
        url: prepared.url,
        headers: prepared.headers,
        bodyType: prepared.bodyType,
        body: prepared.body,
        formData: prepared.formData,
      },
      auth: scriptAuth(request, vars()),
      response: response && {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        body: response.body,
        timeMs: response.timeMs,
        sizeBytes: response.sizeBytes,
      },
      environmentName,
      environment,
      collectionVariables,
      globals,
      iterationData,
      locals: { ...locals },
    };
    const result = await runScript(code, context);

    environment = applyEnvUpdates(environment, result.envUpdates, activeEnvId);
    if (Object.keys(result.globalUpdates ?? {}).length) {
      globals = applyUpdates(globals, result.globalUpdates);
      useScriptVariablesStore.getState().applyGlobalUpdates(result.globalUpdates!);
    }
    if (Object.keys(result.collectionUpdates ?? {}).length) {
      collectionVariables = applyUpdates(collectionVariables, result.collectionUpdates);
      if (collection) {
        useScriptVariablesStore.getState().applyCollectionUpdates(collection.id, result.collectionUpdates!);
      }
    }
    for (const [key, value] of Object.entries(result.localUpdates ?? {})) {
      if (value === null) delete locals[key];
      else locals[key] = value;
    }
    if (phase === 'pre') ops.push(...(result.requestOps ?? []));
    if (result.nextRequest !== undefined) nextRequest = result.nextRequest;

    scriptRun[phase] = mergeRuns(
      scriptRun[phase],
      result.error && level.label ? { ...result, error: `${level.label}: ${result.error}` } : result,
    );
    return result;
  };

  let prepared: PreparedRequest = { method: request.method, url: request.url, headers: [], bodyType: 'none', body: null };
  let resolved = false;
  const outcome = (rest: { response?: ApiResponse; error?: ApiError; skipped?: boolean }): ScriptedRequestOutcome => ({
    prepared,
    resolved,
    response: rest.response ?? null,
    error: rest.error ?? null,
    skipped: rest.skipped ?? false,
    scriptRun: scriptRun.pre || scriptRun.post ? scriptRun : null,
    nextRequest,
  });

  try {
    for (const level of levels) {
      if (!level.scripts.preRequest.trim()) continue;
      prepared = prepareWithOps(request, vars(), ops);
      const result = await run(level, 'pre', prepared);
      if (result?.skipRequest) {
        prepared = prepareWithOps(request, vars(), ops);
        resolved = true;
        return outcome({
          skipped: true,
          error: { type: 'script', message: 'A pre-request script skipped this request (execution.skipRequest).' },
        });
      }
      if (result?.error) {
        prepared = prepareWithOps(request, vars(), ops);
        resolved = true;
        return outcome({
          error: {
            type: 'script',
            message: `Request not sent — the pre-request script failed. ${level.label ? `${level.label}: ` : ''}${result.error}`,
          },
        });
      }
    }

    const sendVars = vars();
    prepared = prepareWithOps(request, sendVars, ops);
    resolved = true;
    const executed = await executeRequest(request, sendVars, useSettingsStore.getState().requestTimeoutMs, ops);
    prepared = executed.prepared;
    if (!executed.result.ok) return outcome({ error: executed.result.error });

    const { response } = executed.result;
    input.onResponse?.(response);
    for (const level of levels) await run(level, 'post', prepared, response);
    return outcome({ response });
  } catch (err) {
    return outcome({ error: { type: 'unknown', message: (err as Error).message } });
  }
}
