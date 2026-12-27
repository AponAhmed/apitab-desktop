import { applyRequestOps, parseQuery } from './requestOps';
import { splitUrl } from './query';
import { resolveString } from './variables';
import {
  Buffer,
  RESPONSE_MARK,
  CryptoJS,
  assert as chaiAssert,
  cheerio,
  expect as chaiExpect,
  lodash,
  moment,
  requireLibrary,
  tv4,
  xml2Json,
} from './scriptLibs';
import type {
  BodyType,
  ConsoleLog,
  PreparedField,
  PreparedHeader,
  RequestOp,
  ScriptContext,
  ScriptRequest,
  ScriptResponse,
  ScriptRun,
  SendRequestResult,
  TestResult,
  VariableUpdates,
} from '@/types';

/*
 * Script-execution engine. Runs user pre-request / post-response scripts
 * against an `apitab` API modeled on Postman's `pm`, which is available as an
 * alias, along with Postman's older globals (`postman`, `tests`,
 * `responseBody`, ...), so pasted Postman scripts work unchanged.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

export type SendRequestFn = (request: ScriptRequest) => Promise<SendRequestResult>;

/** Grace period for a script that is waiting on something with no timer or request in flight. */
const STALL_MS = 5_000;
/** Ceiling on total script time, e.g. an interval that is never cleared. */
const MAX_RUN_MS = 120_000;

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

function toText(v: unknown): string {
  if (v == null) return '';
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

function errorText(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err) {
    const { name, message } = err as Error;
    return name && name !== 'Error' && name !== 'AssertionError' ? `${name}: ${message}` : String(message);
  }
  return String(err);
}

function fmtLog(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v instanceof Error) return errorText(v);
  if (v === undefined) return 'undefined';
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

type Pair = { key: string; value: string };

function toPair(input: unknown, value?: unknown): Pair {
  if (typeof input === 'string') {
    if (value !== undefined) return { key: input, value: toText(value) };
    const colon = input.indexOf(':');
    return colon === -1
      ? { key: input, value: '' }
      : { key: input.slice(0, colon).trim(), value: input.slice(colon + 1).trim() };
  }
  const o = (input ?? {}) as { key?: unknown; name?: unknown; value?: unknown };
  return { key: toText(o.key ?? o.name), value: toText(o.value) };
}

/** Accepts every shape Postman allows for headers/fields: array, object map, or `Key: value` lines. */
function toPairs(input: unknown): Pair[] {
  if (input == null) return [];
  if (Array.isArray(input)) return input.filter((p) => !p?.disabled).map((p) => toPair(p));
  if (typeof input === 'string') return input.split(/\r?\n/).filter((l) => l.trim()).map((l) => toPair(l));
  const o = input as Record<string, unknown>;
  if ('key' in o && 'value' in o) return [toPair(o)];
  return Object.entries(o).map(([key, value]) => ({ key, value: toText(value) }));
}

interface ListEdits {
  add: (p: Pair) => void;
  upsert: (p: Pair) => void;
  remove: (key: string) => void;
}

/**
 * A Postman-style PropertyList over live key/value rows. Also behaves as a
 * plain `{name: value}` record (`headers['X-Id']`, `Object.keys(headers)`),
 * the shape ApiTab scripts were given before this existed.
 */
