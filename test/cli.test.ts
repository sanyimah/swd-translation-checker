import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { OVERLAY_PORT } from "../src/diagnostics-shared.js";

const cliPath = path.resolve(process.cwd(), "dist/cli.js");
const postinstallPath = path.resolve(process.cwd(), "scripts/postinstall.cjs");
const scratchDirectories: string[] = [];

function createScratchProject(): string {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "i18n-keys-cli-"));
  scratchDirectories.push(cwd);
  mkdirSync(path.join(cwd, "ClientApp", "src"), { recursive: true });
  writeFileSync(
    path.join(cwd, "ClientApp", "src", "app.js"),
    't("Save");\nt("Cancel");\n',
  );
  writeFileSync(
    path.join(cwd, "i18n-keys.config.json"),
    JSON.stringify({
      appId: "test",
      include: ["ClientApp/src/**/*.{js,jsx,ts,tsx}"],
    }),
  );
  writeFileSync(
    path.join(cwd, ".i18n-keys-mock.json"),
    JSON.stringify({ keys: [] }),
  );
  return cwd;
}

function runCli(cwd: string, args: string[], env: Record<string, string> = {}) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [cliPath, ...args], {
        cwd,
        env: { ...process.env, ...env },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.once("error", reject);
      child.once("close", (status) => resolve({ status, stdout, stderr }));
    },
  );
}

function runPostinstall(appDirectory: string) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [postinstallPath], {
        cwd: process.cwd(),
        env: { ...process.env, INIT_CWD: appDirectory },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.once("error", reject);
      child.once("close", (status) => resolve({ status, stdout, stderr }));
    },
  );
}

