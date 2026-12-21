export interface EnvVariable {
  id: string;
  key: string;
  value: string;
  enabled: boolean;
  /**
   * Opt-in flag: include this variable (with its value) when exporting or
   * sharing the collection it's used with. Defaults to false/unset — a
   * variable is never bundled into an export unless the user explicitly
   * marks it shareable, since values often hold secrets (tokens, keys).
   */
  shared?: boolean;
  /**
   * The team this variable was shared to, pinned the first time `shared`
   * was set and never re-derived afterward — independent of whichever team
   * later becomes active on this device. Without this pin, syncService used
   * to infer the target team from the device's currently-active workspace,
   * so switching workspaces (an everyday sidebar action) silently moved a
   * shared variable to the new team and deleted it from the old one,
   * vanishing from every other member's list with no explicit unshare.
   * Cleared when the variable is unshared, so a future re-share starts fresh.
   */
  sharedTeamId?: string;
  /** Free-text note — not sent anywhere, purely documentation for the row. */
  description?: string;
}

/**
 * A named set of variables, e.g. Development / Staging / Production.
 * Environments are always local-only — they typically hold secrets
 * (tokens, API keys) and are never synced to the team server. Individual
 * variables can still be opted into collection exports via `shared`.
 */
export interface Environment {
  id: string;
  name: string;
  variables: EnvVariable[];
  createdAt: number;
  updatedAt: number;
}