function propertyList(read: () => Pair[], edits: ListEdits | null, ignoreCase: boolean): any {
  const same = (a: string, b: unknown) =>
    ignoreCase ? a.toLowerCase() === String(b).toLowerCase() : a === String(b);
  const find = (key: unknown) => read().find((p) => same(p.key, key));
  const editable = (): ListEdits => {
    if (!edits) throw new Error('This list is read-only.');
    return edits;
  };
  const toObject = () => Object.fromEntries(read().map((p) => [p.key, p.value]));
  const methods: Record<string | symbol, unknown> = {
    get: (key: string) => find(key)?.value,
    one: (key: string) => find(key),
    has: (key: any, value?: unknown) => {
      const name = typeof key === 'object' ? key?.key : key;
      return read().some((p) => same(p.key, name) && (value === undefined || p.value === String(value)));
    },
    all: () => read().map((p) => ({ ...p })),
    toObject,
    toJSON: toObject,
    toString: () => read().map((p) => `${p.key}: ${p.value}`).join('\n'),
    count: () => read().length,
    idx: (i: number) => read()[i],
    indexOf: (key: any) => read().findIndex((p) => same(p.key, typeof key === 'object' ? key?.key : key)),
    each: (fn: (p: Pair) => void) => read().forEach((p) => fn({ ...p })),
    forEach: (fn: (p: Pair) => void) => read().forEach((p) => fn({ ...p })),
    map: (fn: (p: Pair) => unknown) => read().map((p) => fn({ ...p })),
    filter: (fn: (p: Pair) => boolean) => read().filter((p) => fn({ ...p })),
    find: (fn: (p: Pair) => boolean) => read().find((p) => fn({ ...p })),
    reduce: (fn: (acc: unknown, p: Pair) => unknown, init: unknown) => read().reduce((acc, p) => fn(acc, p), init),
    add: (p: unknown, value?: unknown) => editable().add(toPair(p, value)),
    append: (p: unknown, value?: unknown) => editable().add(toPair(p, value)),
    upsert: (p: unknown, value?: unknown) => editable().upsert(toPair(p, value)),
    remove: (key: any) => {
      if (typeof key === 'function') {
        const doomed = read().filter((p) => key({ ...p }));
        doomed.forEach((p) => editable().remove(p.key));
      } else {
        editable().remove(typeof key === 'object' ? key?.key : String(key));
      }
    },
    clear: () => read().slice().forEach((p) => editable().remove(p.key)),
    [Symbol.iterator]: () => read().map((p) => ({ ...p }))[Symbol.iterator](),
  };
  methods.assimilate = (list: unknown) => toPairs(list).forEach((p) => editable().upsert(p));
  methods.populate = (list: unknown) => toPairs(list).forEach((p) => editable().add(p));

  return new Proxy({} as Record<string | symbol, unknown>, {
    get: (target, prop) => {
      if (prop in methods && (typeof prop === 'symbol' || has(methods, prop))) return methods[prop];
      return typeof prop === 'string' ? (find(prop)?.value ?? Reflect.get(target, prop)) : Reflect.get(target, prop);
    },
    set: (_t, prop, value) => {
      editable().upsert({ key: String(prop), value: toText(value) });
      return true;
    },
    deleteProperty: (_t, prop) => {
      editable().remove(String(prop));
      return true;
    },
    has: (target, prop) => (typeof prop === 'string' && !!find(prop)) || prop in methods || prop in target,
    ownKeys: () => [...new Set(read().map((p) => p.key))],
    getOwnPropertyDescriptor: (_t, prop) => {
      const row = typeof prop === 'string' ? find(prop) : undefined;
      return row ? { value: row.value, writable: true, enumerable: true, configurable: true } : undefined;
    },
  });
}

/** One variable scope. Values keep their type while the script runs and are stored as text. */
function variableScope(values: Record<string, unknown>, updates: VariableUpdates, fallback?: () => Record<string, unknown>) {
  const merged = () => ({ ...(fallback?.() ?? {}), ...values });
  const unset = (k: string) => {
    delete values[k];
    updates[k] = null;
  };
  return {
    get: (k: string) => {
      const all = merged();
      return has(all, k) ? all[k] : undefined;
    },
    set: (k: string, v: unknown) => {
      const isPrimitive = v === null || typeof v !== 'object';
      values[k] = v == null ? '' : isPrimitive ? v : toText(v);
      updates[k] = toText(v);
    },
    unset,
    has: (k: string) => has(merged(), k),
    clear: () => Object.keys(values).forEach(unset),
    toObject: merged,
    toJSON: merged,
    replaceIn: (template: unknown) => {
      const all = merged();
      const vars = Object.fromEntries(Object.entries(all).map(([k, v]) => [k, toText(v)]));
      if (typeof template === 'string') return resolveString(template, vars);
      return template && typeof template === 'object'
        ? JSON.parse(resolveString(JSON.stringify(template), vars))
        : template;
    },
  };
}