afterAll(() => {
  for (const directory of scratchDirectories) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("CLI", () => {
  it("scans the default src tree without a config file", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "i18n-keys-no-config-"));
    scratchDirectories.push(cwd);
    mkdirSync(path.join(cwd, "src"), { recursive: true });
    writeFileSync(
      path.join(cwd, "src", "app.jsx"),
      'export default function App(){ const { t } = useTranslation(); return <button>{t("Save")}</button>; }',
    );

    const result = await runCli(cwd, ["scan", "--list"]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('"Save"');
  });

  it("generates per-locale files without API configuration when the scan is empty", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "i18n-keys-generate-cli-"));
    scratchDirectories.push(cwd);
    mkdirSync(path.join(cwd, "src"));

    const result = await runCli(cwd, ["generate"]);

    expect(result.status).toBe(0);
    expect(
      ["en", "fr", "zh", "es", "de", "it", "pt"].map((locale) =>
        readFileSync(path.join(cwd, "Translations", `${locale}.json`), "utf8"),
      ),
    ).toEqual(Array(7).fill("{}\n"));
  });

  it("wraps JSX, retries placeholders and restores cached DeepL results without further calls", async () => {
    const cwd = createScratchProject();
    const file = path.join(cwd, "ClientApp/src/Button.tsx");
    writeFileSync(file, '"use client";\nexport const Button = () => <button>Submit</button>;');
    writeFileSync(path.join(cwd, ".env"), "TRANSLATIONS_DB_CONNECTION_STRING=file:./store/cache.sqlite\n");
    mkdirSync(path.join(cwd, "Translations"));
    const french = path.join(cwd, "Translations/fr.json");
    writeFileSync(french, JSON.stringify({ Save: "Save", Cancel: "Annuler" }));
    writeFileSync(path.join(cwd, "mock.cjs"), `
      global.fetch = async (url, init) => {
        const { text, target_lang } = JSON.parse(init.body);
        require("node:fs").appendFileSync("calls", "x");
        const result = text[0] === "Submit" ? "Submit" : target_lang + text[0];
        return { ok: true, status: 200, text: async () => JSON.stringify({ translations: [{text:result}] }) };
      };
    `);
    const env = { NODE_OPTIONS: "--require=./mock.cjs", DEEPL_API_KEY: "test:fx" };
    const first = await runCli(cwd, ["prepare"], env);
    expect(first.stderr).toBe("");
    expect(first.status).toBe(0);
    const wrapped = readFileSync(file, "utf8");
    expect(wrapped).toContain('<button>{t("Submit")}</button>');
    expect(wrapped).toMatch(/^"use client";\s*import \{ t \}/);
    expect(readFileSync(path.join(cwd, "store/cache.sqlite"), "utf8")).toMatch(/^SQLite/);
    writeFileSync(french, "{}");
    expect((await runCli(cwd, ["prepare"], env)).status).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(wrapped);
    expect(JSON.parse(readFileSync(french, "utf8"))).toEqual({
      Save: "FRSave", Cancel: "Annuler", Submit: "Submit",
    });
    expect(readFileSync(path.join(cwd, "calls"), "utf8")).toHaveLength(17);
  });

  it("uses the SQL Server connection from .env and keeps it out of generated files", async () => {
    const cwd = createScratchProject();
    const driver = JSON.stringify(path.resolve("node_modules/mssql"));
    writeFileSync(path.join(cwd, ".env"), "TRANSLATIONS_DB_CONNECTION_STRING=Server=localhost;Database=Demo;User Id=demo;Password=private-demo\n");
    writeFileSync(path.join(cwd, "mock.cjs"), `
      const sql = require(${driver});
      sql.ConnectionPool.prototype.connect = async function() {
        if (this.config.database !== "Demo") throw Error("Wrong database");
      };
      sql.ConnectionPool.prototype.close = async function() {};
      sql.Request.prototype.query = async function(query) {
        const params = this.parameters;
        const fs = require("node:fs");
        if (params.appId.value !== "test") throw Error("Wrong application");
        if (params.snapshot) {
          fs.writeFileSync("sources.json", params.snapshot.value);
          return {};
        }
        if (params.drafts) {
          fs.appendFileSync("drafts.log", params.drafts.value);
          return {recordset:[{created:JSON.parse(params.drafts.value).length}]};
        }
        return {recordset:[
          {key:"Save", locale:"en", status:"approved", value:"Save"},
          {key:"Cancel", locale:"en", status:"approved", value:"Cancel"},
          {key:"Save", locale:"fr", status:"approved", value:"Enregistrer"},
          {key:"Cancel", locale:"fr", status:"pending", value:null},
        ]};
      };
      global.fetch = async (_, init) => {
        if (!require("node:fs").existsSync("sources.json")) throw Error("Source sync must come first");
        return {ok:true,status:200,text:async ()=>JSON.stringify({
          translations:JSON.parse(init.body).text.map(text => ({text:"Draft " + text}))
        })};
      };
    `);
    const result = await runCli(cwd, ["prepare"], {
      NODE_OPTIONS: "--require=./mock.cjs", DEEPL_API_KEY: "test:fx",
      TRANSLATIONS_API_TOKEN: "", HOME: cwd, USERPROFILE: cwd,
    });
    expect(result.status, result.stderr).toBe(0);
    const saved = readFileSync(path.join(cwd, "sources.json"), "utf8");
    expect(JSON.parse(saved)).toEqual(expect.arrayContaining([
      expect.objectContaining({key:"Save"}), expect.objectContaining({key:"Cancel"}),
    ]));
    const drafts = readFileSync(path.join(cwd, "drafts.log"), "utf8");
    expect(drafts).toContain("Draft Save");
    expect(drafts).not.toContain('"locale":"fr"');
    expect(JSON.parse(readFileSync(path.join(cwd, "Translations/fr.json"), "utf8"))).toEqual({Save:"Enregistrer"});
    expect(saved + result.stdout + result.stderr + readFileSync(path.join(cwd, "src/i18n.generated.js"), "utf8")).not.toContain("private-demo");
  });

  it("uses English placeholders when --skip-translation is provided", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "i18n-keys-skip-translation-"));
    scratchDirectories.push(cwd);
    mkdirSync(path.join(cwd, "src"), { recursive: true });
    writeFileSync(path.join(cwd, "src", "app.ts"), 't("NASA");\n');

    const result = await runCli(cwd, ["generate", "--skip-translation"]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Auto-translation disabled");
    expect(result.stdout).not.toContain("Translation setup:");
    expect(
      JSON.parse(readFileSync(path.join(cwd, "Translations", "fr.json"), "utf8")),
    ).toEqual({ NASA: "NASA" });
  });

  it("previews JSX conversion by default and rewrites only with --apply", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "i18n-keys-convert-cli-"));
    scratchDirectories.push(cwd);
    const sourceFile = path.join(cwd, "src", "profile.tsx");
    mkdirSync(path.dirname(sourceFile), { recursive: true });
    const source = `function Profile() {
  const { t } = useTranslation();
  return <p>Your name</p>;
}
`;
    writeFileSync(sourceFile, source);

    const preview = await runCli(cwd, ["convert"]);

    expect(preview.status).toBe(0);
    expect(preview.stdout).toContain('"Your name"');
    expect(readFileSync(sourceFile, "utf8")).toBe(source);

    const applied = await runCli(cwd, ["convert", "--apply"]);

    expect(applied.status).toBe(0);
    expect(readFileSync(sourceFile, "utf8")).toContain('<p>{t("Your name")}</p>');
  });

  it("sets up runtime catalogs and npm hooks without rewriting translation calls", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "i18n-keys-init-"));
    scratchDirectories.push(cwd);
    mkdirSync(path.join(cwd, "src"), { recursive: true });
    const entrypoint = path.join(cwd, "src", "main.jsx");
    const appSource = 'import App from "./App.jsx";\ncreateRoot().render(<App />);\n';
    writeFileSync(entrypoint, appSource);
    writeFileSync(
      path.join(cwd, "src", "App.jsx"),
      'export default function App(){ i18n.t("Ignore"); return <button>Raw text {t("Save")}</button>; }\n',
    );
    writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({
        name: "test-client",
        type: "module",
        scripts: { dev: "vite", build: "vite build", predev: "echo preparing" },
      }),
    );

    const result = await runCli(cwd, ["init"]);
    const config = readFileSync(path.join(cwd, "i18n-keys.config.mjs"), "utf8");
    const updatedPackage = JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf8"));
    const updatedEntrypoint = readFileSync(entrypoint, "utf8");

    expect(result.status).toBe(0);
    expect(config).toContain('include: ["src/**/*.{js,jsx,ts,tsx}"]');
    expect(config).toContain('functions: ["t"]');
    expect(config).toContain("hooks: []");
    expect(config).toContain("i18nObjects: []");
    expect(config).toContain('translationsDir: "Translations"');
    expect(config).toContain("process.env.TRANSLATIONS_API_URL");
    expect(config).toContain("process.env.TRANSLATIONS_DB_CONNECTION_STRING");
    expect(config).toContain("buildPayload:");
    expect(config).toMatch(/const appId = process\.env\.I18N_APP_ID \|\| "test-client-[0-9a-f-]+";/);
    expect(updatedEntrypoint).toContain('import "./i18n.generated.js";');
    expect(updatedEntrypoint).toContain(
      'import { startTranslationDiagnosticsOverlay } from "@sanyimah/swd-translation-checker/overlay";',
    );
    expect(updatedEntrypoint).toContain(
      "startTranslationDiagnosticsOverlay();",
    );
    expect(updatedEntrypoint).toContain(appSource);
    expect(updatedPackage.scripts.dev).toBe("i18n-keys dev");
    expect(updatedPackage.scripts["i18n-keys:dev:original"]).toBe("vite");
    expect(readFileSync(path.join(cwd, "src", "App.jsx"), "utf8")).toContain(
      't("Save")',
    );
    expect(updatedPackage.scripts.predev).toBe("echo preparing && node prepare-translations.mjs");
    expect(updatedPackage.scripts.prebuild).toBe("node prepare-translations.mjs");
    expect(updatedPackage.scripts.prestart).toBeUndefined();
    expect(
      readFileSync(path.join(cwd, "src", "i18n.generated.js"), "utf8"),
    ).toContain("__SWD_TRANSLATION_CATALOGS__");

    const scan = await runCli(cwd, ["scan", "--list"]);
    expect(scan.status).toBe(0);
    expect(scan.stdout).toContain('"Save"');
    expect(scan.stdout).not.toContain('"Ignore"');
    expect(scan.stdout).not.toContain('"Raw text"');

    const secondRun = await runCli(cwd, ["init"]);
    expect(secondRun.status).toBe(0);
    expect(
      JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf8")).scripts
        .predev,
    ).toBe("echo preparing && node prepare-translations.mjs");
    expect(
      JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf8")).scripts[
        "i18n-keys:dev:original"
      ],
    ).toBe("vite");
    expect(
      readFileSync(entrypoint, "utf8").match(
        /startTranslationDiagnosticsOverlay\(\);/g,
      ),
    ).toHaveLength(1);
  }, 15000);

  it("runs the original dev command alongside the source translation watcher", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "i18n-keys-dev-watch-"));
    scratchDirectories.push(cwd);
    mkdirSync(path.join(cwd, "src"), { recursive: true });
    writeFileSync(path.join(cwd, "src", "main.jsx"), 't("Hello");\n');
    writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({
        name: "test-client",
        type: "module",
        scripts: {
          dev: 'node -e "console.log(\'APP_STARTED\'); setTimeout(() => process.exit(0), 3000)"',
        },
      }),
    );

    const initialized = await runCli(cwd, ["init"]);
    expect(initialized.status).toBe(0);

    const occupiedPort = createServer();
    await new Promise<void>((resolve, reject) => {
      occupiedPort.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EADDRINUSE") resolve();
        else reject(error);
      });
      occupiedPort.listen(OVERLAY_PORT, "127.0.0.1", resolve);
    });
    try {
      const result = await runCli(cwd, ["dev"]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("APP_STARTED");
      expect(result.stdout).toContain("Watching src/ for translation strings");
      expect(result.stderr + result.stdout).toContain("Source key syncing will continue.");
    } finally {
      if (occupiedPort.listening) {
        await new Promise<void>((resolve, reject) => occupiedPort.close((error) => error ? reject(error) : resolve()));
      }
    }
  }, 15000);

  it("initializes CommonJS entrypoints with a CommonJS catalog", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "i18n-keys-init-cjs-"));
    scratchDirectories.push(cwd);
    mkdirSync(path.join(cwd, "src"), { recursive: true });
    writeFileSync(path.join(cwd, "src", "main.cjs"), 'require("./app.cjs");\n');
    writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({
        name: "test-client",
        type: "module",
        scripts: {
          start: "node src/main.cjs",
          prestart: "npm run prepare-client && i18n-keys generate",
        },
      }),
    );

    const result = await runCli(cwd, ["init"]);
    const config = readFileSync(path.join(cwd, "i18n-keys.config.mjs"), "utf8");

    expect(result.status).toBe(0);
    expect(config).toContain('runtimeCatalog: "src/i18n.generated.cjs"');
    expect(readFileSync(path.join(cwd, "src", "main.cjs"), "utf8")).toContain(
      'require("./i18n.generated.cjs");',
    );
    expect(readFileSync(path.join(cwd, "src", "main.cjs"), "utf8")).not.toContain(
      "@sanyimah/swd-translation-checker/overlay",
    );
    expect(
      readFileSync(path.join(cwd, "src", "i18n.generated.cjs"), "utf8"),
    ).toContain("__SWD_TRANSLATION_CATALOGS__");
    expect(
      JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf8")).scripts
        .prestart,
    ).toBe("npm run prepare-client && node prepare-translations.mjs");
  });

  it("automatically configures the client app during npm postinstall", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "i18n-keys-postinstall-"));
    scratchDirectories.push(cwd);
    mkdirSync(path.join(cwd, "src"), { recursive: true });
    writeFileSync(path.join(cwd, "src", "main.jsx"), 'import App from "./App.jsx";\n');
    writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({
        name: "test-client",
        type: "module",
        scripts: { dev: "vite", start: "vite preview" },
      }),
    );

    const result = await runPostinstall(cwd);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Automatic setup completed");
    const initializedPackage = JSON.parse(
      readFileSync(path.join(cwd, "package.json"), "utf8"),
    );
    expect(initializedPackage.scripts.dev).toBe("i18n-keys dev");
    expect(initializedPackage.scripts["i18n-keys:dev:original"]).toBe("vite");
    expect(initializedPackage.scripts.predev).toBe("node prepare-translations.mjs");
    expect(initializedPackage.scripts.prestart).toBe("node prepare-translations.mjs");
    expect(readFileSync(path.join(cwd, "prepare-translations.mjs"), "utf8")).toContain("spawnSync");
    expect(
      readFileSync(path.join(cwd, "src", "main.jsx"), "utf8"),
    ).toContain('import "./i18n.generated.js";');
    const configSource = readFileSync(
      path.join(cwd, "i18n-keys.config.mjs"),
      "utf8",
    );
    expect(configSource).toContain('include: ["src/**/*.{js,jsx,ts,tsx}"]');
    expect(configSource).toContain("buildSourcesPayload: (keys, appId) => ({ appId, keys })");
    expect(configSource).toContain("draftsUrl: (id) => `/generics/translations/${encodeURIComponent(id)}/drafts`");
  });

  it("upgrades hooks only once and scans apps without a standard entrypoint", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "reviewdesk-client-"));
    scratchDirectories.push(cwd);
    mkdirSync(path.join(cwd, "app"));
    writeFileSync(path.join(cwd, "app/page.tsx"), 'export const Page = () => <h1>{t("Orders")}</h1>');
    writeFileSync(path.join(cwd, "package.json"), JSON.stringify({scripts:{
      start:"craco start", prestart:"node setup.js && i18n-keys prepare",
      studio:"vite", build:"vite build", prebuild:"node prepare-translations.mjs",
    }}));
    for (let i = 0; i < 2; i++) expect((await runPostinstall(cwd)).status).toBe(0);
    const { scripts } = JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf8"));
    expect(scripts.prestart).toBe("node setup.js && node prepare-translations.mjs");
    expect(scripts.start).toBe("i18n-keys dev start");
    expect(scripts["i18n-keys:start:original"]).toBe("craco start");
    expect(scripts.prestudio).toBe("node prepare-translations.mjs");
    expect(scripts.prebuild).toBe("node prepare-translations.mjs");
    const result = await runCli(cwd, ["prepare"], {
      TRANSLATIONS_API_TOKEN:"fake-test-token", TRANSLATIONS_API_URL:"",
      TRANSLATIONS_DB_CONNECTION_STRING:"", ConnectionStrings__Translations:"",
      HOME:cwd, USERPROFILE:cwd,
    });
    expect(result.stdout).toContain("1 unique keys");
    expect(result.stderr).toContain("no SQL connection");
    expect(result.stdout).not.toContain("SQLite");
  });

  it("submits a complete source inventory and replaces local catalogs with approved values", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "i18n-keys-approved-prepare-"));
    scratchDirectories.push(cwd);
    mkdirSync(path.join(cwd, "src"), { recursive: true });
    writeFileSync(path.join(cwd, "src", "app.ts"), 't("Save");\nt("Cancel");\n');
    const requests: { method: string; url: string; body?: unknown }[] = [];
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method ?? "", url: req.url ?? "", body });
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.method === "GET") {
        res.end(JSON.stringify({
          en: { Save: "Save", Cancel: "Cancel" },
          fr: { Save: "Enregistrer" },
        }));
      } else {
        res.end(JSON.stringify({ active: 2, archived: ["Removed"] }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test API address");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      writeFileSync(
        path.join(cwd, "i18n-keys.config.mjs"),
        `export default {
          appId: "test-app",
          api: {
            baseUrl: ${JSON.stringify(baseUrl)},
            getUrl: (id) => \`/v1/apps/\${encodeURIComponent(id)}/translations\`,
            sourcesUrl: (id) => \`/v1/apps/\${encodeURIComponent(id)}/sources\`,
            draftsUrl: (id) => \`/v1/apps/\${encodeURIComponent(id)}/drafts\`,
          },
        };`,
      );
      mkdirSync(path.join(cwd, "Translations"));
      writeFileSync(
        path.join(cwd, "Translations", "fr.json"),
        JSON.stringify({ Save: "Old approval", Removed: "À supprimer" }),
      );

      const result = await runCli(cwd, ["prepare"]);
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(result.stdout).toContain("Submitted 2 source key(s) for translation review.");
      expect(requests.map(({ method }) => method)).toEqual(["PUT", "POST", "GET"]);
      expect(requests[0].body).toMatchObject({
        appId: "test-app",
        keys: expect.arrayContaining(["Cancel", "Save"]),
      });
      expect((requests[0].body as { keys: string[] }).keys).toHaveLength(2);
      expect(requests[0].url).toBe("/v1/apps/test-app/sources");
      expect(requests[1].url).toBe("/v1/apps/test-app/drafts");
      expect(requests[1].body).toEqual({ appId: "test-app" });
      expect(JSON.parse(readFileSync(path.join(cwd, "Translations", "fr.json"), "utf8"))).toEqual({
        Save: "Enregistrer",
      });
      expect(readFileSync(path.join(cwd, "src", "i18n.generated.js"), "utf8")).toContain(
        '"fr": {\n    "Save": "Enregistrer"',
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it("pulls API translations, generates missing files, and pushes source keys during prepare", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "i18n-keys-prepare-api-"));
    scratchDirectories.push(cwd);
    mkdirSync(path.join(cwd, "src"), { recursive: true });
    writeFileSync(path.join(cwd, "src", "app.ts"), 't("NASA");\n');
    const received: unknown[] = [];
    const server = createServer(async (req, res) => {
      if (req.url === "/grammar") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ matches: [] }));
        return;
      }
      if (req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ en: { NASA: "NASA" }, fr: { NASA: "NASA from API" } }));
        return;
      }
      if (req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += chunk;
        received.push(JSON.parse(body));
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test API address");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      writeFileSync(
        path.join(cwd, "i18n-keys.config.mjs"),
        `export default {
          appId: "test-app",
          api: {
            baseUrl: ${JSON.stringify(baseUrl)},
            getUrl: (id) => \`/v1/apps/\${encodeURIComponent(id)}/translations\`,
            postUrl: (id) => \`/v1/apps/\${encodeURIComponent(id)}/translations\`,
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
          },
        };`,
      );
      mkdirSync(path.join(cwd, "Translations"));
      for (const locale of ["en", "fr", "zh", "es", "de", "it", "pt"]) {
        writeFileSync(
          path.join(cwd, "Translations", `${locale}.json`),
          JSON.stringify({ NASA: "NASA" }),
        );
      }

      const result = await runCli(cwd, ["prepare"], {
        LANGUAGETOOL_URL: `${baseUrl}/grammar`,
      });

      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(result.stdout).toContain("Pulled API translations into Translations.");
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        appId: "test-app",
        strings: [
          {
            key: "NASA",
            translations: { en: "NASA", fr: "NASA from API" },
          },
        ],
      });
      expect(
        JSON.parse(readFileSync(path.join(cwd, "Translations", "fr.json"), "utf8")),
      ).toEqual({ NASA: "NASA from API" });
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it("passes fail-on-missing after successfully registering all missing keys", async () => {
    const cwd = createScratchProject();
    const result = await runCli(cwd, [
      "sync",
      "--mock",
      "--apply",
      "--yes",
      "--fail-on-missing",
    ]);

    expect(result.status).toBe(0);
    expect(
      JSON.parse(
        readFileSync(path.join(cwd, ".i18n-keys-mock.json"), "utf8"),
      ).keys,
    ).toEqual(["Cancel", "Save"]);
    expect(result.stdout).toContain("All missing keys were registered.");
  });

  it("exports missing keys to the configured locale dictionaries using the mock database", async () => {
    const cwd = createScratchProject();
    const mockFile = path.join(cwd, ".i18n-keys-mock.json");
    const initialMock = JSON.stringify({
      en: { Save: "Save" },
      fr: { Save: "Enregistrer" },
    });
    writeFileSync(mockFile, initialMock);

    const result = await runCli(cwd, [
      "check",
      "--mock",
      "--export-missing",
      "untranslated.json",
    ]);

    expect(result.status).toBe(0);
    const exported = JSON.parse(
      readFileSync(path.join(cwd, "untranslated.json"), "utf8"),
    );
    expect(exported).toEqual({
      en: { Cancel: "Cancel" },
      fr: { Cancel: "" },
      zh: { Cancel: "" },
      es: { Cancel: "" },
      de: { Cancel: "" },
      it: { Cancel: "" },
      pt: { Cancel: "" },
    });
    expect(readFileSync(mockFile, "utf8")).toBe(initialMock);
  });

  it("fails a dry run while missing keys remain and performs no writes", async () => {
    const cwd = createScratchProject();
    const result = await runCli(cwd, [
      "sync",
      "--mock",
      "--fail-on-missing",
    ]);

    expect(result.status).toBe(1);
    expect(
      JSON.parse(
        readFileSync(path.join(cwd, ".i18n-keys-mock.json"), "utf8"),
      ).keys,
    ).toEqual([]);
  });

  it("fails when --limit leaves keys unregistered", async () => {
    const cwd = createScratchProject();
    const result = await runCli(cwd, [
      "sync",
      "--mock",
      "--apply",
      "--yes",
      "--fail-on-missing",
      "--limit",
      "1",
    ]);

    expect(result.status).toBe(1);
    expect(
      JSON.parse(
        readFileSync(path.join(cwd, ".i18n-keys-mock.json"), "utf8"),
      ).keys,
    ).toHaveLength(1);
  });

  it("fails when a registration fails", async () => {
    const cwd = createScratchProject();
    const server = createServer((req, res) => {
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ en: {} }));
        return;
      }
      res.writeHead(500);
      res.end("registration rejected");
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected the test server to have a TCP address.");
      }
      writeFileSync(
        path.join(cwd, "i18n-keys.config.mjs"),
        `export default {
          appId: "test",
          include: ["ClientApp/src/**/*.js"],
          api: {
            baseUrl: "http://127.0.0.1:${address.port}",
            getUrl: () => "/translations",
            postUrl: "/translations",
            buildPayload: (keys) => ({ keys }),
          },
        };`,
      );
      const result = await runCli(cwd, [
        "sync",
        "--config",
        "i18n-keys.config.mjs",
        "--apply",
        "--yes",
        "--fail-on-missing",
      ]);

      expect(result.status).toBe(1);
      expect(result.stdout).toContain("Failed:");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it.each([
    ["--staged", "--staged"],
    ["--since", "--since", "HEAD"],
  ])("returns one git error line for %s outside a repository", async (_name, ...gitArgs) => {
    const cwd = createScratchProject();
    const result = await runCli(cwd, [
      "scan",
      ...gitArgs,
      "--config",
      "i18n-keys.config.json",
    ]);

    expect(result.status).toBe(2);
    const lines = result.stderr.trim().split(/\r?\n/);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("--staged/--since need a git repository with git installed");
    expect(lines[0].toLowerCase()).not.toContain("usage:");
  });
});
