import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export async function readDefaultFile(filename: string): Promise<string | undefined> {
  try {
    return (await readFile(join(getAgentDir(), filename), "utf8")).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function saveDefaultFile(filename: string, value?: string): Promise<void> {
  const path = join(getAgentDir(), filename);
  if (value === undefined) return rm(path, { force: true });
  const temp = `${path}.${randomUUID()}`;
  try {
    await writeFile(temp, `${value}\n`, { mode: 0o600, flag: "wx" });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