function parseCookies(headers: Pair[], requestHeaders: Pair[]): Pair[] {
  const jar = new Map<string, string>();
  const put = (pair: string) => {
    const eq = pair.indexOf('=');
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  };
  for (const h of requestHeaders) if (h.key.toLowerCase() === 'cookie') h.value.split(';').forEach(put);
  for (const h of headers) if (h.key.toLowerCase() === 'set-cookie') put(h.value.split(';')[0]);
  return [...jar].map(([key, value]) => ({ key, value }));
}

function makeResponse(r: ScriptResponse): any {
  const cookies = parseCookies(r.headers, []);
  const response: Record<string | symbol, unknown> = {
    [RESPONSE_MARK]: true,
    code: r.status,
    status: r.statusText,
    responseTime: r.timeMs,
    responseSize: r.sizeBytes,
    headers: propertyList(() => r.headers, null, true),
    cookies: propertyList(() => cookies, null, false),
    text: () => r.body,
    json: (reviver?: (k: string, v: unknown) => unknown) => JSON.parse(r.body, reviver),
    reason: () => r.statusText,
    size: () => ({ body: r.sizeBytes, header: 0, total: r.sizeBytes }),
    toJSON: () => ({ code: r.status, status: r.statusText, header: r.headers, body: r.body, responseTime: r.timeMs }),
  };
  Object.defineProperty(response, 'to', { get: () => chaiExpect(response).to });
  return response;
}

const POSTMAN_BODY_MODE: Record<BodyType, string | undefined> = {
  none: undefined,
  json: 'raw',
  raw: 'raw',
  'form-urlencoded': 'urlencoded',
  'form-data': 'formdata',
  binary: 'file',
};

const encodeForm = (pairs: Pair[]) =>
  pairs.map((p) => `${encodeURIComponent(p.key)}=${encodeURIComponent(p.value)}`).join('&');

type BodyOp = Extract<RequestOp, { op: 'body' }>;

/** Converts any body shape Postman accepts (text, or `{mode, raw|urlencoded|formdata}`) to ApiTab's. */
function toBody(input: any): BodyOp {
  if (input == null) return { op: 'body', bodyType: 'none', body: null };
  if (typeof input === 'string') return { op: 'body', bodyType: 'raw', body: input };
  const mode = input.mode ?? ['raw', 'urlencoded', 'formdata', 'graphql'].find((m) => input[m] !== undefined);
  switch (mode) {
    case 'urlencoded': {
      const body =
        typeof input.urlencoded === 'string' ? input.urlencoded : encodeForm(toPairs(input.urlencoded));
      return { op: 'body', bodyType: 'form-urlencoded', body, contentType: 'application/x-www-form-urlencoded' };
    }
    case 'formdata':
      return { op: 'body', bodyType: 'form-data', body: null, formData: toPairs(input.formdata) };
    case 'graphql': {
      const g = typeof input.graphql === 'string' ? { query: input.graphql } : { ...input.graphql };
      if (typeof g.variables === 'string') g.variables = g.variables.trim() ? JSON.parse(g.variables) : {};
      return { op: 'body', bodyType: 'json', body: JSON.stringify(g), contentType: 'application/json' };
    }
    case 'file':
      throw new Error('File bodies cannot be set from a script.');
    case undefined:
      return { op: 'body', bodyType: 'json', body: JSON.stringify(input), contentType: 'application/json' };
    default: {
      const raw = typeof input.raw === 'string' ? input.raw : JSON.stringify(input.raw ?? '');
      const isJson = input.options?.raw?.language === 'json' || (input.raw && typeof input.raw === 'object');
      return { op: 'body', bodyType: 'raw', body: raw, ...(isJson ? { contentType: 'application/json' } : {}) };
    }
  }
}

