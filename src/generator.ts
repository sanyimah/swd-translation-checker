import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import translate from "translate";
import { packagedDeepLKey } from "./company-deepl.js";
import type { TranslationCatalog } from "./catalog.js";

type TranslateFn = typeof translate & {
  engine?: string;
  key?: string;
  url?: string;
};

class TranslationQuotaExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranslationQuotaExceededError";
  }
}

function replaceAllText(
  text: string,
  corrections: { offset: number; length: number; change: string }[],
): string {
  let result = text;
  for (const correction of [...corrections].sort((a, b) => b.offset - a.offset)) {
    result =
      result.slice(0, correction.offset) +
      correction.change +
      result.slice(correction.offset + correction.length);
  }
  return result;
}

export const LOCALES = [
  { file: "fr", target: "fr", grammar: "fr" },
  { file: "zh", target: "zh", grammar: "zh-CN" },
  { file: "es", target: "es", grammar: "es" },
  { file: "de", target: "de", grammar: "de-DE" },
  { file: "it", target: "it", grammar: "it" },
  { file: "pt", target: "pt", grammar: "pt-PT" },
] as const;

const ENGLISH_GRAMMAR_LANGUAGE = "en-GB";

function isAbbreviation(text: string): boolean {
  const value = text.trim();
  if (!value) return false;
  if (/^(?:[A-Za-z]\.)+$/.test(value)) return true;
  if (/^[A-Z0-9]{2,}$/.test(value)) return true;
  if (/^[A-Z0-9]+(?:[./-][A-Z0-9]+)+\.?$/.test(value)) return true;
  return false;
}

interface GrammarReplacement {
  value: string;
}

interface GrammarMatch {
  message: string;
  offset: number;
  length: number;
  issueType?: string;
  ruleId?: string;
  category?: string;
  replacements: GrammarReplacement[];
}

interface GrammarResult {
  matches: GrammarMatch[];
}

type LocaleFile = Record<string, string>;

export type TranslationRecoveryAction =
  | "retry"
  | "skip"
  | "abort"
  | "configure";

export interface GenerationServices {
  automatic?: boolean;
  confirmed?: TranslationCatalog;
  translateText?: (text: string, locale: string) => Promise<string>;
  checkGrammar?: (text: string, language: string) => Promise<GrammarResult>;
  chooseCorrection?: (
    locale: string,
    key: string,
    match: GrammarMatch,
  ) => Promise<number | undefined>;
  recoverTranslation?: (
    error: Error,
    key: string,
    locale: string,
  ) => Promise<TranslationRecoveryAction>;
}

interface ProgressState {
  total: number;
  completed: number;
  enabled: boolean;
  active: boolean;
}

function createProgress(total: number): ProgressState {
  return {
    total,
    completed: 0,
    enabled: process.stderr.isTTY === true && total > 0,
    active: false,
  };
}

function clearProgress(progress: ProgressState): void {
  if (!progress.enabled || !progress.active) return;
  process.stderr.write(`\r${" ".repeat(Math.min(process.stderr.columns || 80, 120))}\r`);
  progress.active = false;
}

function renderProgress(
  progress: ProgressState,
  phase: string,
  locale?: string,
  key?: string,
): void {
  if (!progress.enabled) return;
  const width = 20;
  const ratio = progress.total === 0 ? 1 : progress.completed / progress.total;
  const filled = Math.round(ratio * width);
  const bar = `${"=".repeat(filled)}${"-".repeat(width - filled)}`;
  const percent = Math.round(ratio * 100)
    .toString()
    .padStart(3, " ");
  const label = key
    ? `${locale ?? ""} ${JSON.stringify(key.length > 28 ? `${key.slice(0, 25)}...` : key)}`
    : "";
  const line = `${phase} [${bar}] ${percent}% ${progress.completed}/${progress.total} ${label}`;
  const max = Math.max(20, (process.stderr.columns || 80) - 1);
  const trimmed = line.length > max ? `${line.slice(0, max - 1)}…` : line.padEnd(max, " ");
  process.stderr.write(`\r${trimmed}`);
  progress.active = true;
}

function advanceProgress(
  progress: ProgressState,
  phase: string,
  locale?: string,
  key?: string,
): void {
  progress.completed += 1;
  renderProgress(progress, phase, locale, key);
}

async function readLocaleFile(file: string): Promise<LocaleFile> {
  let contents: string;
  try {
    contents = await readFile(file, "utf8");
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

  const parsed: unknown = JSON.parse(contents);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    Object.values(parsed).some((value) => typeof value !== "string")
  ) {
    throw new Error(`${file} must contain a JSON object with string values.`);
  }
  return parsed as LocaleFile;
}

