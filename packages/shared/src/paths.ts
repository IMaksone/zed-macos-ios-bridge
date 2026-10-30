import { homedir } from "node:os";
import { join } from "node:path";

/** Root dir for all zed-opencode-remote runtime state. */
export function stateDir(): string {
  const override = process.env["ZOR_STATE_DIR"];
  if (override && override.trim()) return override;
  return join(homedir(), ".zed-opencode-remote");
}

export function defaultSocketPath(): string {
  const override = process.env["ZOR_SOCK"];
  if (override && override.trim()) return override;
  return join(stateDir(), "daemon.sock");
}

export function defaultLogDir(): string {
  const override = process.env["ZOR_LOG_DIR"];
  if (override && override.trim()) return override;
  return join(stateDir(), "logs");
}
