import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const FAST_ENV = "PI_CODEX_HOST_FAST";
const defaultPath = () => join(getAgentDir(), "codex-fast-default");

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
  try {
    return parseFastSetting((await readFile(defaultPath(), "utf8")).trim());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function saveFastDefault(setting?: string) {
  const path = defaultPath();
  if (!setting) return rm(path, { force: true });
  const temp = `${path}.${randomUUID()}`;
  try {
    await writeFile(temp, `${setting}\n`, { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
