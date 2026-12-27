import type { PreparedField, PreparedHeader } from './http';
import type { BodyType } from './request';

export interface TestResult {
  name: string;
  passed: boolean;
  /** Registered with `test.skip(...)` — never ran, so it counts as neither passed nor failed. */
  skipped?: boolean;
  error?: string;
}

export interface ConsoleLog {
  level: 'log' | 'info' | 'warn' | 'error';
  text: string;
}

/** Variables a script set/unset in one scope (null = unset). */
export type VariableUpdates = Record<string, string | null>;

/** The parts of a prepared request a pre-request script can read and change. */
export interface ScriptRequest {
  method: string;
  url: string;
  headers: PreparedHeader[];
  bodyType: BodyType;
  body: string | null;
  formData?: PreparedField[];
}

/**
 * One change a pre-request script made to the outgoing request. Recorded as
 * operations rather than a finished request so they can be replayed after
 * `{{variables}}` are resolved again with whatever values the script set.
 */
export type RequestOp =
  | { op: 'method'; value: string }
  | { op: 'url'; value: string }
  | { op: 'queryAdd' | 'queryUpsert'; key: string; value: string }
  | { op: 'queryRemove'; key: string }
  | { op: 'headerAdd' | 'headerUpsert'; key: string; value: string }
  | { op: 'headerRemove'; key: string }
  | { op: 'body'; bodyType: BodyType; body: string | null; formData?: PreparedField[]; contentType?: string };

/** Result of running one user script (or a merged chain of them). */
export interface ScriptRun {
  tests: TestResult[];
  logs: ConsoleLog[];
  /** Environment variables the script set/unset. */
  envUpdates: VariableUpdates;
  globalUpdates?: VariableUpdates;
  collectionUpdates?: VariableUpdates;
  /** Request-scoped `variables.set(...)` values, visible to the rest of the send/run. */
  localUpdates?: VariableUpdates;
  requestOps?: RequestOp[];
  /** Set by `execution.setNextRequest(...)`: a request name/id, or null to end the run. */
  nextRequest?: string | null;
  skipRequest?: boolean;
  error?: string;
}

export interface ScriptInfo {
  eventName: 'prerequest' | 'test';
  requestId: string;
  requestName: string;
  iteration: number;
  iterationCount: number;
  /** Names from the collection root down to the request. */
  location: string[];
}

export interface ScriptResponse {
  status: number;
  statusText: string;
  headers: { key: string; value: string }[];
  body: string;
  timeMs: number;
  sizeBytes: number;
}

/** The auth a request is sent with, named and shaped as Postman's `request.auth`. */
export interface ScriptAuth {
  type: 'noauth' | 'bearer' | 'basic' | 'apikey';
  params: PreparedHeader[];
}

/** Everything handed to a script. */
export interface ScriptContext {
  info: ScriptInfo;
  request: ScriptRequest;
  auth: ScriptAuth;
  response?: ScriptResponse;
  environmentName: string;
  environment: Record<string, string>;
  collectionVariables: Record<string, string>;
  globals: Record<string, string>;
  iterationData: Record<string, unknown>;
  locals: Record<string, string>;
}

export type SendRequestResult =
  | { ok: true; response: ScriptResponse }
  | { ok: false; message: string };

export interface ScriptRunResult {
  pre?: ScriptRun;
  post?: ScriptRun;
}