function toUrlText(url: any): string {
  if (url == null) return '';
  if (typeof url !== 'object' || url instanceof String) return String(url);
  if (typeof url.raw === 'string') return url.raw;
  if (url.host) {
    const host = Array.isArray(url.host) ? url.host.join('.') : url.host;
    const path = Array.isArray(url.path) ? url.path.join('/') : (url.path ?? '');
    const query = toPairs(url.query);
    return `${url.protocol ? `${url.protocol}://` : ''}${host}${url.port ? `:${url.port}` : ''}${
      path ? `/${String(path).replace(/^\//, '')}` : ''
    }${query.length ? `?${encodeForm(query)}` : ''}`;
  }
  return String(url);
}

/** The live `request` object. Every change is recorded as an op as well as applied locally. */
function makeRequest(context: ScriptContext, ops: RequestOp[]): any {
  let state: ScriptRequest = context.request;
  const change = (op: RequestOp) => {
    ops.push(op);
    state = applyRequestOps(state, [op]);
  };

  const headers = propertyList(() => state.headers, {
    add: (p) => change({ op: 'headerAdd', ...p }),
    upsert: (p) => change({ op: 'headerUpsert', ...p }),
    remove: (key) => change({ op: 'headerRemove', key }),
  }, true);
  const query = propertyList(() => parseQuery(state.url), {
    add: (p) => change({ op: 'queryAdd', ...p }),
    upsert: (p) => change({ op: 'queryUpsert', ...p }),
    remove: (key) => change({ op: 'queryRemove', key }),
  }, false);

  const parts = () => {
    const { base, query: q, hash } = splitUrl(state.url);
    const m = /^(?:([a-z][\w+.-]*):\/\/)?([^/:]*)(?::(\d+))?(\/.*)?$/i.exec(base);
    return { protocol: m?.[1], host: m?.[2] ?? '', port: m?.[3], path: m?.[4] ?? '', query: q, hash };
  };
  const queryKeys = (input: any): string[] =>
    (Array.isArray(input) ? input : [input]).map((k) => (typeof k === 'object' ? k.key : String(k)));

  // A String object so existing code that treats `request.url` as text keeps
  // working, with Postman's Url members added on top.
  const url: any = new String(state.url);
  const text = () => state.url;
  const hidden = (props: Record<string, PropertyDescriptor>) => {
    for (const [name, d] of Object.entries(props)) {
      Object.defineProperty(url, name, { enumerable: false, configurable: true, ...d });
    }
  };
  hidden({
    toString: { value: text },
    valueOf: { value: text },
    toJSON: { value: text },
    query: { get: () => query },
    protocol: { get: () => parts().protocol },
    host: { get: () => parts().host.split('.') },
    port: { get: () => parts().port },
    path: { get: () => parts().path.split('/').filter(Boolean) },
    hash: { get: () => parts().hash || undefined },
    getRaw: { value: text },
    getHost: { value: () => parts().host },
    getRemote: { value: () => `${parts().host}${parts().port ? `:${parts().port}` : ''}` },
    getPath: { value: () => parts().path || '/' },
    getQueryString: { value: () => parts().query },
    getPathWithQuery: { value: () => `${parts().path || '/'}${parts().query ? `?${parts().query}` : ''}` },
    addQueryParams: {
      value: (input: unknown) => {
        const pairs = typeof input === 'string' ? parseQuery(`?${input.replace(/^\?/, '')}`) : toPairs(input);
        pairs.forEach((p) => query.add(p));
      },
    },
    removeQueryParams: { value: (input: unknown) => queryKeys(input).forEach((k) => query.remove(k)) },
    update: { value: (next: unknown) => change({ op: 'url', value: toUrlText(next) }) },
  });

  const setBody = (input: unknown) => change(toBody(input));
  const formFields = (): PreparedField[] => state.formData ?? [];
  const setFields = (formData: PreparedField[]) => change({ op: 'body', bodyType: 'form-data', body: null, formData });
  const encoded = () => (state.bodyType === 'form-urlencoded' ? parseQuery(`?${state.body ?? ''}`) : []);
  const setEncoded = (pairs: Pair[]) => setBody({ mode: 'urlencoded', urlencoded: pairs });
  const rowEdits = <T extends Pair>(read: () => T[], write: (rows: T[]) => void): ListEdits => ({
    add: (p) => write([...read(), p as T]),
    upsert: (p) =>
      write(read().some((r) => r.key === p.key) ? read().map((r) => (r.key === p.key ? (p as T) : r)) : [...read(), p as T]),
    remove: (key) => write(read().filter((r) => r.key !== key)),
  });
  const urlencoded = propertyList(encoded, rowEdits(encoded, setEncoded), false);
  const formdata = propertyList(formFields, rowEdits(formFields, setFields), false);
  const body = {
    get mode() {
      return POSTMAN_BODY_MODE[state.bodyType];
    },
    get raw() {
      return POSTMAN_BODY_MODE[state.bodyType] === 'raw' ? (state.body ?? '') : undefined;
    },
    set raw(value: any) {
      change({
        op: 'body',
        bodyType: state.bodyType === 'json' ? 'json' : 'raw',
        body: typeof value === 'string' ? value : JSON.stringify(value),
      });
    },
    get urlencoded() {
      return urlencoded;
    },
    set urlencoded(value: any) {
      setBody({ mode: 'urlencoded', urlencoded: value });
    },
    get formdata() {
      return formdata;
    },
    set formdata(value: any) {
      setBody({ mode: 'formdata', formdata: value });
    },
    update: setBody,
    isEmpty: () => !state.body && !formFields().length && state.bodyType !== 'binary',
    toString: () => state.body ?? '',
    toJSON: () => ({ mode: POSTMAN_BODY_MODE[state.bodyType], raw: state.body ?? undefined }),
  };

  const auth = {
    type: context.auth.type,
    [context.auth.type]: propertyList(() => context.auth.params, null, false),
    parameters: () => propertyList(() => context.auth.params, null, false),
  };

  return {
    id: context.info.requestId,
    name: context.info.requestName,
    get auth() {
      return auth;
    },
    get method() {
      return state.method;
    },
    set method(value: string) {
      change({ op: 'method', value: String(value) });
    },
    get url() {
      return url;
    },
    set url(value: any) {
      change({ op: 'url', value: toUrlText(value) });
    },
    get headers() {
      return headers;
    },
    set headers(value: any) {
      const next = toPairs(value);
      headers.clear();
      next.forEach((p) => headers.add(p));
    },
    get body() {
      return body;
    },
    set body(value: any) {
      setBody(value);
    },
    addHeader: (h: unknown, value?: unknown) => headers.add(h, value),
    upsertHeader: (h: unknown, value?: unknown) => headers.upsert(h, value),
    removeHeader: (key: string) => headers.remove(key),
    getHeaders: () => headers.toObject(),
    addQueryParams: (p: unknown) => url.addQueryParams(p),
    removeQueryParams: (p: unknown) => url.removeQueryParams(p),
    update(next: any) {
      if (next.method !== undefined) this.method = next.method;
      if (next.url !== undefined) this.url = next.url;
      if (next.header !== undefined || next.headers !== undefined) this.headers = next.header ?? next.headers;
      if (next.body !== undefined) this.body = next.body;
    },
    toJSON: () => ({ method: state.method, url: state.url, header: state.headers, body: body.toJSON() }),
  };
}

function authHeaders(auth: any): Pair[] {
  const param = (name: string) => {
    const group = auth[auth.type];
    return toText(Array.isArray(group) ? group.find((p: any) => p.key === name)?.value : group?.[name]);
  };
  switch (auth?.type) {
    case 'bearer':
      return [{ key: 'Authorization', value: `Bearer ${param('token')}` }];
    case 'basic':
      return [{ key: 'Authorization', value: `Basic ${btoa(`${param('username')}:${param('password')}`)}` }];
    case 'apikey':
      return param('in') === 'query' ? [] : [{ key: param('key'), value: param('value') }];
    default:
      return [];
  }
}

/** Normalizes `sendRequest`'s argument (a URL, or a Postman request definition). */
function toScriptRequest(input: any, resolve: (v: string) => string): ScriptRequest {
  const def = typeof input === 'string' || input instanceof String ? { url: input } : (input ?? {});
  const base: ScriptRequest = {
    method: String(def.method ?? 'GET').toUpperCase(),
    url: resolve(toUrlText(def.url)),
    headers: [...toPairs(def.header ?? def.headers), ...authHeaders(def.auth)].map((h) => ({
      key: resolve(h.key),
      value: resolve(h.value),
    })),
    bodyType: 'none',
    body: null,
  };
  const ops: RequestOp[] = def.body === undefined ? [] : [toBody(def.body)];
  if (def.auth?.type === 'apikey') {
    const group = def.auth.apikey;
    const p = Array.isArray(group) ? Object.fromEntries(group.map((x: any) => [x.key, x.value])) : (group ?? {});
    if (p.in === 'query') ops.push({ op: 'queryAdd', key: toText(p.key), value: toText(p.value) });
  }
  return applyRequestOps(base, ops, resolve);
}

/** Runs a user script to completion, including any timers, requests and async tests it started. */
export async function runUserScript(
  code: string,
  context: ScriptContext,
  sendRequest: SendRequestFn,
): Promise<ScriptRun> {
  const logs: ConsoleLog[] = [];
  const tests: TestResult[] = [];
  const run: ScriptRun = {
    tests,
    logs,
    envUpdates: {},
    globalUpdates: {},
    collectionUpdates: {},
    localUpdates: {},
    requestOps: [],
  };
  const isPre = context.info.eventName === 'prerequest';

  // ---- Lifecycle: the script is done once its own promise and everything it started have settled.
  let closed = false;
  let waiting = 0; // unsettled promises (tests, callbacks)
  let active = 0; // timers and requests, which are guaranteed to make progress
  let lastProgress = Date.now();
  let wake = () => {};
  const progress = () => {
    lastProgress = Date.now();
    wake();
  };
  const fail = (err: unknown) => {
    if (!closed) run.error ??= errorText(err);
  };
  const track = (p: Promise<unknown>) => {
    waiting++;
    p.catch(fail).finally(() => {
      waiting--;
      progress();
    });
  };
  /** Runs a user callback, following the promise if it returns one. */
  const call = (fn: any, ...args: unknown[]) => {
    if (closed || typeof fn !== 'function') return;
    try {
      const result = fn(...args);
      if (result && typeof result.then === 'function') track(Promise.resolve(result));
    } catch (err) {
      fail(err);
    }
  };

  const timers = new Set<ReturnType<typeof setTimeout>>();
  const endTimer = (id: any) => {
    if (!timers.delete(id)) return;
    active--;
    progress();
  };
  const scriptSetTimeout = (fn: any, ms?: number, ...args: unknown[]) => {
    active++;
    const id = setTimeout(() => {
      call(fn, ...args);
      endTimer(id);
    }, ms);
    timers.add(id);
    return id;
  };
  const scriptSetInterval = (fn: any, ms?: number, ...args: unknown[]) => {
    active++;
    const id = setInterval(() => call(fn, ...args), ms);
    timers.add(id);
    return id;
  };
  const scriptClear = (id: any) => {
    clearTimeout(id);
    clearInterval(id);
    endTimer(id);
  };

  // ---- Variables, narrowest scope first: local, data, environment, collection, global.
  const env = { ...context.environment } as Record<string, unknown>;
  const collection = { ...context.collectionVariables } as Record<string, unknown>;
  const globalVars = { ...context.globals } as Record<string, unknown>;
  const environment = { ...variableScope(env, run.envUpdates), name: context.environmentName };
  const collectionVariables = variableScope(collection, run.collectionUpdates!);
  const globals = variableScope(globalVars, run.globalUpdates!);
  const variables = variableScope({ ...context.locals }, run.localUpdates!, () => ({
    ...globalVars,
    ...collection,
    ...env,
    ...context.iterationData,
  }));
  const iterationData = {
    get: (k: string) => (has(context.iterationData, k) ? context.iterationData[k] : undefined),
    has: (k: string) => has(context.iterationData, k),
    toObject: () => ({ ...context.iterationData }),
    toJSON: () => ({ ...context.iterationData }),
  };

  // ---- Tests
  const expect: any = (actual: unknown, message?: string) =>
    chaiExpect(actual instanceof String ? actual.toString() : actual, message);
  expect.fail = chaiExpect.fail;

  const unfinished = new Set<TestResult>();
  const test: any = (name: string, fn: any) => {
    const result: TestResult = { name: String(name), passed: true };
    tests.push(result);
    const failTest = (err: unknown) => {
      if (closed) return;
      result.passed = false;
      result.error = errorText(err);
    };
    if (typeof fn !== 'function') return apitab;
    try {
      const usesDone = fn.length > 0;
      const returned = usesDone
        ? new Promise<void>((resolve, reject) => {
            const maybe = fn((err?: unknown) => (err ? reject(err) : resolve()));
            if (maybe && typeof maybe.then === 'function') maybe.then(undefined, reject);
          })
        : fn();
      if (returned && typeof returned.then === 'function') {
        unfinished.add(result);
        track(Promise.resolve(returned).catch(failTest).finally(() => unfinished.delete(result)));
      }
    } catch (err) {
      failTest(err);
    }
    return apitab;
  };
  test.skip = (name: string) => {
    tests.push({ name: String(name), passed: true, skipped: true });
    return apitab;
  };
  test.index = () => tests.length;

  // ---- Requests
  const send = (input: unknown, callback?: (err: Error | null, res?: unknown) => void) => {
    active++;
    const resolve = (v: string) => variables.replaceIn(v) as string;
    const result = (async () => {
      try {
        const r = await sendRequest(toScriptRequest(input, resolve));
        if (!r.ok) throw new Error(r.message);
        return makeResponse(r.response);
      } finally {
        // Deferred so code awaiting this promise continues before the script can be seen as idle.
        setTimeout(() => {
          active--;
          progress();
        });
      }
    })();
    if (typeof callback === 'function') {
      track(result.then((res) => call(callback, null, res), (err) => call(callback, err)));
      return undefined;
    }
    return result;
  };

  const setNextRequest = (next: string | null) => {
    run.nextRequest = next == null ? null : String(next);
  };
  const location: any = [...context.info.location];
  location.current = location[location.length - 1];

  const response = context.response ? makeResponse(context.response) : undefined;
  const cookieRows = parseCookies(context.response?.headers ?? [], context.request.headers);
  const cookies = propertyList(() => cookieRows, null, false);
  const unsupported = (feature: string) => () => {
    throw new Error(`${feature} is not supported in ApiTab.`);
  };
  Object.defineProperty(cookies, 'jar', { configurable: true, value: unsupported('cookies.jar()') });

  const apitab: any = {
    info: {
      eventName: context.info.eventName,
      iteration: context.info.iteration,
      iterationCount: context.info.iterationCount,
      requestId: context.info.requestId,
      requestName: context.info.requestName,
    },
    environment,
    collectionVariables,
    globals,
    variables,
    iterationData,
    request: makeRequest(context, run.requestOps!),
    response,
    cookies,
    expect,
    test,
    sendRequest: send,
    require: requireLibrary,
    execution: {
      setNextRequest,
      skipRequest: () => {
        if (!isPre) throw new Error('execution.skipRequest() only works in a pre-request script.');
        run.skipRequest = true;
        throw SKIP;
      },
      location,
    },
    // Display-only, so a script that uses it should still run its tests.
    visualizer: {
      set: () => sandboxConsole.warn('visualizer.set() was ignored: ApiTab has no visualizer.'),
      clear: () => {},
    },
    vault: { get: unsupported('vault'), set: unsupported('vault'), unset: unsupported('vault') },
  };

  const write = (level: ConsoleLog['level']) => (...a: unknown[]) => {
    if (!closed) logs.push({ level, text: a.map(fmtLog).join(' ') });
  };
  const sandboxConsole = {
    log: write('log'),
    debug: write('log'),
    trace: write('log'),
    dir: write('log'),
    table: write('log'),
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
    clear: () => {},
  };

  // ---- Postman's pre-`pm` API, still common in older collections.
  const legacyTests: Record<string, unknown> = {};
  const legacy: Record<string, unknown> = {
    postman: {
      setEnvironmentVariable: environment.set,
      getEnvironmentVariable: environment.get,
      clearEnvironmentVariable: environment.unset,
      clearEnvironmentVariables: environment.clear,
      setGlobalVariable: globals.set,
      getGlobalVariable: globals.get,
      clearGlobalVariable: globals.unset,
      clearGlobalVariables: globals.clear,
      getResponseHeader: (name: string) => response?.headers.get(name),
      getResponseCookie: (name: string) => cookies.one(name),
      setNextRequest,
    },
    tests: legacyTests,
    environment: env,
    globals: globalVars,
    data: { ...context.iterationData },
    iteration: context.info.iteration,
    request: {
      id: context.info.requestId,
      name: context.info.requestName,
      method: context.request.method,
      url: context.request.url,
      headers: Object.fromEntries(context.request.headers.map((h: PreparedHeader) => [h.key, h.value])),
      data: context.request.body ?? '',
    },
    responseBody: context.response?.body,
    responseCode: context.response && {
      code: context.response.status,
      name: context.response.statusText,
      detail: context.response.statusText,
    },
    responseHeaders:
      context.response && Object.fromEntries(context.response.headers.map((h) => [h.key, h.value])),
    responseTime: context.response?.timeMs,
    xml2Json,
    _: lodash,
    CryptoJS,
    moment,
    tv4,
    cheerio,
    Buffer,
  };

  const scope: Record<string, unknown> = {
    ...legacy,
    apitab,
    pm: apitab,
    console: sandboxConsole,
    require: requireLibrary,
    assert: chaiAssert,
    setTimeout: scriptSetTimeout,
    setInterval: scriptSetInterval,
    clearTimeout: scriptClear,
    clearInterval: scriptClear,
  };

  const globalsBefore = new Set(Object.getOwnPropertyNames(globalThis));
  const started = Date.now();
  let mainDone = false;
  try {
    // The inner function gives the script its own scope, so `const data = ...`
    // can shadow an injected name instead of being a redeclaration error.
    // Deliberately not strict mode: Postman scripts often assign undeclared variables.
    const fn = new Function(...Object.keys(scope), `return (async () => {\n${code}\n})();`);
    fn(...Object.values(scope))
      .catch((err: unknown) => {
        if (err !== SKIP) fail(err);
      })
      .finally(() => {
        mainDone = true;
        progress();
      });

    while (!(mainDone && waiting === 0 && active === 0)) {
      await new Promise<void>((resolve) => {
        const tick = setTimeout(resolve, 250);
        wake = () => {
          clearTimeout(tick);
          resolve();
        };
      });
      if (active === 0 && Date.now() - lastProgress > STALL_MS && !(mainDone && waiting === 0)) {
        if (!mainDone || unfinished.size === 0) fail(new Error('Script never finished: it is waiting on a promise that does not settle.'));
        break;
      }
      if (Date.now() - started > MAX_RUN_MS) {
        fail(new Error('Script stopped after 2 minutes (is an interval never cleared?).'));
        break;
      }
    }
  } catch (err) {
    fail(err);
  }

  for (const t of unfinished) {
    t.passed = false;
    t.error = 'Test did not finish (its promise or done() callback never completed).';
  }
  closed = true;
  for (const id of timers) {
    clearTimeout(id);
    clearInterval(id);
  }
  // Undeclared assignments land on the shared page; drop them so they can't leak into the next script.
  for (const name of Object.getOwnPropertyNames(globalThis)) {
    if (!globalsBefore.has(name)) delete (globalThis as any)[name];
  }
  for (const [name, passed] of Object.entries(legacyTests)) {
    tests.push(passed ? { name, passed: true } : { name, passed: false, error: 'expected value to be truthy' });
  }
  return run;
}

/** Thrown by `execution.skipRequest()` to stop the script at that line, as Postman does. */
const SKIP = Symbol('skip-request');
