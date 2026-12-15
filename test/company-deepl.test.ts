import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { packagedDeepLKey, withSyncDeepLKey } from "../src/company-deepl.js";

afterEach(() => { vi.unstubAllEnvs(); });

it("reads the internal credential only when present", async () => {
  const dir = await mkdtemp(join(tmpdir(), "internal-key-"));
  try {
    const file = join(dir, ".env.deepl");
    expect(packagedDeepLKey(file)).toBeUndefined();
    await writeFile(file, "DEEPL_API_KEY=fixture:fx\n");
    expect(packagedDeepLKey(file)).toBe("fixture:fx");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("respects the developer's key without reading a bundled fallback", async () => {
  vi.stubEnv("DEEPL_API_KEY", "override");
  const read = vi.fn(() => "fixture");
  const result = await withSyncDeepLKey(async () => process.env.DEEPL_API_KEY, read);
  expect(result).toBe("override");
  expect(read).not.toHaveBeenCalled();
});

it("restores the environment even when a custom sync fails", async () => {
  vi.stubEnv("DEEPL_API_KEY", undefined);
  await expect(withSyncDeepLKey(async () => {
    expect(process.env.DEEPL_API_KEY).toBe("fixture");
    throw new Error("sync failed");
  }, () => "fixture")).rejects.toThrow("sync failed");
  expect(process.env.DEEPL_API_KEY).toBeUndefined();
});
