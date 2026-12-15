import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { installPrepareRunner, setupPreparationScripts } from "./prepare-runner.js";

const CONFIG_NAMES = [
  "i18n-keys.config.ts",
  "i18n-keys.config.mts",
  "i18n-keys.config.js",
  "i18n-keys.config.mjs",
  "i18n-keys.config.cjs",
  "i18n-keys.config.json",
];

const ENTRYPOINTS = [
  "src/main.tsx",
  "src/main.ts",
  "src/main.jsx",
  "src/main.js",
  "src/main.mjs",
  "src/main.cjs",
  "src/index.tsx",
  "src/index.ts",
  "src/index.jsx",
  "src/index.js",
  "src/index.mjs",
  "src/index.cjs",
];

function configTemplate(runtimeCatalog: string, appId: string, projectName: string, include: string[]): string {
  return `const appId = process.env.I18N_APP_ID || ${JSON.stringify(appId)};
// Set TRANSLATIONS_DB_CONNECTION_STRING in .env.local to sync with ReviewDesk.
// The CLI sends sources before DeepL runs, then loads approved translations.
const database = process.env.TRANSLATIONS_DB_CONNECTION_STRING?.trim();
const reviewDesk = Boolean(database && !database.startsWith("file:"));
const baseUrl = reviewDesk ? undefined : process.env.TRANSLATIONS_API_URL;
const token = process.env.TRANSLATIONS_API_TOKEN;

export default {
  projectName: process.env.I18N_PROJECT_NAME || ${JSON.stringify(projectName)},
  appId,
  reviewDesk,
  maxKeyLength: 2000,
  include: [${include.map(pattern => JSON.stringify(pattern)).join(", ")}],
  exclude: ["**/*.test.*", "**/*.stories.*", "**/*.generated.*"],
  functions: ["t"],
  hooks: [],
  i18nObjects: [],
  transComponents: [],
  dynamicKeys: "warn",
  translationsDir: "Translations",
  runtimeCatalog: ${JSON.stringify(runtimeCatalog)},
  api: baseUrl
    ? {
        baseUrl,
        headers: token ? { Authorization: \`Bearer \${token}\` } : undefined,
        getUrl: (id) => \`/generics/translations/\${encodeURIComponent(id)}\`,
        postUrl: (id) => \`/generics/translations/\${encodeURIComponent(id)}\`,
        sourcesUrl: (id) => \`/generics/translations/\${encodeURIComponent(id)}/sources\`,
        buildSourcesPayload: (keys, appId) => ({ appId, keys }),
        draftsUrl: (id) => \`/generics/translations/\${encodeURIComponent(id)}/drafts\`,
        buildPayload: (keys, appId, catalog = {}) => ({
          appId,
          strings: keys.map((key) => ({
            key,
            translations: Object.fromEntries(
              Object.entries(catalog)
                .filter(([, dictionary]) => typeof dictionary[key] === "string")
                .map(([locale, dictionary]) => [locale, dictionary[key]]),
            ),
          })),
        }),
      }
    : undefined,
};
`;
}

const EMPTY_CATALOG = `globalThis.__SWD_TRANSLATION_CATALOGS__ = { "en": {} };
`;

export interface InitializeResult {
  entrypoint: string;
  configCreated: boolean;
  hooksAdded: string[];
  hooksReady: boolean;
  devWatchEnabled: boolean;
  overlayEnabled: boolean;
}

function resolveEntrypoint(cwd: string, requested?: string): string {
  const candidate = requested
    ? path.resolve(cwd, requested)
    : ENTRYPOINTS.map((file) => path.join(cwd, file)).find((file) =>
        existsSync(file),
      );
  if (!candidate) {
    return "";
  }
  const relative = path.relative(cwd, candidate);
  if (
    path.isAbsolute(relative) ||
    (relative !== "src" && !relative.startsWith(`src${path.sep}`))
  ) {
    throw new Error("The --entry path must point to a file inside the project src/ folder.");
  }
  if (!existsSync(candidate)) {
    throw new Error(`Entrypoint not found: ${path.relative(cwd, candidate)}`);
  }
  return candidate;
}

function entrypointUsesEsm(
  entrypoint: string,
  source: string,
  packageType: unknown,
): boolean {
  if (/\.(?:cjs|cts)$/i.test(entrypoint)) return false;
  if (/\.(?:mjs|mts)$/i.test(entrypoint)) return true;
  return (
    packageType === "module" ||
    /\.(?:tsx|ts|jsx)$/i.test(entrypoint) ||
    /^\s*(?:import|export)\s/m.test(source)
  );
}

