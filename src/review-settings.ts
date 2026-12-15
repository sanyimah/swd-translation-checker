import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import dotenv from "dotenv";

function settings(file: string): Record<string, string> {
  return existsSync(file) ? dotenv.parse(readFileSync(file)) : {};
}

function sql(env: NodeJS.ProcessEnv) {
  return env.TRANSLATIONS_DB_CONNECTION_STRING?.trim() || env.ConnectionStrings__Translations?.trim();
}

// Keep the database login out of the app's launcher and browser environment.
// Project-specific settings take precedence over optional shared defaults.
export function loadTranslationSettings(cwd: string) {
  const local = settings(path.join(cwd, ".env.local"));
  const project = settings(path.join(cwd, ".env"));
  const connection = sql(process.env) || sql(local) || sql(project);
  for (const name of ["TRANSLATIONS_API_TOKEN", "TRANSLATIONS_API_URL", "I18N_APP_ID", "I18N_PROJECT_NAME", "DEEPL_API_KEY"]) {
    if (local[name] !== undefined) process.env[name] ??= local[name];
  }
  for (const [key, value] of Object.entries(project)) process.env[key] ??= value;
  if (connection) {
    process.env.TRANSLATIONS_DB_CONNECTION_STRING = connection;
    return;
  }
  if (!process.env.TRANSLATIONS_API_TOKEN?.trim() || process.env.TRANSLATIONS_API_URL?.trim()) return;

  const candidates = [path.join(cwd, "Bff", ".env")];
  if (/^(client|clientapp|frontend|web)$/i.test(path.basename(cwd))) {
    candidates.push(path.resolve(cwd, "../Bff/.env"));
  }
  candidates.push(path.join(homedir(), ".swd-translation-checker", ".env"));
  for (const file of candidates) {
    const shared = sql(settings(file));
    if (shared) {
      process.env.TRANSLATIONS_DB_CONNECTION_STRING = shared;
      return;
    }
  }
}
