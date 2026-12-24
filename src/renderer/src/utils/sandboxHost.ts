import {
  SANDBOX_ALIVE,
  SANDBOX_HTTP,
  SANDBOX_HTTP_RESULT,
  SANDBOX_READY,
  SANDBOX_RESULT,
  SANDBOX_RUN,
} from '@/services/sandboxProtocol';
import { uuid } from './id';
import { runUserScript } from './scriptSandbox';
import type { SendRequestResult } from '@/types';

const HEARTBEAT_MS = 1000;

/** Wires the sandbox page's postMessage channel to the script engine. */
export function startSandbox(): void {
  const calls = new Map<string, (result: SendRequestResult) => void>();
  const post = (message: unknown) => window.parent.postMessage(message, '*');

  window.addEventListener('message', (e: MessageEvent) => {
    if (e.source !== window.parent) return;
    const data = e.data;
    if (data?.type === SANDBOX_HTTP_RESULT) {
      calls.get(data.callId)?.(data.result);
      calls.delete(data.callId);
      return;
    }
    if (data?.type !== SANDBOX_RUN) return;

    const heartbeat = setInterval(() => post({ type: SANDBOX_ALIVE, id: data.id }), HEARTBEAT_MS);
    void runUserScript(data.code, data.context, (request) => {
      const callId = uuid();
      return new Promise<SendRequestResult>((resolve) => {
        calls.set(callId, resolve);
        post({ type: SANDBOX_HTTP, id: data.id, callId, request });
      });
    }).then((result) => {
      clearInterval(heartbeat);
      post({ type: SANDBOX_RESULT, id: data.id, result });
    });
  });

  post({ type: SANDBOX_READY });
}
