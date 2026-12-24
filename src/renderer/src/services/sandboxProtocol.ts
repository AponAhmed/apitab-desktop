import type { ScriptContext, ScriptRequest, ScriptRun, SendRequestResult } from '@/types';

export const SANDBOX_READY = 'apitab:sandbox-ready' as const;
export const SANDBOX_RUN = 'apitab:sandbox-run' as const;
export const SANDBOX_RESULT = 'apitab:sandbox-result' as const;
export const SANDBOX_ALIVE = 'apitab:sandbox-alive' as const;
export const SANDBOX_HTTP = 'apitab:sandbox-http' as const;
export const SANDBOX_HTTP_RESULT = 'apitab:sandbox-http-result' as const;

export interface SandboxReadyMessage {
  type: typeof SANDBOX_READY;
}

export interface SandboxRunMessage {
  type: typeof SANDBOX_RUN;
  id: string;
  code: string;
  context: ScriptContext;
}

export interface SandboxResultMessage {
  type: typeof SANDBOX_RESULT;
  id: string;
  result: ScriptRun;
}

/** Heartbeat while a script waits on timers/requests — its absence is what identifies a stuck loop. */
export interface SandboxAliveMessage {
  type: typeof SANDBOX_ALIVE;
  id: string;
}

/** `sendRequest(...)`: the sandbox has no network access of its own, so the app performs it. */
export interface SandboxHttpMessage {
  type: typeof SANDBOX_HTTP;
  id: string;
  callId: string;
  request: ScriptRequest;
}

export interface SandboxHttpResultMessage {
  type: typeof SANDBOX_HTTP_RESULT;
  callId: string;
  result: SendRequestResult;
}
