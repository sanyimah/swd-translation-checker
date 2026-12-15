import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { TranslationCatalog } from "./catalog.js";
import { LOCALES, translateDeepLBatch } from "./generator.js";
import { openReviewConnection } from "./review-connection.js";
import { readReviews, resolveApplication, saveDrafts, submitSources } from "./review-sql.js";
import type { SourceLocation } from "./types.js";

type Review = { key: string; locale: string; status: string; value: string | null };
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

async function applicationDigest(appId: string) {
  const supplied = process.env.TRANSLATIONS_API_TOKEN?.trim();
  if (supplied) return hash(supplied);
  // Keep the auto-registration credential out of the project and the Vite server.
  const directory = path.join(homedir(), ".swd-translation-checker");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, hash(appId) + ".token");
  try {
    await writeFile(file, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const token = (await readFile(file, "utf8")).trim();
  if (!token) throw new Error("Missing local ReviewDesk credential. Supply TRANSLATIONS_API_TOKEN.");
  return hash(token);
}

export async function syncReviewDesk(
  connection: string, appId: string, projectName: string, keys: string[],
  locations: Record<string, SourceLocation[]>, complete: boolean,
): Promise<TranslationCatalog> {
  if (!keys.length || keys.some(key => !key.trim() || key.length > 2000)) {
    throw new Error("ReviewDesk requires nonempty source keys of up to 2000 characters.");
  }
  const db = await openReviewConnection(connection);
  try {
    const supplied = process.env.TRANSLATIONS_API_TOKEN?.trim();
    if (!supplied && (!appId.trim() || appId.length > 200)) {
      throw new Error("ReviewDesk requires a stable app ID of up to 200 characters.");
    }
    const digest = await applicationDigest(appId);
    if (supplied) {
      const matches = await db.query<{ appId: string }>(resolveApplication, { digest });
      if (matches.length !== 1) {
        throw new Error("ReviewDesk could not match TRANSLATIONS_API_TOKEN to one registered application. Check the database and current app token.");
      }
      if (process.env.I18N_APP_ID?.trim() && process.env.I18N_APP_ID.trim() !== matches[0].appId) {
        throw new Error("ReviewDesk token belongs to a different I18N_APP_ID. No sources were changed.");
      }
      appId = matches[0].appId;
    }
    const identity = { appId, digest };
    await db.query(submitSources, {
      ...identity, autoRegister: supplied ? "0" : "1", name: projectName.slice(0, 120) || appId.slice(0, 120),
      snapshot: JSON.stringify(keys.map(key => ({ key, locations: locations[key] ?? [] }))),
      now: new Date().toISOString(), complete: complete ? "1" : "0",
    });
    console.log(`Submitted ${keys.length} source key(s) to ReviewDesk for ${appId}. See English sources.`);

    const reviews = await db.query<Review>(readReviews, { ...identity, now: new Date().toISOString() });
    const catalog: TranslationCatalog = Object.create(null);
    const linked = new Map<string, Set<string>>();
    for (const { locale, key, status, value } of reviews) {
      if (!/^[a-zA-Z0-9-]+$/.test(locale)) throw new Error("Invalid ReviewDesk locale.");
      if (!linked.has(locale)) linked.set(locale, new Set());
      linked.get(locale)!.add(key);
      if (status === "approved" && typeof value === "string") {
        (catalog[locale] ??= Object.create(null))[key] = value;
      }
    }

    // No SQL transaction is held while contacting DeepL. Never re-submit a
    // rejected draft or treat an old local translation as an approval.
    let created = 0;
    const drafts: { key: string; locale: string; value: string }[] = [];
    const flush = async () => {
      if (!drafts.length) return;
      const [result] = await db.query<{ created: number }>(saveDrafts, {
        ...identity, drafts: JSON.stringify(drafts),
      });
      created += result.created;
      drafts.length = 0;
    };
    locales: for (const { file: locale, target } of LOCALES) {
      const missing = keys.filter(key => !linked.get(locale)?.has(key));
      for (let i = 0; i < missing.length;) {
        let batch = missing.slice(i, i + 50);
        while (Buffer.byteLength(JSON.stringify(batch)) > 120000) batch = batch.slice(0, Math.ceil(batch.length / 2));
        i += batch.length;
        let values: string[];
        try {
          values = await translateDeepLBatch(batch, target);
        } catch (error) {
          console.warn(`ReviewDesk sources saved. Draft generation paused: ${(error as Error).message}`);
          break locales;
        }
        drafts.push(...batch.map((key, index) => ({ key, locale, value: values[index] })));
        if (drafts.length >= 250) await flush();
      }
    }
    await flush();
    console.log(`Created ${created} pending ReviewDesk draft(s). Loaded approved translations for ${appId}.`);
    return catalog;
  } finally {
    await db.close();
  }
}