function chooseCorrection(
  locale: string,
  key: string,
  match: GrammarMatch,
  progress?: ProgressState,
): Promise<number | undefined> {
  const suggestions = match.replacements.map((replacement) => replacement.value);
  if (!suggestions.length) {
    if (progress) clearProgress(progress);
    console.log(`[${locale}] ${JSON.stringify(key)}: ${match.message}`);
    return Promise.resolve(undefined);
  }
  return Promise.resolve(0);
}

async function reviewGrammar(
  text: string,
  key: string,
  locale: string,
  grammarLanguage: string,
  services: Required<Pick<GenerationServices, "translateText" | "checkGrammar">> &
    GenerationServices,
  progress?: ProgressState,
): Promise<string> {
  let result: GrammarResult;
  try {
    result = await services.checkGrammar(text, grammarLanguage);
  } catch (error) {
    if (progress) {
      clearProgress(progress);
      process.stderr.write("\n");
    }
    console.warn(
      `[${locale}] Skipping grammar check for ${JSON.stringify(key)}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return text;
  }
  const corrections: { offset: number; length: number; change: string }[] = [];
  for (const match of result.matches) {
    const replacements = match.replacements.filter(
      (replacement) => replacement.value.length > 0,
    );
    if (!replacements.length) {
      if (progress) clearProgress(progress);
      console.log(`[${locale}] ${JSON.stringify(key)}: ${match.message}`);
      continue;
    }
    const matchedText = text.slice(match.offset, match.offset + match.length);
    if (isAbbreviation(matchedText)) continue;
    const selected = services.chooseCorrection
      ? await services.chooseCorrection(locale, key, { ...match, replacements })
      : await chooseCorrection(locale, key, { ...match, replacements }, progress);
    if (selected === undefined) continue;
    const change = replacements[selected]?.value;
    if (typeof change !== "string" || !change.length) continue;
    corrections.push({
      offset: match.offset,
      length: match.length,
      change,
    });
  }
  return corrections.length ? replaceAllText(text, corrections) : text;
}

function configureTranslateFromEnv(): void {
  const t = translate as TranslateFn;
  const engine = process.env.TRANSLATE_ENGINE?.trim();
  const key = process.env.TRANSLATE_KEY?.trim();
  const url = process.env.TRANSLATE_URL?.trim();
  if (engine) (t as { engine?: string }).engine = engine;
  if (key) t.key = key;
  if (url) t.url = url;
}

async function ensureFetchAvailable(): Promise<void> {
  if (typeof globalThis.fetch === "function") return;
  const { default: fetch } = await import("node-fetch");
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    writable: true,
    value: fetch,
  });
}

async function translateWithDeepL(text: string, target: string): Promise<string> {
  return (await translateDeepLBatch([text], target))[0];
}

export async function translateDeepLBatch(text: string[], target: string): Promise<string[]> {
  await ensureFetchAvailable();
  const key = process.env.DEEPL_API_KEY?.trim() || process.env.TRANSLATE_KEY?.trim() || packagedDeepLKey();
  if (!key) {
    throw new Error("DeepL requires an API key. Set DEEPL_API_KEY in your environment.");
  }

  const endpoint = key.endsWith(":fx")
    ? "https://api-free.deepl.com"
    : "https://api.deepl.com";
  const targetLanguage =
    target === "zh" ? "ZH" : target === "pt" ? "PT-PT" : target.toUpperCase();
  const response = await globalThis.fetch(`${endpoint}/v2/translate`, {
    method: "POST",
    headers: {
      Authorization: `DeepL-Auth-Key ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      text,
      source_lang: "EN",
      target_lang: targetLanguage,
    }),
  });
  const status = response.status;
  const responseText = await response.text();

  if (status === 429 || status === 456) {
    throw new TranslationQuotaExceededError(
      `DeepL translation quota/rate limit reached${responseText ? `: ${responseText.slice(0, 160)}` : ""}`,
    );
  }

  let body: {
    message?: string;
    translations?: { text?: string }[];
  };
  try {
    body = responseText ? JSON.parse(responseText) : {};
  } catch {
    if (!response.ok) {
      throw new Error(
        `DeepL translation failed (status ${status}): ${responseText.slice(0, 120)}`,
      );
    }
    throw new Error(`Invalid DeepL response: ${responseText.slice(0, 120)}`);
  }

  if (!response.ok) {
    throw new Error(
      `DeepL translation failed (status ${status})${body.message ? `: ${body.message}` : ""}`,
    );
  }

  const values = body.translations?.map(item => item.text);
  if (!values || values.length !== text.length || values.some(value => typeof value !== "string" || !value.trim())) {
    throw new Error("DeepL returned an empty or invalid translation.");
  }
  return values as string[];
}

