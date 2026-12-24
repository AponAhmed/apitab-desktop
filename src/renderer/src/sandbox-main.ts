import { startSandbox } from '@/utils/sandboxHost';

/*
 * Hidden iframe page (see scriptRunner.ts) that's allowed to run
 * `new Function(...)` even though the main renderer forbids it via CSP. It
 * talks to the app only through postMessage — no access to Node, Electron, or
 * window.api.
 */
startSandbox();
