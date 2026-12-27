import * as chai from 'chai';
import lodash from 'lodash';
import CryptoJS from 'crypto-js';
import moment from 'moment';
import tv4 from 'tv4';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import * as uuid from 'uuid';
import { parse as parseCsv } from 'csv-parse/browser/esm/sync';
import { Buffer } from 'buffer/';
import * as cheerio from 'cheerio/slim';
import querystring from 'querystring-es3';
import nodeUrl from 'url/';
import { resolveString } from './variables';

/*
 * The libraries Postman's sandbox ships, for `require(...)` and the `_` /
 * `CryptoJS` / `tv4` globals. Imported only by the sandbox page, so none of
 * this weight reaches the main app bundle.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

function xmlNodeToJson(el: Element): any {
  const attrs = Array.from(el.attributes);
  const children = Array.from(el.children);
  const text = Array.from(el.childNodes)
    .filter((n) => n.nodeType === 3 || n.nodeType === 4)
    .map((n) => n.nodeValue ?? '')
    .join('')
    .trim();
  if (!attrs.length && !children.length) return text;
  const out: Record<string, any> = {};
  if (attrs.length) out.$ = Object.fromEntries(attrs.map((a) => [a.name, a.value]));
  if (text) out._ = text;
  for (const child of children) {
    const value = xmlNodeToJson(child);
    if (!Object.prototype.hasOwnProperty.call(out, child.nodeName)) out[child.nodeName] = value;
    else if (Array.isArray(out[child.nodeName])) out[child.nodeName].push(value);
    else out[child.nodeName] = [out[child.nodeName], value];
  }
  return out;
}

export function xml2Json(xml: string): any {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const failure = doc.querySelector('parsererror');
  if (failure) throw new Error(`Invalid XML: ${failure.textContent?.trim().split('\n')[0]}`);
  return { [doc.documentElement.nodeName]: xmlNodeToJson(doc.documentElement) };
}

const xml2js = {
  parseString(xml: string, options: any, callback?: (err: Error | null, result?: any) => void) {
    const cb = typeof options === 'function' ? options : callback;
    let result: any;
    try {
      result = xml2Json(xml);
    } catch (err) {
      cb?.(err as Error);
      return;
    }
    cb?.(null, result);
  },
  parseStringPromise: async (xml: string) => xml2Json(xml),
};

export function validateSchema(schema: any, data: unknown): string | null {
  const ajv = new Ajv({ allErrors: true, strict: false, logger: false });
  addFormats(ajv);
  return ajv.validate(schema, data) ? null : ajv.errorsText(ajv.errors, { dataVar: 'data' });
}

/**
 * The one piece of Postman's SDK that scripts commonly reach for (it predates
 * `pm.variables.replaceIn`). Anything else in it fails with a clear message.
 */
const postmanCollection = new Proxy(
  {
    Property: {
      replaceSubstitutions: (text: unknown, variables: any) => {
        const sources = (Array.isArray(variables) ? variables : [variables]).map((v) => v?.toObject?.() ?? v);
        const merged = Object.assign({}, ...sources.reverse());
        return resolveString(String(text), lodash.mapValues(merged, String));
      },
    },
  } as Record<string, unknown>,
  {
    get: (target, name) => {
      if (typeof name === 'symbol' || name in target) return target[name as string];
      throw new Error(`postman-collection's ${name} is not available in ApiTab.`);
    },
  },
);

// Postman adds this for the older `responseBody.has('text')` style of test.
Object.defineProperty(String.prototype, 'has', {
  configurable: true,
  writable: true,
  value(this: string, text: string) {
    return this.includes(text);
  },
});

const LIBRARIES: Record<string, unknown> = {
  lodash,
  'crypto-js': CryptoJS,
  moment,
  uuid,
  chai,
  ajv: Ajv,
  'ajv-formats': addFormats,
  tv4,
  xml2js,
  cheerio,
  buffer: { Buffer },
  querystring,
  url: nodeUrl,
  'postman-collection': postmanCollection,
  'csv-parse': parseCsv,
  'csv-parse/sync': { parse: parseCsv },
  'csv-parse/lib/sync': parseCsv,
  atob: (s: string) => atob(s),
  btoa: (s: string) => btoa(s),
};

export function requireLibrary(name: string): unknown {
  if (Object.prototype.hasOwnProperty.call(LIBRARIES, name)) return LIBRARIES[name];
  throw new Error(`Cannot find module '${name}'. Available: ${Object.keys(LIBRARIES).join(', ')}`);
}

/** Marks the object chai's response assertions (`to.have.status`, `to.be.ok`, …) apply to. */
export const RESPONSE_MARK = Symbol('apitab-response');

const STATUS_WORDS: Record<string, [string, (code: number) => boolean]> = {
  info: ['1XX', (c) => c >= 100 && c < 200],
  success: ['2XX', (c) => c >= 200 && c < 300],
  redirection: ['3XX', (c) => c >= 300 && c < 400],
  clientError: ['4XX', (c) => c >= 400 && c < 500],
  serverError: ['5XX', (c) => c >= 500 && c < 600],
  error: ['4XX or 5XX', (c) => c >= 400 && c < 600],
  accepted: ['202', (c) => c === 202],
  badRequest: ['400', (c) => c === 400],
  unauthorized: ['401', (c) => c === 401],
  unauthorised: ['401', (c) => c === 401],
  forbidden: ['403', (c) => c === 403],
  notFound: ['404', (c) => c === 404],
  notAcceptable: ['406', (c) => c === 406],
  rateLimited: ['429', (c) => c === 429],
};