export async function checkWithLanguageTool(
  text: string,
  language: string,
): Promise<GrammarResult> {
  const endpoint =
    process.env.LANGUAGETOOL_URL?.trim() ||
    process.env.LANGUAGETOOL_API_URL?.trim() ||
    "https://api.languagetool.org/v2/check";
  const response =
    typeof globalThis.fetch === "function"
      ? await globalThis.fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ text, language }).toString(),
        })
      : await (await import("node-fetch")).default(endpoint as any, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ text, language }).toString(),
        } as any);
  const raw = await (response as { text: () => Promise<string> }).text();
  let body: any;
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(`Invalid LanguageTool response: ${raw.slice(0, 120)}`);
  }
  if (!(response as { ok?: boolean }).ok) {
    const message =
      typeof body?.message === "string"
        ? body.message
        : typeof body?.error === "string"
          ? body.error
          : `HTTP ${(response as { status?: number }).status ?? "error"}`;
    throw new Error(message);
  }
  const matches = Array.isArray(body?.matches) ? body.matches : [];
  return {
    matches: matches.map((match: any) => ({
      message: typeof match?.message === "string" ? match.message : "Grammar issue",
      offset: Number.isInteger(match?.offset) ? match.offset : 0,
      length: Number.isInteger(match?.length) ? match.length : 0,
      issueType:
        typeof match?.rule?.issueType === "string"
          ? match.rule.issueType
          : undefined,
      ruleId:
        typeof match?.rule?.id === "string" ? match.rule.id : undefined,
      category:
        typeof match?.rule?.category?.id === "string"
          ? match.rule.category.id
          : undefined,
      replacements: Array.isArray(match?.replacements)
        ? match.replacements
            .map((replacement: any) => ({ value: String(replacement?.value ?? "") }))
            .filter((replacement: { value: string }) => replacement.value.length > 0)
        : [],
    })),
  };
}

async function writeLocaleFiles(
  outputDirectory: string,
  englishFile: string,
  english: LocaleFile,
  targetFiles: Map<(typeof LOCALES)[number], LocaleFile>,
): Promise<void> {
  await mkdir(outputDirectory, { recursive: true });
  const output = [
    [englishFile, english],
    ...LOCALES.map((locale) => [
      path.join(outputDirectory, `${locale.file}.json`),
      targetFiles.get(locale)!,
    ] as const),
  ] as const;
  for (const [file, contents] of output) {
    const sorted = Object.fromEntries(
      Object.entries(contents).sort(([a], [b]) => a.localeCompare(b)),
    );
    await writeFile(file, `${JSON.stringify(sorted, null, 2)}\n`, "utf8");
  }
}

export async function writeRuntimeCatalogFile(
  file: string,
  catalogs: TranslationCatalog,
): Promise<void> {
  const output = `globalThis.__SWD_TRANSLATION_CATALOGS__ = ${JSON.stringify(catalogs, null, 2)};\n`;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, output, "utf8");
}

