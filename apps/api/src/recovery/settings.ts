import { config } from '../config.js';

export type FenceSettings = { mode: 'off' | 'enforce'; stateFile: string; heartbeatSeconds: number };

let override: Partial<FenceSettings> | null = null;

/** The effective fence settings (config, optionally overridden by tests through `__setFenceSettingsForTests`). */
export function fenceSettings(): FenceSettings {
  return {
    mode: config.RECOVERY_FENCE_MODE,
    stateFile: config.RECOVERY_STATE_FILE,
    heartbeatSeconds: config.RECOVERY_HEARTBEAT_SECONDS,
    ...(override ?? {}),
  };
}

/** Test seam: config is parsed once at import, so tests inject the mode / ledger path here. `null` restores the configuration. */
export function __setFenceSettingsForTests(o: Partial<FenceSettings> | null): void {
  override = o;
}
