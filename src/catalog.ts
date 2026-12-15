import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

export type TranslationCatalog = Record<string, Record<string, string>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseTranslationCatalog(body: unknown): TranslationCatalog {
  if (!isRecord(body)) {
    throw new Error("GET response must be an object of locale dictionaries.");
  }
  const catalog: TranslationCatalog = {};
  for (const [locale, dictionary] of Object.entries(body)) {
    if (!/^[a-zA-Z0-9-]+$/.test(locale) || !isRecord(dictionary)) continue;
    const values: Record<string, string> = {};
    for (const [key, value] of Object.entries(dictionary)) {
      if (value !== null && typeof value !== "string") {
        throw new Error(`Values in the "${locale}" dictionary must be strings or null.`);
      }
      if (typeof value === "string") values[key] = value;
    }
    catalog[locale] = values;
  }
  return catalog;
}

export async function readTranslationCatalog(
  cwd: string,
  translationsDir: string,
): Promise<TranslationCatalog> {
  const directory = path.resolve(cwd, translationsDir);
  let files: string[];
  try {
    files = await readdir(directory);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return {};
    }
    throw error;
  }

  const catalog: TranslationCatalog = {};
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const locale = file.slice(0, -5);
    if (!/^[a-zA-Z0-9-]+$/.test(locale)) continue;
    const parsed: unknown = JSON.parse(await readFile(path.join(directory, file), "utf8"));
    if (!isRecord(parsed)) {
      throw new Error(`Translation file ${path.join(translationsDir, file)} must contain an object.`);
    }
    const dictionary: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== "string") {
        throw new Error(`Translation file ${path.join(translationsDir, file)} must contain only string values.`);
      }
      dictionary[key] = value;
    }
    catalog[locale] = dictionary;
  }
  return catalog;
}

export async function mergeTranslationCatalog(
  cwd: string,
  translationsDir: string,
  remoteCatalog: TranslationCatalog,
): Promise<void> {
  const directory = path.resolve(cwd, translationsDir);
  await mkdir(directory, { recursive: true });
  const localCatalog = await readTranslationCatalog(cwd, translationsDir);
  for (const [locale, remoteDictionary] of Object.entries(remoteCatalog)) {
    const merged = { ...(localCatalog[locale] ?? {}), ...remoteDictionary };
    await writeFile(
      path.join(directory, `${locale}.json`),
      `${JSON.stringify(merged, null, 2)}\n`,
      "utf8",
    );
  }
}

export async function replaceTranslationCatalog(
  cwd: string,
  translationsDir: string,
  approvedCatalog: TranslationCatalog,
): Promise<void> {
  const directory = path.resolve(cwd, translationsDir);
  await mkdir(directory, { recursive: true });
  const existing = await readTranslationCatalog(cwd, translationsDir);
  const locales = new Set(["en", ...Object.keys(existing), ...Object.keys(approvedCatalog)]);
  for (const locale of locales) {
    const values = approvedCatalog[locale] ?? {};
    const sorted = Object.fromEntries(
      Object.entries(values).sort(([a], [b]) => a.localeCompare(b)),
    );
    await writeFile(
      path.join(directory, `${locale}.json`),
      `${JSON.stringify(sorted, null, 2)}\n`,
      "utf8",
    );
  }
}
