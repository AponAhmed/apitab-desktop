import { useSettingsStore } from '@/stores/settingsStore';
import { useHistoryStore } from '@/stores/historyStore';
import { uuid } from '@/utils/id';
import { sendWithScripts } from './scriptedRequest';
import type { ApiError, ApiRequest, ApiResponse, ScriptRunResult } from '@/types';

export interface RunnerRequestResult {
  request: ApiRequest;
  response: ApiResponse | null;
  error: ApiError | null;
  /** Skipped by its own pre-request script, so not a failure. */
  skipped: boolean;
  scriptRun: ScriptRunResult | null;
  durationMs: number;
  /** Zero-based. */
  iteration: number;
}

export interface RunnerSummary {
  total: number;
  testsPassed: number;
  testsFailed: number;
  /** Requests that errored (network/timeout/failed script) rather than just failing a test assertion. */
  requestsFailed: number;
}

export interface RunnerOptions {
  recordHistory?: boolean;
  iterations?: number;
  /** One row per iteration, read by scripts and `{{variables}}`; the last row repeats if there are fewer rows than iterations. */
  data?: Record<string, unknown>[];
}

/**
 * Sequentially executes every request in `requests` against the active
 * environment, with the same script handling as a normal Send. Scripts can
 * change the order with `execution.setNextRequest(name | id | null)`.
 */
export async function runCollection(
  requests: ApiRequest[],
  onProgress: (result: RunnerRequestResult) => void,
  shouldStop: () => boolean,
  { recordHistory = true, iterations = 1, data = [] }: RunnerOptions = {},
): Promise<RunnerSummary> {
  const summary: RunnerSummary = { total: 0, testsPassed: 0, testsFailed: 0, requestsFailed: 0 };
  const locals: Record<string, string> = {};

  for (let iteration = 0; iteration < iterations; iteration++) {
    let index = 0;
    while (index < requests.length) {
      if (shouldStop()) return summary;

      const request = requests[index];
      const startedAt = Date.now();
      const { prepared, response, error, skipped, scriptRun, nextRequest } = await sendWithScripts({
        request,
        savedRequestId: request.id,
        iteration,
        iterationCount: iterations,
        iterationData: data[Math.min(iteration, data.length - 1)] ?? {},
        locals,
      });

      const tests = [...(scriptRun?.pre?.tests ?? []), ...(scriptRun?.post?.tests ?? [])].filter((t) => !t.skipped);
      summary.total++;
      summary.testsPassed += tests.filter((t) => t.passed).length;
      summary.testsFailed += tests.filter((t) => !t.passed).length;
      if (error && !skipped) summary.requestsFailed++;

      onProgress({ request, response, error, skipped, scriptRun, durationMs: Date.now() - startedAt, iteration });

      if (recordHistory && !skipped) {
        useHistoryStore.getState().addEntry(
          {
            id: uuid(),
            method: request.method,
            url: prepared.url || request.url,
            timestamp: Date.now(),
            status: response?.status,
            request: structuredClone(request),
            response,
            error,
            scriptRun,
          },
          useSettingsStore.getState().historyLimit,
        );
      }

      if (nextRequest === null) break;
      if (nextRequest !== undefined) {
        const target = requests.findIndex((r) => r.id === nextRequest || r.name === nextRequest);
        // Postman ends the iteration when the named request doesn't exist.
        if (target === -1) break;
        index = target;
      } else {
        index++;
      }
    }
  }

  return summary;
}
