#!/usr/bin/env node
import { spawn } from "node:child_process";
import {
  readFile as readFileAsync,
  writeFile as writeFileAsync,
} from "node:fs/promises";
import { loadTranslationSettings } from "./review-settings.js";
import path from "node:path";
import readline from "node:readline";
import { runDevWithTranslationWatch } from "./dev-runner.js";
import { withSyncDeepLKey } from "./company-deepl.js";
import { changedFiles, discoverFiles, scanProject } from "./scanner.js";
import { convertJsxText, wrapApplicationText } from "./converter.js";
import { loadConfig } from "./config.js";
import {
  mergeTranslationCatalog,
  readTranslationCatalog,
  replaceTranslationCatalog,
} from "./catalog.js";
import { writeRuntimeCatalogFile } from "./generator.js";
import { diffKeys } from "./differ.js";
import { createHttpAdapter } from "./http-adapter.js";
import { createMockAdapter } from "./mock-adapter.js";
import {
  printDiff,
  printRegister,
  printScan,
  writeMissingTranslations,
  writeJsonReport,
} from "./report.js";
import { registerKeys } from "./registrar.js";
import { initializeProject } from "./initializer.js";
import { watchSourceChanges } from "./watcher.js";
import { DiagnosticsPortInUseError, startDiagnosticsServer } from "./diagnostics-server.js";
import type { ApiAdapter, RegisterSummary, ResolvedConfig } from "./types.js";

const HELP = `i18n-keys - find i18next keys in source and register missing ones

Usage:
  i18n-keys generate [options]   Locally translate missing strings with DeepL and write locale files
  i18n-keys watch [options]      Watch src/, submit source keys, and refresh approved catalogs
  i18n-keys dev                  Run the app with live translation watching and source diagnostics
  i18n-keys prepare              Submit source keys, pull approved translations, and archive removed keys
  i18n-keys convert [options]    Preview wrapping plain JSX text in a translation function
  i18n-keys scan  [options]     Discover keys. No network.
  i18n-keys check [options]     Scan + compare with the API. Never writes.
  i18n-keys sync  [options]     Scan + compare + register missing keys.
  i18n-keys init [--entry <path>] Set up src/ scanning, runtime catalogs, API config, and npm lifecycle hooks

Options:
  --config <file>   Config path (default: i18n-keys.config.*)
  --entry <path>    App entrypoint relative to the project root (init)
  --translations-dir <dir> Output directory for generated locale JSON files
  --since <ref>     Only scan files changed since a git ref (requires a git repo)
  --staged          Only scan git-staged files (requires a git repo)
  --apply           (convert) Rewrite source; (sync) POST registrations; otherwise dry run
  --limit <n>       (sync) Register at most n keys this run
  --yes             (sync --apply) Skip the TTY confirmation prompt
  --skip-translation (generate) Use English text for missing translations
  --mock            Use the local JSON mock instead of the real API
  --fail-on-missing (check, sync) Exit 1 if keys are still missing afterwards
  --json <file>     Write a JSON report
  --export-missing <file> Write missing keys as en/fr/zh/es/de/it/pt dictionaries
  --list            (scan) Print every discovered key
  --verbose         Don't truncate long lists
  --locations       (scan --list) Show file:line for each keyks
  --filter <text>   (scan --list) Only keys containing text
`;

const VALUE_FLAGS = new Set([
  "config",
  "since",
  "limit",
  "json",
  "filter",
  "export-missing",
  "translations-dir",
  "entry",
]);

function parseArgs(argv: string[]) {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq === -1 ? a.slice(2) : a.slice(2, eq);
    if (eq !== -1) flags[name] = a.slice(eq + 1);
    else if (
      VALUE_FLAGS.has(name) &&
      argv[i + 1] &&
      !argv[i + 1].startsWith("--")
    )
      flags[name] = argv[++i];
    else flags[name] = true;
  }
  return { flags, positional };
}

function pickAdapter(cfg: ResolvedConfig, useMock: boolean): ApiAdapter {
  if (useMock) return createMockAdapter(path.resolve(cfg.cwd, cfg.mockFile));
  if (cfg.adapter) return cfg.adapter;
  if (cfg.api) return createHttpAdapter(cfg.api);
  throw new Error(
    "No API configured. Set `api` (or `adapter`) in your config, or use --mock.",
  );
}

async function confirm(question: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(question, (answer) => {
      rl.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    });
  });
}

