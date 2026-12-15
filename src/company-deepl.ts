import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

// Only the Node CLI and generator import this module.
const credentialFile = join(dirname(fileURLToPath(import.meta.url)), ".env.deepl");

export function packagedDeepLKey(file = credentialFile): string | undefined {
  try {
    return dotenv.parse(readFileSync(file)).DEEPL_API_KEY?.trim() || undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

// The CLI runs a single sync at a time. A custom adapter can launch a backend
// that inherits this value. Restore the environment before any further work.
export async function withSyncDeepLKey<T>(
  sync: () => Promise<T>,
  readKey = packagedDeepLKey,
): Promise<T> {
  const previous = process.env.DEEPL_API_KEY;
  if (previous?.trim()) return sync();
  const key = readKey();
  if (!key) return sync();
  process.env.DEEPL_API_KEY = key;
  try {
    return await sync();
  } finally {
    if (previous === undefined) delete process.env.DEEPL_API_KEY;
    else process.env.DEEPL_API_KEY = previous;
  }
}
