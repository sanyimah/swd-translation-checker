import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import initSqlJs from "sql.js";

const require = createRequire(import.meta.url);
const wasmPath = path.join(path.dirname(require.resolve("sql.js")), "sql-wasm.wasm");

function firstRow(db, query, values = []) {
  const statement = db.prepare(query);
  try {
    statement.bind(values);
    return statement.step() ? statement.getAsObject() : undefined;
  } finally {
    statement.free();
  }
}

function rows(db, query, values = []) {
  const statement = db.prepare(query);
  const result = [];
  try {
    statement.bind(values);
    while (statement.step()) result.push(statement.getAsObject());
    return result;
  } finally {
    statement.free();
  }
}

function persist(db, filePath) {
  const temporaryPath = `${filePath}.tmp`;
  writeFileSync(temporaryPath, Buffer.from(db.export()));
  renameSync(temporaryPath, filePath);
}

export async function openTranslationStore(filePath) {
  const absolutePath = path.resolve(filePath);
  mkdirSync(path.dirname(absolutePath), { recursive: true });

  const SQL = await initSqlJs({ locateFile: () => wasmPath });
  const db = existsSync(absolutePath)
    ? new SQL.Database(readFileSync(absolutePath))
    : new SQL.Database();

  db.run("PRAGMA foreign_keys = ON");
  db.run(`
    CREATE TABLE IF NOT EXISTS strings (
      id INTEGER PRIMARY KEY,
      source_text TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS translations (
      id INTEGER PRIMARY KEY,
      string_id INTEGER NOT NULL REFERENCES strings(id),
      locale TEXT NOT NULL,
      value TEXT NOT NULL,
      UNIQUE (string_id, locale, value)
    );
    CREATE TABLE IF NOT EXISTS app_strings (
      app_id TEXT NOT NULL,
      string_id INTEGER NOT NULL REFERENCES strings(id),
      PRIMARY KEY (app_id, string_id)
    );
    CREATE TABLE IF NOT EXISTS app_translations (
      app_id TEXT NOT NULL,
      string_id INTEGER NOT NULL,
      locale TEXT NOT NULL,
      translation_id INTEGER NOT NULL REFERENCES translations(id),
      PRIMARY KEY (app_id, string_id, locale),
      FOREIGN KEY (app_id, string_id) REFERENCES app_strings(app_id, string_id)
    );
    CREATE TABLE IF NOT EXISTS translation_drafts (
      app_id TEXT NOT NULL,
      string_id INTEGER NOT NULL,
      locale TEXT NOT NULL,
      value TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      reviewed_at TEXT,
      PRIMARY KEY (app_id, string_id, locale),
      FOREIGN KEY (app_id, string_id) REFERENCES app_strings(app_id, string_id)
    );
  `);
  const appStringColumns = rows(db, "PRAGMA table_info(app_strings)").map((column) => column.name);
  if (!appStringColumns.includes("status")) {
    db.run("ALTER TABLE app_strings ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
  }
  if (!appStringColumns.includes("last_seen_at")) {
    db.run("ALTER TABLE app_strings ADD COLUMN last_seen_at TEXT");
  }
  if (!appStringColumns.includes("archived_at")) {
    db.run("ALTER TABLE app_strings ADD COLUMN archived_at TEXT");
  }

  function associateTranslation(appId, stringId, locale, value) {
    db.run(
      `INSERT INTO translations (string_id, locale, value)
       VALUES (?, ?, ?)
       ON CONFLICT (string_id, locale, value) DO NOTHING`,
      [stringId, locale, value],
    );
    const translation = firstRow(
      db,
      "SELECT id FROM translations WHERE string_id = ? AND locale = ? AND value = ?",
      [stringId, locale, value],
    );
    db.run(
      `INSERT INTO app_translations (app_id, string_id, locale, translation_id)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (app_id, string_id, locale)
       DO UPDATE SET translation_id = excluded.translation_id`,
      [appId, stringId, locale, translation.id],
    );
    return translation.id;
  }

  function addTranslation(appId, { key, value, locale = "en" }) {
    db.run("BEGIN IMMEDIATE");
    let transactionOpen = true;
    try {
      db.run(
        "INSERT INTO strings (source_text) VALUES (?) ON CONFLICT (source_text) DO NOTHING",
        [key],
      );
      const string = firstRow(db, "SELECT id FROM strings WHERE source_text = ?", [key]);
      db.run(
        `INSERT INTO app_strings (app_id, string_id, status, last_seen_at, archived_at)
         VALUES (?, ?, 'active', datetime('now'), NULL)
         ON CONFLICT (app_id, string_id)
         DO UPDATE SET status = 'active', last_seen_at = datetime('now'), archived_at = NULL`,
        [appId, string.id],
      );
      const associated = firstRow(
        db,
        "SELECT translation_id FROM app_translations WHERE app_id = ? AND string_id = ? AND locale = ?",
        [appId, string.id, locale],
      );
      if (associated) {
        db.run("COMMIT");
        transactionOpen = false;
        persist(db, absolutePath);
        return { status: "duplicate" };
      }

      const translationId = associateTranslation(appId, string.id, locale, value);
      db.run("COMMIT");
      transactionOpen = false;
      persist(db, absolutePath);
      return {
        status: "registered",
        stringId: string.id,
        translationId,
      };
    } catch (error) {
      if (transactionOpen) db.run("ROLLBACK");
      throw error;
    }
  }

  function syncSourceKeys(appId, keys) {
    if (!Array.isArray(keys) || keys.some((key) => typeof key !== "string" || !key.trim())) {
      throw new Error("Source keys must be a list of non-empty strings.");
    }
    if (!keys.length) throw new Error("Refusing to archive keys from an empty source scan.");

    const activeKeys = [...new Set(keys)];
    const now = new Date().toISOString();
    db.run("BEGIN IMMEDIATE");
    let transactionOpen = true;
    let archived = [];
    try {
      const previous = rows(
        db,
        `SELECT strings.source_text
         FROM app_strings
         JOIN strings ON strings.id = app_strings.string_id
         WHERE app_strings.app_id = ? AND app_strings.status = 'active'`,
        [appId],
      ).map((row) => row.source_text);
      const activeSet = new Set(activeKeys);
      archived = previous.filter((key) => !activeSet.has(key));
      for (const key of activeKeys) {
        db.run(
          "INSERT INTO strings (source_text) VALUES (?) ON CONFLICT (source_text) DO NOTHING",
          [key],
        );
        const string = firstRow(db, "SELECT id FROM strings WHERE source_text = ?", [key]);
        db.run(
          `INSERT INTO app_strings (app_id, string_id, status, last_seen_at, archived_at)
           VALUES (?, ?, 'active', ?, NULL)
           ON CONFLICT (app_id, string_id)
           DO UPDATE SET status = 'active', last_seen_at = excluded.last_seen_at, archived_at = NULL`,
          [appId, string.id, now],
        );
        const english = firstRow(
          db,
          "SELECT translation_id FROM app_translations WHERE app_id = ? AND string_id = ? AND locale = 'en'",
          [appId, string.id],
        );
        if (!english) associateTranslation(appId, string.id, "en", key);
      }

      const placeholders = activeKeys.map(() => "?").join(", ");
      db.run(
        `UPDATE app_strings
         SET status = 'archived', archived_at = ?
         WHERE app_id = ? AND status = 'active'
           AND string_id IN (
             SELECT id FROM strings WHERE source_text NOT IN (${placeholders})
           )`,
        [now, appId, ...activeKeys],
      );
      db.run("COMMIT");
      transactionOpen = false;
    } catch (error) {
      if (transactionOpen) db.run("ROLLBACK");
      throw error;
    }
    persist(db, absolutePath);
    return { active: activeKeys.length, archived };
  }

  function createDraft(appId, { key, value, locale }) {
    db.run(
      `INSERT INTO strings (source_text) VALUES (?) ON CONFLICT (source_text) DO NOTHING`,
      [key],
    );
    const string = firstRow(db, "SELECT id FROM strings WHERE source_text = ?", [key]);
    const appString = firstRow(
      db,
      "SELECT status FROM app_strings WHERE app_id = ? AND string_id = ?",
      [appId, string.id],
    );
    if (!appString || appString.status !== "active") {
      throw new Error(`Cannot draft a translation for inactive source key "${key}".`);
    }
    db.run(
      `INSERT INTO translation_drafts (app_id, string_id, locale, value, status, created_at, reviewed_at)
       VALUES (?, ?, ?, ?, 'pending', datetime('now'), NULL)
       ON CONFLICT (app_id, string_id, locale)
       DO UPDATE SET value = excluded.value, status = 'pending',
         created_at = excluded.created_at, reviewed_at = NULL`,
      [appId, string.id, locale, value],
    );
    persist(db, absolutePath);
  }

  function getReviewQueue(appId) {
    const keys = rows(
      db,
      `SELECT strings.source_text AS key, app_strings.status
       FROM app_strings
       JOIN strings ON strings.id = app_strings.string_id
       WHERE app_strings.app_id = ?
       ORDER BY strings.source_text`,
      [appId],
    );
    return keys.map((entry) => {
      const string = firstRow(db, "SELECT id FROM strings WHERE source_text = ?", [entry.key]);
      return {
        ...entry,
        approved: rows(
          db,
          `SELECT translations.locale, translations.value
           FROM app_translations
           JOIN translations ON translations.id = app_translations.translation_id
           WHERE app_translations.app_id = ? AND app_translations.string_id = ?
           ORDER BY translations.locale`,
          [appId, string.id],
        ),
        drafts: rows(
          db,
          `SELECT translation_drafts.locale, translation_drafts.value,
                  translation_drafts.status, translation_drafts.created_at
           FROM translation_drafts
           WHERE translation_drafts.app_id = ? AND translation_drafts.string_id = ?
           ORDER BY translation_drafts.locale`,
          [appId, string.id],
        ),
      };
    });
  }

  function reviewDraft(appId, { key, locale, action, value }) {
    if (!["approve", "reject"].includes(action)) {
      throw new Error("Draft action must be approve or reject.");
    }
    if (value !== undefined && (typeof value !== "string" || !value.trim())) {
      throw new Error("Reviewed translation must be a non-empty string.");
    }
    db.run("BEGIN IMMEDIATE");
    let transactionOpen = true;
    try {
      const draft = firstRow(
        db,
        `SELECT strings.id AS string_id, translation_drafts.value
         FROM translation_drafts
         JOIN strings ON strings.id = translation_drafts.string_id
         JOIN app_strings ON app_strings.app_id = translation_drafts.app_id
          AND app_strings.string_id = translation_drafts.string_id
         WHERE translation_drafts.app_id = ? AND strings.source_text = ?
           AND translation_drafts.locale = ? AND translation_drafts.status = 'pending'
           AND app_strings.status = 'active'`,
        [appId, key, locale],
      );
      if (!draft) throw new Error("Pending translation draft not found.");
      const reviewedValue = value ?? draft.value;
      if (action === "approve") {
        associateTranslation(appId, draft.string_id, locale, reviewedValue);
      }
      db.run(
        `UPDATE translation_drafts
         SET value = ?, status = ?, reviewed_at = datetime('now')
         WHERE app_id = ? AND string_id = ? AND locale = ?`,
        [
          action === "approve" ? reviewedValue : draft.value,
          action === "approve" ? "approved" : "rejected",
          appId,
          draft.string_id,
          locale,
        ],
      );
      db.run("COMMIT");
      transactionOpen = false;
    } catch (error) {
      if (transactionOpen) db.run("ROLLBACK");
      throw error;
    }
    persist(db, absolutePath);
  }

  function getAppTranslations(appId) {
    const statement = db.prepare(`
      SELECT strings.source_text, translations.locale, translations.value
      FROM app_translations
      JOIN strings ON strings.id = app_translations.string_id
      JOIN translations ON translations.id = app_translations.translation_id
      JOIN app_strings ON app_strings.app_id = app_translations.app_id
        AND app_strings.string_id = app_translations.string_id
      WHERE app_translations.app_id = ? AND app_strings.status = 'active'
      ORDER BY translations.locale, strings.source_text
    `);
    const result = {};
    try {
      statement.bind([appId]);
      while (statement.step()) {
        const row = statement.getAsObject();
        result[row.locale] ??= {};
        result[row.locale][row.source_text] = row.value;
      }
    } finally {
      statement.free();
    }
    return result;
  }

  function counts() {
    const row = firstRow(
      db,
      `SELECT
        (SELECT COUNT(*) FROM strings) AS strings,
        (SELECT COUNT(*) FROM translations) AS translations,
        (SELECT COUNT(*) FROM app_strings) AS appStrings,
        (SELECT COUNT(*) FROM app_translations) AS appTranslations`,
    );
    return row;
  }

  function close() {
    db.close();
  }

  return {
    addTranslation,
    syncSourceKeys,
    createDraft,
    getReviewQueue,
    reviewDraft,
    getAppTranslations,
    counts,
    close,
  };
}