async function ask(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function configureCustomTranslation(): Promise<void> {
  const engine = await ask("Translate engine (deepl/google/libre/yandex) [deepl]: ");
  const key = await ask("Translate API key (leave blank for none): ");
  const url = await ask("Translate URL (optional, leave blank for default): ");
  if (engine) process.env.TRANSLATE_ENGINE = engine;
  if (key) process.env.TRANSLATE_KEY = key;
  if (url) process.env.TRANSLATE_URL = url;
  if (engine || key || url) {
    console.log(
      `Custom translation service configured${engine ? ` (engine: ${engine})` : ""}${key ? " with API key" : ""}.`,
    );
  } else {
    console.log("No custom translation settings entered; using DeepL by default.");
  }
}

async function generateTranslations(
  keys: string[],
  cwd: string,
  cfg: ResolvedConfig,
  translationsDir = cfg.translationsDir,
  skipTranslation = false,
): Promise<void> {
  const { generateTranslationFiles } = await import("./generator.js");
  const services = skipTranslation
    ? {
        translateText: async (text: string) => text,
        recoverTranslation: async () => "abort" as const,
      }
    : process.stdin.isTTY
      ? {
          recoverTranslation: async (error: Error, key: string, locale: string) => {
            console.error(
              `\nTranslation failed for ${locale} ${JSON.stringify(key)}: ${error.message}`,
            );
            const action = (
              await ask(
                "Choose: [r]etry, [c]onfigure service/key, [s]kip this string (use English), [a]bort: ",
              )
            ).toLowerCase();
            if (action === "r" || action === "retry") return "retry" as const;
            if (action === "s" || action === "skip") return "skip" as const;
            if (action === "c" || action === "configure") {
              await configureCustomTranslation();
              return "configure" as const;
            }
            return "abort" as const;
          },
        }
      : undefined;
  await generateTranslationFiles(keys, cwd, translationsDir, services, cfg.runtimeCatalog);
  console.log(`\nLocale files written to ${translationsDir}.`);
}

async function main(): Promise<number> {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  const command = positional[0];
  const cwd = process.cwd();

  if (!command || flags.help || command === "help") {
    console.log(HELP);
    return command ? 0 : 1;
  }

  const launchEnv = { ...process.env };
  if (command !== "dev") loadTranslationSettings(cwd);

  if (command === "init") {
    try {
      const result = initializeProject(
        cwd,
        typeof flags.entry === "string" ? flags.entry : undefined,
      );
      console.log(
        result.configCreated
          ? "Created i18n-keys.config.mjs. Set TRANSLATIONS_DB_CONNECTION_STRING in .env.local to sync with ReviewDesk."
          : "Preserved the existing i18n-keys config; verify its scan and runtime catalog paths.",
      );
      console.log(result.entrypoint ? `Bootstrapped runtime catalogs in ${result.entrypoint}.` : "Enabled source sync without a runtime entrypoint.");
      if (result.hooksAdded.length) {
        console.log(`Added translation preparation hooks: ${result.hooksAdded.join(", ")}.`);
      } else if (result.hooksReady) {
        console.log("Translation preparation is already included in your app scripts.");
      } else {
        console.log(
          "No supported app script was found to hook. Run `npx i18n-keys prepare` before your app command.",
        );
      }
      console.log(
        'Use `import { t, setLocale } from "@sanyimah/swd-translation-checker/runtime"` in UI files; source text is not rewritten.',
      );
      if (result.devWatchEnabled) {
        console.log("Live translation watching is enabled for `npm run dev`.");
      }
      if (result.overlayEnabled) {
        console.log("The live source diagnostics overlay is enabled for `npm run dev`.");
      }
      return 0;
    } catch (error) {
      console.error(`\nInit failed: ${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }
  }

  if (!["generate", "prepare", "watch", "dev", "convert", "scan", "check", "sync"].includes(command)) {
    console.error(`Unknown command: ${command}\n`);
    console.log(HELP);
    return 2;
  }

  const exportMissingFile = flags["export-missing"];
  if (exportMissingFile !== undefined) {
    if (typeof exportMissingFile !== "string") {
      console.error("--export-missing requires a file path.");
      return 2;
    }
    if (!["check", "sync"].includes(command)) {
      console.error("--export-missing can only be used with check or sync.");
      return 2;
    }
  }

  if (command === "dev") {
    const packageJson = JSON.parse(
      await readFileAsync(path.join(cwd, "package.json"), "utf8"),
    ) as { scripts?: Record<string, string> };
    const script = positional[1] ?? "dev";
    const originalCommand = packageJson.scripts?.[`i18n-keys:${script}:original`];
    if (!originalCommand) {
      throw new Error(
        "Live translation watching is not initialized. Run `npx i18n-keys init` to configure the dev script.",
      );
    }
    if (!process.argv[1]) {
      throw new Error("Could not locate the i18n-keys CLI entrypoint for dev watching.");
    }
    return runDevWithTranslationWatch(cwd, originalCommand, process.argv[1]);
  }

  const cfg = await loadConfig(
    cwd,
    flags.config as string | undefined,
    ["scan", "generate", "prepare", "watch", "convert"].includes(command),
  );
  if (command === "watch") {
    if (!flags["no-initial"]) await runPrepareForWatcher(cwd, launchEnv);
    await watchForTranslationChanges(cwd, cfg, launchEnv);
    return 0;
  }

  // Incremental scan: only affects which files are *scanned*; the DB comparison is always full.
  let restrict: Set<string> | undefined;
  if (flags.staged) restrict = changedFiles(cwd, { staged: true });
  else if (typeof flags.since === "string")
    restrict = changedFiles(cwd, { since: flags.since });

  const projectLabel = cfg.projectName
    ? `${cfg.projectName} (${cfg.appId ?? "local"})`
    : cfg.appId ?? "local";
  console.log(`[${projectLabel}] ${command}${restrict ? " (incremental)" : ""}`);
  if (command === "convert") {
    const files = await discoverFiles(cfg, restrict);
    let convertedCount = 0;
    let changedFilesCount = 0;
    const apply = !!flags.apply;
    for (const file of files) {
      const source = await readFileAsync(file, "utf8");
      const result = convertJsxText(path.relative(cwd, file), source, cfg);
      if (result.code === source) continue;
      changedFilesCount += 1;
      convertedCount += result.converted.length;
      console.log(`\n${path.relative(cwd, file)}:`);
      for (const item of result.converted) {
        console.log(
          `  ${item.line}:${item.column} ${JSON.stringify(item.key)} -> {${item.expression}}`,
        );
      }
      if (apply) await writeFileAsync(file, result.code, "utf8");
    }
    if (!convertedCount) {
      console.log(
        "No convertible JSX text found. Conversion requires a recognized translation function or hook binding.",
      );
    } else if (apply) {
      console.log(`\nConverted ${convertedCount} JSX text node(s) in ${changedFilesCount} file(s).`);
    } else {
      console.log(
        `\nPreview: ${convertedCount} JSX text node(s) in ${changedFilesCount} file(s). Re-run with --apply to rewrite source files.`,
      );
    }
    return 0;
  }

  if (command === "prepare" && process.env.I18N_AUTO_WRAP !== "false" && cfg.functions.includes("t")) {
    for (const file of await discoverFiles(cfg, restrict)) {
      const source = await readFileAsync(file, "utf8");
      const updated = wrapApplicationText(file, source);
      if (updated === source) continue;
      if (source !== await readFileAsync(file, "utf8")) continue;
      await writeFileAsync(file, updated, "utf8");
      console.log(`Wrapped JSX text in ${path.relative(cwd, file)}`);
    }
  }
  const connection = process.env.TRANSLATIONS_DB_CONNECTION_STRING?.trim();
  const sqlReview = command === "prepare" && !cfg.adapter &&
    cfg.reviewDesk;
  if (sqlReview && (!connection || connection.startsWith("file:"))) {
    throw new Error("ReviewDesk requires TRANSLATIONS_DB_CONNECTION_STRING for SQL Server.");
  }
  if (sqlReview) cfg.maxKeyLength = Math.min(cfg.maxKeyLength, 2000);
  const scan = await scanProject(cfg, restrict);
  const incomplete = scan.issues.some(issue => issue.level === "error");
  if (sqlReview && incomplete) {
    for (const issue of scan.issues) {
      if (issue.level === "error") issue.level = "warning";
    }
    console.warn("Skipped invalid keys. Existing ReviewDesk sources will not be archived.");
  }
  printScan(scan, cfg, !!flags.verbose);
  const scanReport = flags.json as string | undefined;
  if ((command === "scan" || command === "prepare") && scanReport) {
    await writeFileAsync(path.resolve(cwd, scanReport), JSON.stringify({
      filesScanned: scan.filesScanned,
      keys: Object.fromEntries(scan.keys),
      unresolvedDynamicKeys: scan.dynamic,
      issues: scan.issues,
      readErrors: scan.readErrors,
    }, null, 2) + "\n", "utf8");
  }

  let exitCode = 0;
  if (cfg.dynamicKeys === "error" && scan.dynamic.length) exitCode = 1;
  if (scan.issues.some((i) => i.level === "error")) exitCode = 1;

  if (command === "prepare") {
    const keys = [...scan.keys.keys()];
    const apiConfigured = Boolean(cfg.api?.baseUrl || cfg.adapter);
    if (!apiConfigured && !sqlReview) {
      if (process.env.TRANSLATIONS_API_TOKEN?.trim() && !connection) {
        throw new Error("ReviewDesk token found but no SQL connection. Set TRANSLATIONS_DB_CONNECTION_STRING or ConnectionStrings__Translations once on this machine. No strings sent.");
      }
      console.log("Local SQLite mode. No strings sent to ReviewDesk. Set TRANSLATIONS_DB_CONNECTION_STRING for SQL sync.");
      if (exitCode || scan.readErrors.length) return 1;
      const { prepareAutomaticCatalog } = await import("./automatic.js");
      await prepareAutomaticCatalog(cwd, cfg, keys);
      return exitCode;
    }
    if (!cfg.appId && sqlReview && process.env.TRANSLATIONS_API_TOKEN?.trim()) {
      cfg.appId = process.env.I18N_APP_ID || "resolved-by-token";
    }
    if (!cfg.appId) {
      throw new Error("Config error: `appId` is required for automatic API sync.");
    }
    const adapter = sqlReview ? undefined : pickAdapter(cfg, false);
    if (!adapter || adapter.syncSources) {
      if (adapter && !adapter.fetchCatalog) {
        throw new Error(
          "Config error: source reconciliation requires an API adapter with fetchCatalog().",
        );
      }
      if (restrict) {
        throw new Error(
          "Source reconciliation requires a complete scan. Remove --since or --staged before running prepare.",
        );
      }
      if (exitCode !== 0 || scan.readErrors.length > 0) {
        console.error("Skipped source reconciliation because the source scan was incomplete or invalid.");
        return 1;
      }
      if (keys.length === 0) {
        console.warn("Skipped source reconciliation because the scan found no keys.");
        return exitCode;
      }
      const locations = Object.fromEntries(
        [...scan.keys].map(([key, occurrences]) => [
          key,
          occurrences.slice(0, 20).map(({ file, line, column }) => ({
            file: path.isAbsolute(file) ? path.relative(cwd, file) : file,
            line,
            column,
          })),
        ]),
      );
      const appId = cfg.appId;
      if (!adapter) {
        const { syncReviewDesk } = await import("./review-desk.js");
        const catalog = await syncReviewDesk(connection!, appId, cfg.projectName ?? appId, keys, locations, !incomplete);
        await replaceTranslationCatalog(cwd, cfg.translationsDir, catalog);
        await writeRuntimeCatalogFile(path.resolve(cwd, cfg.runtimeCatalog), catalog);
        return exitCode;
      }
      const syncSources = adapter.syncSources!.bind(adapter);
      const submit = () => syncSources(appId, keys, locations);
      const syncResult = cfg.adapter ? await withSyncDeepLKey(submit) : await submit();
      if (syncResult?.draftError) {
        console.warn(`Draft generation failed: ${syncResult.draftError}`);
      } else if (syncResult?.draftsCreated !== undefined) {
        console.log(`Created ${syncResult.draftsCreated} draft translation(s) for review.`);
      }
      console.log(`Submitted ${keys.length} source key(s) for translation review.`);
      const approvedCatalog = await adapter.fetchCatalog!(cfg.appId);
      await replaceTranslationCatalog(cwd, cfg.translationsDir, approvedCatalog);
      await writeRuntimeCatalogFile(
        path.resolve(cwd, cfg.runtimeCatalog),
        approvedCatalog,
      );
      const approvedCount = Object.values(approvedCatalog).reduce(
        (total, dictionary) => total + Object.keys(dictionary).length,
        0,
      );
      console.log(
        `Scanned ${keys.length} keys and pulled ${approvedCount} catalog entries into ${cfg.translationsDir}.`,
      );
      return exitCode;
    }

    let remoteCatalog: Record<string, Record<string, string>> = {};
    if (adapter.fetchCatalog) {
      remoteCatalog = await adapter.fetchCatalog(cfg.appId);
      await mergeTranslationCatalog(cwd, cfg.translationsDir, remoteCatalog);
      console.log(`Pulled API translations into ${cfg.translationsDir}.`);
    }

    await generateTranslations(keys, cwd, cfg);
    const localCatalog = await readTranslationCatalog(cwd, cfg.translationsDir);
    let toRegister: string[];
    if (adapter.fetchCatalog) {
      toRegister = keys.filter((key) =>
        Object.entries(localCatalog).some(
          ([locale, dictionary]) =>
            typeof dictionary[key] === "string" &&
            remoteCatalog[locale]?.[key] === undefined,
        ),
      );
    } else {
      const existing = await adapter.fetchExisting(cfg.appId);
      toRegister = diffKeys(keys, existing).missing;
    }

    if (toRegister.length) {
      const summary = await registerKeys(adapter, cfg.appId, toRegister, {
        apply: true,
        catalog: localCatalog,
      });
      printRegister(summary, true);
      if (summary.failed.length) exitCode = 1;
    } else {
      console.log("\nAPI translations are already up to date.");
    }
    return exitCode;
  }

  if (command === "generate") {
    const keys = [...scan.keys.keys()];
    const skipTranslation = !!flags["skip-translation"];
    if (skipTranslation) {
      console.log(
        "Auto-translation disabled for this run; missing locale values will use English text.",
      );
    }

    const translationsDir =
      typeof flags["translations-dir"] === "string"
        ? flags["translations-dir"]
        : cfg.translationsDir;
    await generateTranslations(keys, cwd, cfg, translationsDir, skipTranslation);
    return exitCode;
  }

  if (command === "scan") {
    if (flags.list) {
      const needle =
        typeof flags.filter === "string"
          ? flags.filter.toLowerCase()
          : undefined;
      console.log("\nDiscovered keys:");
      for (const k of [...scan.keys.keys()].sort()) {
        if (needle && !k.toLowerCase().includes(needle)) continue;
        console.log(`  ${JSON.stringify(k)}`);
        if (flags.locations) {
          for (const o of scan.keys.get(k)!.slice(0, 3))
            console.log(`      ${o.file}:${o.line}  (${o.via})`);
        }
      }
    }
    return exitCode;
  }

  // check / sync: need the API from here on.
  if (!cfg.appId) {
    throw new Error("Config error: `appId` is required for check/sync commands.");
  }
  const appId = cfg.appId;
  const adapter = pickAdapter(cfg, !!flags.mock);
  let existingKeys: string[];
  try {
    if (command === "sync" && adapter.fetchCatalog) {
      const fetchedCatalog = await adapter.fetchCatalog(appId);
      const baseLanguage = cfg.api?.baseLang ?? "en";
      const baseDictionary = fetchedCatalog[baseLanguage];
      existingKeys = baseDictionary ? Object.keys(baseDictionary) : [];
      await mergeTranslationCatalog(cwd, cfg.translationsDir, fetchedCatalog);
    } else {
      existingKeys = await adapter.fetchExisting(appId);
    }
  } catch (err) {
    console.error(
      `\nCould not fetch existing keys; aborting without registering anything.\n  ${(err as Error).message}`,
    );
    return 2;
  }

  const { existing, missing } = diffKeys(scan.keys.keys(), existingKeys);
  printDiff(existing, missing, !!flags.verbose);
  const localCatalog = await readTranslationCatalog(cwd, cfg.translationsDir);

  if (typeof exportMissingFile === "string") {
    const outputFile = path.resolve(cwd, exportMissingFile);
    await writeMissingTranslations(outputFile, missing);
    console.log(`\nMissing translations written to ${exportMissingFile}`);
  }

  const reportFile = (flags.json as string | undefined) ?? cfg.reportFile;
  const report = async (applied: boolean, summary?: RegisterSummary) => {
    if (reportFile) {
      await writeJsonReport(path.resolve(cwd, reportFile), {
        appId,
        projectName: cfg.projectName,
        command,
        applied,
        scan,
        existing,
        missing,
        summary,
      });
      console.log(`\nReport written to ${reportFile}`);
    }
  };

  if (command === "check") {
    await report(false);
    if (flags["fail-on-missing"] && missing.length) exitCode = 1;
    return exitCode;
  }

  // sync
  const apply = !!flags.apply;
  const limit =
    typeof flags.limit === "string" ? Number(flags.limit) : undefined;
  if (flags.limit === true || (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0))) {
    console.error("--limit must be a non-negative integer");
    return 2;
  }

  if (missing.length === 0) {
    console.log("\nNothing to register.");
    await report(apply, {
      planned: [],
      registered: [],
      duplicates: [],
      failed: [],
      skippedByLimit: [],
    });
    return exitCode;
  }

  const toSend = missing.slice(0, limit ?? missing.length);
  if (adapter.previewPayload && toSend.length) {
    const first = toSend.slice(0, Math.max(adapter.batchSize ?? 1, 1));
    console.log("\nFirst payload that will be sent:");
    console.log(
      JSON.stringify(adapter.previewPayload(first, appId, localCatalog), null, 2),
    );
  }

  if (apply && process.stdin.isTTY && !flags.yes) {
    const ok = await confirm(
      `\nRegister ${toSend.length} key(s) for "${projectLabel}"? (y/N) `,
    );
    if (!ok) {
      console.log("Aborted.");
      return 1;
    }
  }

  const summary = await registerKeys(adapter, appId, missing, {
    limit,
    apply,
    catalog: localCatalog,
  });
  printRegister(summary, apply);
  await report(apply, summary);
  const stillMissing = !apply || summary.skippedByLimit.length > 0;
  if (summary.failed.length || (flags["fail-on-missing"] && stillMissing)) {
    exitCode = 1;
  } else if (flags["fail-on-missing"] && apply) {
    console.log("\nAll missing keys were registered.");
  }
  return exitCode;
}

function runPrepareForWatcher(cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  const cliFile = process.argv[1];
  if (!cliFile) {
    return Promise.reject(
      new Error("Could not locate the i18n-keys CLI entrypoint for watch mode."),
    );
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve(cliFile), "prepare"], {
      cwd,
      env,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `i18n-keys prepare exited with ${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`}.`,
          ),
        );
      }
    });
  });
}