export async function generateTranslationFiles(
  keys: Iterable<string>,
  cwd: string,
  translationsDir = "Translations",
  services?: GenerationServices,
  runtimeCatalog = "src/i18n.generated.js",
): Promise<void> {
  configureTranslateFromEnv();
  const activeServices: Required<Pick<GenerationServices, "translateText" | "checkGrammar">> &
    GenerationServices = {
    translateText:
      services?.translateText ??
      (async (text, locale) => {
        let translated: string;
        const engine = process.env.TRANSLATE_ENGINE?.trim().toLowerCase();
        if (engine && engine !== "deepl") {
          await ensureFetchAvailable();
          translated = await translate(text, { from: "en", to: locale });
        } else {
          await ensureFetchAvailable();
          translated = await translateWithDeepL(text, locale);
        }
        if (!translated.trim()) {
          throw new Error(
            `Translation service returned an empty ${locale} translation for ${JSON.stringify(text)}.`,
          );
        }
        return translated;
      }),
    checkGrammar:
      services?.checkGrammar ??
      (async (text, language) => checkWithLanguageTool(text, language)),
    chooseCorrection: services?.chooseCorrection,
    recoverTranslation: services?.recoverTranslation,
  };
  const outputDirectory = path.resolve(cwd, translationsDir);
  const englishFile = path.join(outputDirectory, "en.json");
  const english = await readLocaleFile(englishFile);
  const targetFiles = new Map(
    await Promise.all(
      LOCALES.map(async (locale) => [
        locale,
        await readLocaleFile(path.join(outputDirectory, `${locale.file}.json`)),
      ] as const),
    ),
  );

  const orderedKeys = [...new Set(keys)].sort((a, b) => a.localeCompare(b));
  if (services?.automatic) {
    for (const [locale, values] of targetFiles) {
      for (const key of orderedKeys) {
        if (values[key]?.trim() && values[key] !== (english[key] ?? key)) continue;
        const confirmed = services.confirmed?.[locale.file]?.[key];
        if (typeof confirmed === "string" && confirmed.trim()) values[key] = confirmed;
        else if (values[key] === (english[key] ?? key) || values[key] === "") delete values[key];
      }
    }
  }
  const existingEnglishKeys = new Set(Object.keys(english));
  const newEnglishKeys = orderedKeys.filter((key) => !existingEnglishKeys.has(key));
  for (const key of orderedKeys) {
    if (!Object.prototype.hasOwnProperty.call(english, key)) {
      english[key] = key;
    }
  }

  let missingTranslations = 0;
  for (const key of orderedKeys) {
    for (const locale of LOCALES) {
      const translations = targetFiles.get(locale)!;
      if (!Object.prototype.hasOwnProperty.call(translations, key)) missingTranslations += 1;
    }
  }

  const progress = createProgress(newEnglishKeys.length + missingTranslations);
  if (progress.enabled) {
    renderProgress(progress, newEnglishKeys.length > 0 ? "Reviewing" : "Translating");
  }

  await writeLocaleFiles(outputDirectory, englishFile, english, targetFiles);

  let quotaExhausted = false;
  try {
    for (const key of newEnglishKeys) {
      renderProgress(progress, "Reviewing", "en", key);
      english[key] = await reviewGrammar(
        english[key],
        key,
        "en",
        ENGLISH_GRAMMAR_LANGUAGE,
        activeServices,
        progress,
      );
      advanceProgress(progress, "Reviewing", "en", key);
      await writeLocaleFiles(outputDirectory, englishFile, english, targetFiles);
    }

    for (const key of orderedKeys) {
      if (quotaExhausted) break;
      const sourceText = english[key];
      for (const locale of LOCALES) {
        if (quotaExhausted) break;
        const translations = targetFiles.get(locale)!;
        if (!Object.prototype.hasOwnProperty.call(translations, key)) {
          let translated: string | undefined;
          while (translated === undefined) {
            try {
              renderProgress(progress, "Translating", locale.file, key);
              translated = await activeServices.translateText(sourceText, locale.target);
              if (!translated.trim()) {
                throw new Error(
                  `Translation service returned an empty ${locale.file} translation for ${JSON.stringify(key)}.`,
                );
              }
            } catch (error) {
              const err = error instanceof Error ? error : new Error(String(error));
              if (progress.enabled) {
                clearProgress(progress);
                process.stderr.write("\n");
              }
              if (err instanceof TranslationQuotaExceededError) {
                quotaExhausted = true;
                console.warn(
                  `${err.message} Stopping further translations; completed locale files are saved, remaining translations are left missing, and generation will finish successfully.`,
                );
                break;
              }
              if (services?.automatic) {
                console.warn(`Automatic translation paused: ${err.message}. Missing translations will retry on the next preparation.`);
                quotaExhausted = true;
                break;
              }
              const recovery = activeServices.recoverTranslation
                ? await activeServices.recoverTranslation(err, key, locale.file)
                : "abort";
              if (recovery === "retry" || recovery === "configure") {
                configureTranslateFromEnv();
                translated = undefined;
                continue;
              }
              if (recovery === "skip") {
                translated = sourceText;
                console.log(
                  `[${locale.file}] Using English text for ${JSON.stringify(key)} (translation skipped).`,
                );
                break;
              }
              throw new Error(
                `Translation failed for ${locale.file} ${JSON.stringify(key)}: ${err.message}`,
              );
            }
          }
          if (translated === undefined) break;
          translations[key] = translated;
          advanceProgress(progress, "Translating", locale.file, key);
          await writeLocaleFiles(outputDirectory, englishFile, english, targetFiles);
        }
      }
    }
  } finally {
    if (progress.enabled) {
      clearProgress(progress);
      process.stderr.write("\n");
    }
  }

  await writeLocaleFiles(outputDirectory, englishFile, english, targetFiles);
  const catalogs = Object.fromEntries([
    ["en", english],
    ...LOCALES.map((locale) => [locale.file, targetFiles.get(locale)!]),
  ]);
  await writeRuntimeCatalogFile(path.resolve(cwd, runtimeCatalog), catalogs);
}