chai.use((c: any, utils: any) => {
  const { Assertion } = c;
  const responseOf = (a: any) => {
    const obj = utils.flag(a, 'object');
    if (!obj?.[RESPONSE_MARK]) throw new Error('This assertion only works on the response object.');
    return obj;
  };

  for (const [word, [label, matches]] of Object.entries(STATUS_WORDS)) {
    Assertion.addProperty(word, function (this: any) {
      const { code } = responseOf(this);
      this.assert(matches(code), `expected response code to be ${label} but found ${code}`, `expected response code to not be ${label} but found ${code}`);
    });
  }
  Assertion.overwriteProperty('ok', (original: () => void) =>
    function (this: any) {
      const obj = utils.flag(this, 'object');
      if (!obj?.[RESPONSE_MARK]) return original.call(this);
      this.assert(obj.code >= 200 && obj.code < 300, `expected response code to be 2XX but found ${obj.code}`, `expected response code to not be 2XX but found ${obj.code}`);
    },
  );
  Assertion.addProperty('json', function (this: any) {
    let valid = true;
    try {
      responseOf(this).json();
    } catch {
      valid = false;
    }
    this.assert(valid, 'expected response body to be valid JSON', 'expected response body not to be valid JSON');
  });
  Assertion.addProperty('withBody', function (this: any) {
    this.assert(responseOf(this).text().length > 0, 'expected response to have a body', 'expected response to have no body');
  });

  Assertion.addMethod('status', function (this: any, expected: number | string) {
    // Also accepts a bare number, which the pre-chai matcher allowed.
    const obj = utils.flag(this, 'object');
    const actual = obj?.[RESPONSE_MARK] ? (typeof expected === 'number' ? obj.code : obj.status) : obj;
    this.assert(actual === expected, `expected response to have status ${typeof expected === 'number' ? 'code' : 'reason'} #{exp} but got #{act}`, 'expected response to not have status #{exp}', expected, actual);
  });
  Assertion.addMethod('statusCode', function (this: any, expected: number) {
    const { code } = responseOf(this);
    this.assert(code === expected, 'expected response to have status code #{exp} but got #{act}', 'expected response to not have status code #{exp}', expected, code);
  });
  Assertion.addMethod('statusReason', function (this: any, expected: string) {
    const { status } = responseOf(this);
    this.assert(status === expected, 'expected response to have status reason #{exp} but got #{act}', 'expected response to not have status reason #{exp}', expected, status);
  });
  Assertion.addMethod('header', function (this: any, key: string, value?: string) {
    const headers = responseOf(this).headers;
    const actual = headers.get(key);
    if (value === undefined) {
      this.assert(actual !== undefined, `expected response to have header '${key}'`, `expected response to not have header '${key}'`);
    } else {
      this.assert(headers.has(key, value), `expected response header '${key}' to be #{exp} but got #{act}`, `expected response header '${key}' to not be #{exp}`, value, actual);
    }
  });
  Assertion.addMethod('body', function (this: any, expected?: unknown) {
    const response = responseOf(this);
    const text: string = response.text();
    if (expected === undefined) {
      this.assert(text.length > 0, 'expected response to have a body', 'expected response to have no body');
    } else if (expected instanceof RegExp) {
      this.assert(expected.test(text), `expected response body to match ${expected}`, `expected response body not to match ${expected}`);
    } else if (typeof expected === 'object') {
      this.assert(utils.eql(response.json(), expected), 'expected response body json to equal #{exp} but got #{act}', 'expected response body json to not equal #{exp}', expected, response.json());
    } else {
      this.assert(text === expected, 'expected response body to equal #{exp} but got #{act}', 'expected response body to not equal #{exp}', expected, text);
    }
  });
  Assertion.addMethod('jsonBody', function (this: any, pathOrBody?: unknown, value?: unknown) {
    const body = responseOf(this).json();
    if (pathOrBody === undefined) {
      this.assert(body !== null && typeof body === 'object', 'expected response body to be a json object', 'expected response body not to be a json object');
    } else if (typeof pathOrBody !== 'string') {
      this.assert(utils.eql(body, pathOrBody), 'expected response body json to equal #{exp} but got #{act}', 'expected response body json to not equal #{exp}', pathOrBody, body);
    } else if (arguments.length < 2) {
      this.assert(lodash.has(body, pathOrBody), `expected response body to contain property '${pathOrBody}'`, `expected response body to not contain property '${pathOrBody}'`);
    } else {
      const actual = lodash.get(body, pathOrBody);
      this.assert(utils.eql(actual, value), `expected response body json at '${pathOrBody}' to equal #{exp} but got #{act}`, `expected response body json at '${pathOrBody}' to not equal #{exp}`, value, actual);
    }
  });
  Assertion.addMethod('jsonSchema', function (this: any, schema: unknown) {
    const obj = utils.flag(this, 'object');
    const failure = validateSchema(schema, obj?.[RESPONSE_MARK] ? obj.json() : obj);
    this.assert(failure === null, `expected data to satisfy schema but found following errors: \n${failure}`, 'expected data to not satisfy schema');
  });
  Assertion.addChainableMethod(
    'responseTime',
    function (this: any, expected: number) {
      this.assert(responseOf(this).responseTime === expected, 'expected response time to be #{exp}', 'expected response time not to be #{exp}', expected);
    },
    function (this: any) {
      utils.flag(this, 'object', responseOf(this).responseTime);
    },
  );
});

export const { expect, assert } = chai as any;
export { chai, lodash, CryptoJS, tv4, moment, Buffer, cheerio };