export function initializeProject(
  cwd: string,
  requestedEntrypoint?: string,
): InitializeResult {
  const packageFile = path.join(cwd, "package.json");
  if (!existsSync(packageFile)) {
    throw new Error("package.json not found. Run `i18n-keys init` from the client app folder.");
  }

  const packageJson = JSON.parse(readFileSync(packageFile, "utf8")) as {
    type?: unknown;
    scripts?: Record<string, string>;
  } & Record<string, unknown>;
  const entrypoint = resolveEntrypoint(cwd, requestedEntrypoint);
  let source = entrypoint ? readFileSync(entrypoint, "utf8") : "";
  const esm = !entrypoint || entrypointUsesEsm(entrypoint, source, packageJson.type);
  const configPath = CONFIG_NAMES
    .map((name) => path.join(cwd, name))
    .find((file) => existsSync(file));
  const configCreated = !configPath;
  const projectName = typeof packageJson.name === "string" ? packageJson.name : path.basename(cwd);
  const slug = projectName.toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/^[-_]+/, "").slice(0, 160);
  const appId = `${slug || "app"}-${randomUUID()}`;
  const srcDirectory = path.join(cwd, "src");
  const catalogName = esm ? "i18n.generated.js" : "i18n.generated.cjs";
  const runtimeCatalog = path.join("src", catalogName).replace(/\\/g, "/");
  const catalogPath = path.join(cwd, runtimeCatalog);
  const overlayEnabled = Boolean(entrypoint && esm && (packageJson.scripts?.dev || packageJson.scripts?.start));
  const include = ["src/**/*.{js,jsx,ts,tsx}"];
  for (const root of ["app", "pages", "components", "views", "client/src", "ClientApp/src", "frontend/src"]) {
    if (existsSync(path.join(cwd, root))) include.push(root + "/**/*.{js,jsx,ts,tsx}");
  }
  if (!entrypoint) include.push("*.{js,jsx,ts,tsx}");

  mkdirSync(srcDirectory, { recursive: true });
  if (configCreated) {
    writeFileSync(
      path.join(cwd, "i18n-keys.config.mjs"),
      configTemplate(runtimeCatalog, appId, projectName, include),
      "utf8",
    );
  }
  if (!existsSync(catalogPath)) {
    writeFileSync(catalogPath, EMPTY_CATALOG, "utf8");
  }

  const bootstraps: string[] = [];
  if (entrypoint && !source.includes(catalogName)) {
    const relativeCatalog = path
      .relative(path.dirname(entrypoint), catalogPath)
      .replace(/\\/g, "/");
    const importPath = relativeCatalog.startsWith(".")
      ? relativeCatalog
      : `./${relativeCatalog}`;
    const bootstrap = esm
      ? `import ${JSON.stringify(importPath)};\n`
      : `require(${JSON.stringify(importPath)});\n`;
    bootstraps.push(bootstrap);
  }
  if (
    overlayEnabled &&
    !source.includes("@sanyimah/swd-translation-checker/overlay")
  ) {
    bootstraps.push(
      'import { startTranslationDiagnosticsOverlay } from "@sanyimah/swd-translation-checker/overlay";\n' +
        "startTranslationDiagnosticsOverlay();\n",
    );
  }
  if (bootstraps.length) {
    const shebangEnd = source.startsWith("#!")
      ? source.indexOf("\n") + 1
      : 0;
    source = `${source.slice(0, shebangEnd)}${bootstraps.join("")}${source.slice(shebangEnd)}`;
    writeFileSync(entrypoint, source, "utf8");
  }

  const scripts = packageJson.scripts ?? {};
  const runner = installPrepareRunner(cwd, runtimeCatalog);
  const { hooksAdded, hooksReady, devWatchEnabled } = setupPreparationScripts(scripts, runner);
  packageJson.scripts = scripts;
  writeFileSync(packageFile, `${JSON.stringify(packageJson, null, 2)}\n`, "utf8");

  return {
    entrypoint: entrypoint ? path.relative(cwd, entrypoint) : "",
    configCreated,
    hooksAdded,
    hooksReady,
    devWatchEnabled,
    overlayEnabled,
  };
}
