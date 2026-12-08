import { readDefaultFile, saveDefaultFile } from "./defaults.js";

export const FAST_ENV = "PI_CODEX_HOST_FAST";
const DEFAULT_FILE = "codex-fast-default";

export function parseFastSetting(value?: string): string | undefined {
  if (value === "on") return value;
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
  const date = new Date(value);
  if (!Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value) return value;
}

// A date is the first day Fast should be off (midnight UTC).
export const fastIsActive = (setting?: string) =>
  setting === "on" || (setting !== undefined && Date.now() < Date.parse(setting));

export async function readFastDefault() {
  return parseFastSetting(await readDefaultFile(DEFAULT_FILE));
}

export async function saveFastDefault(setting?: string) {
  return saveDefaultFile(DEFAULT_FILE, setting || undefined);
}