async function watchForTranslationChanges(
  cwd: string,
  cfg: ResolvedConfig,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const configuredPort = process.env.I18N_DIAGNOSTICS_PORT?.trim();
  const diagnosticsPort = configuredPort ? Number(configuredPort) : undefined;
  if (diagnosticsPort !== undefined &&
      (!Number.isInteger(diagnosticsPort) || diagnosticsPort < 1 || diagnosticsPort > 65535)) {
    throw new Error("I18N_DIAGNOSTICS_PORT must be an integer between 1 and 65535.");
  }
  const diagnosticsServer = await startDiagnosticsServer(cfg, diagnosticsPort).catch((error: unknown) => {
    if (!(error instanceof DiagnosticsPortInUseError)) throw error;
    console.warn(`${error.message} Source key syncing will continue.`);
    return undefined;
  });
  const roots = [...new Set(cfg.include.map(pattern => {
    const prefix = pattern.split(/[*?{\[]/)[0];
    return path.resolve(cwd, path.dirname(prefix + "file"));
  }))];
  const sourceWatcher = watchSourceChanges(roots, () =>
    runPrepareForWatcher(cwd, env),
  );
  let watcherError: Error | undefined;
  let stopping = false;
  let resolveClosed: (() => void) | undefined;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void Promise.all([
      sourceWatcher.close(),
      diagnosticsServer?.close(),
    ]).then(
      () => resolveClosed?.(),
      (error: unknown) => {
        watcherError =
          error instanceof Error ? error : new Error(String(error));
        resolveClosed?.();
      },
    );
  };
  const onError = (error: unknown) => {
    watcherError = error instanceof Error ? error : new Error(String(error));
    console.error(`Translation watcher failed: ${watcherError.message}`);
    stop();
  };
  sourceWatcher.watcher.on("error", onError);
  const closePromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  console.log(
    diagnosticsServer
      ? `Watching src/ for translation strings. Source diagnostics: http://127.0.0.1:${diagnosticsServer.port}. Press Ctrl+C to stop.`
      : "Watching src/ for translation strings. Press Ctrl+C to stop.",
  );
  await closePromise;
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
  sourceWatcher.watcher.removeListener("error", onError);
  if (watcherError) throw watcherError;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(
      `\nError: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exitCode = 2;
  },
);
