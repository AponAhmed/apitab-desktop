import { splitUrl } from './query';
import type { PreparedHeader, RequestOp, ScriptRequest } from '@/types';

const sameKey = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return value;
  }
}

const encodePart = (value: string) =>
  encodeURIComponent(value).replace(/%7B%7B/gi, '{{').replace(/%7D%7D/gi, '}}');

function pairKey(pair: string): string {
  const eq = pair.indexOf('=');
  return safeDecode(eq === -1 ? pair : pair.slice(0, eq));
}

export function parseQuery(url: string): PreparedHeader[] {
  return splitUrl(url)
    .query.split('&')
    .filter(Boolean)
    .map((pair) => {
      const eq = pair.indexOf('=');
      return { key: pairKey(pair), value: eq === -1 ? '' : safeDecode(pair.slice(eq + 1)) };
    });
}

/** Edits only the pair being changed, leaving every other pair's original encoding untouched. */
function editQuery(url: string, op: 'queryAdd' | 'queryUpsert' | 'queryRemove', key: string, value = ''): string {
  const { base, query, hash } = splitUrl(url);
  const pairs = query.split('&').filter(Boolean);
  const added = `${encodePart(key)}=${encodePart(value)}`;
  let next: string[];
  if (op === 'queryAdd') {
    next = [...pairs, added];
  } else {
    const at = pairs.findIndex((p) => pairKey(p) === key);
    next = pairs.filter((p, i) => pairKey(p) !== key || (op === 'queryUpsert' && i === at));
    if (op === 'queryUpsert') {
      const kept = next.findIndex((p) => pairKey(p) === key);
      if (kept === -1) next.push(added);
      else next[kept] = added;
    }
  }
  return `${base}${next.length ? `?${next.join('&')}` : ''}${hash ? `#${hash}` : ''}`;
}

/** Replays script-made changes onto a request. `resolve` substitutes `{{variables}}` in the new values. */
export function applyRequestOps<T extends ScriptRequest>(
  request: T,
  ops: RequestOp[],
  resolve: (value: string) => string = (v) => v,
): T {
  const next = { ...request, headers: [...request.headers] };
  for (const o of ops) {
    switch (o.op) {
      case 'method':
        next.method = resolve(o.value).toUpperCase();
        break;
      case 'url':
        next.url = resolve(o.value);
        break;
      case 'queryAdd':
      case 'queryUpsert':
        next.url = editQuery(next.url, o.op, resolve(o.key), resolve(o.value));
        break;
      case 'queryRemove':
        next.url = editQuery(next.url, o.op, resolve(o.key));
        break;
      case 'headerAdd':
        next.headers.push({ key: resolve(o.key), value: resolve(o.value) });
        break;
      case 'headerUpsert': {
        const key = resolve(o.key);
        const at = next.headers.findIndex((h) => sameKey(h.key, key));
        const header = { key, value: resolve(o.value) };
        if (at === -1) next.headers.push(header);
        else next.headers = next.headers.map((h, i) => (i === at ? header : h)).filter((h, i) => i === at || !sameKey(h.key, key));
        break;
      }
      case 'headerRemove':
        next.headers = next.headers.filter((h) => !sameKey(h.key, resolve(o.key)));
        break;
      case 'body':
        next.bodyType = o.bodyType;
        next.body = o.body === null ? null : resolve(o.body);
        next.formData = o.formData?.map((f) => ({ ...f, key: resolve(f.key), value: resolve(f.value) }));
        if (o.contentType && !next.headers.some((h) => sameKey(h.key, 'content-type'))) {
          next.headers.push({ key: 'Content-Type', value: o.contentType });
        }
        break;
    }
  }
  return next;
}
