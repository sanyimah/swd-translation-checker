import { createRequire } from "node:module";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { readTranslationCatalog, type TranslationCatalog } from "./catalog.js";
import { generateTranslationFiles } from "./generator.js";
import type { ResolvedConfig } from "./types.js";

const require = createRequire(import.meta.url);

async function localStore(file: string) {
  await mkdir(path.dirname(file), { recursive: true });
  const init = require("sql.js");
  const SQL = await init();
  const bytes = await readFile(file).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  const db = new SQL.Database(bytes);
  db.run("CREATE TABLE IF NOT EXISTS swd_catalogs (app TEXT PRIMARY KEY, catalog TEXT NOT NULL)");
  return {
    load(app: string): TranslationCatalog {
      const data = db.exec("SELECT catalog FROM swd_catalogs WHERE app = ?", [app]);
      return JSON.parse(data[0]?.values[0][0] ?? "{}");
    },
    async save(app: string, catalog: TranslationCatalog) {
      db.run("INSERT OR REPLACE INTO swd_catalogs VALUES (?, ?)", [app, JSON.stringify(catalog)]);
      const tmp = file + "." + process.pid + ".tmp";
      await writeFile(tmp, db.export());
      await rename(tmp, file);
    },
    close() { db.close(); },
  };
}

export async function prepareAutomaticCatalog(cwd: string, cfg: ResolvedConfig, keys: string[]) {
  const app = cfg.appId ?? cfg.projectName ?? "local";
  const connection = process.env.TRANSLATIONS_DB_CONNECTION_STRING?.trim();
  const store = await localStore(path.resolve(cwd, connection?.slice(5) || path.join(cfg.translationsDir, ".swd.sqlite")));
  try {
    const confirmed = await store.load(app);
    await generateTranslationFiles(keys, cwd, cfg.translationsDir, {
      automatic: true,
      confirmed,
      checkGrammar: async () => ({ matches: [] }),
    }, cfg.runtimeCatalog);
    const catalog = await readTranslationCatalog(cwd, cfg.translationsDir);
    for (const [locale, entries] of Object.entries(catalog)) {
      confirmed[locale] = { ...confirmed[locale], ...entries };
    }
    await store.save(app, confirmed);
  } finally {
    await store.close();
  }
}
