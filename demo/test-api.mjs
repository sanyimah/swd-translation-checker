import { spawn } from "node:child_process";
import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { createDemoApiServer } from "./api-server.mjs";
import { openTranslationStore } from "./sqlite-store.mjs";

dotenv.config({ path: fileURLToPath(new URL("../.env", import.meta.url)) });

const appId = "demo-app";
const dbFile = fileURLToPath(new URL("./.i18n-test-db.sqlite", import.meta.url));
const seedKeys = [
  "Active",
  "Customer Information",
  "Customer Name",
  "Inactive",
  "Logout",
  "Save Changes",
  "Welcome Back",
];

const seedEntries = [
  ...seedKeys.map((key) => ({ appId, key, value: key, locale: "en" })),
  { appId, key: "Welcome Back", value: "Bon retour", locale: "fr" },
  { appId: "demo-other-app", key: "Welcome Back", value: "Welcome Back", locale: "en" },
  { appId: "demo-other-app", key: "Welcome Back", value: "Bon retour", locale: "fr" },
];

const store = await openTranslationStore(dbFile);
for (const entry of seedEntries) store.addTranslation(entry.appId, entry);

const server = createDemoApiServer(store);

const sync = process.argv.includes("--sync");
const configuredPort = Number(process.env.I18N_DEMO_API_PORT ?? 4179);
const port = sync ? 0 : configuredPort;
if (!sync && (!Number.isSafeInteger(port) || port < 0 || port > 65535)) {
  throw new Error("I18N_DEMO_API_PORT must be an integer between 0 and 65535.");
}

server.listen(port, "127.0.0.1", () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  console.log(`Local SQLite translation API listening at ${baseUrl}`);
  console.log(`Translation review: ${baseUrl}/review?appId=${encodeURIComponent(appId)}`);
  console.log(`Database: ${dbFile}`);
  console.log(`Records: ${JSON.stringify(store.counts())}`);

  if (sync) {
    const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
    const childEnv = { ...process.env, I18N_DEMO_API_URL: baseUrl };
    delete childEnv.DEEPL_API_KEY;
    const child = spawn(process.execPath, [cli, "prepare"], {
      cwd: new URL("./", import.meta.url),
      env: childEnv,
      stdio: "inherit",
    });
    child.on("error", (error) => console.error(error));
    child.on("close", (code) => {
      process.exitCode = code ?? 1;
      server.close(() => store.close());
    });
  }
});
