// Windows integration test. Requires a built package, SQL Server LocalDB and
// the ReviewDesk checkout. Only the new, randomly named test database is used.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { openReviewConnection } from "../dist/review-connection.js";

const schema = readFileSync(process.argv[2] ?? "../ERDMS-REVIEW/Bff/Storage/SqlServer.cs", "utf8")
  .match(/private const string ServerSchema = """([\s\S]*?)""";/)[1];
const name = "SwdTest_" + randomUUID().replaceAll("-", "");
const connect = db => "Server=(localdb)\\MSSQLLocalDB;Database=" + db + ";Integrated Security=True;TrustServerCertificate=True;Connect Timeout=45";
const master = await openReviewConnection(connect("master"));
const db = await openReviewConnection(connect(name));
const cwd = mkdtempSync(path.join(tmpdir(), "swd-review-"));
const file = rel => path.join(cwd, rel);
const token = randomUUID();
const env = { ...process.env, INIT_CWD: cwd, ConnectionStrings__Translations: connect(name),
  NODE_OPTIONS: "--require=./provider.cjs", DEEPL_API_KEY: "local-test:fx" };
for (const key of ["TRANSLATIONS_API_URL", "TRANSLATIONS_DB_CONNECTION_STRING", "I18N_APP_ID", "TRANSLATIONS_API_TOKEN"]) delete env[key];
function run(script, args = [], extra = {}) {
  const result = spawnSync(process.execPath, [path.resolve(script), ...args], {
    cwd, encoding: "utf8", env: { ...env, ...extra }, windowsHide: true,
  });
  if (result.status !== 0) throw new Error(result.stderr || result.error?.message);
  console.log(result.stdout.trim(), result.stderr.trim());
}
async function counts() {
  return (await db.query("SELECT COUNT(*) AS total FROM app_translations WHERE app_id='test-app'", {}))[0].total;
}
let created = false;
try {
  await master.query("CREATE DATABASE [" + name + "]", {});
  created = true;
  await db.query(schema, {});
  await db.query("INSERT INTO registered_applications (app_id, name, token_hash) VALUES ('test-app','Review test',CONVERT(binary(32),@digest,2))",
    {digest:createHash("sha256").update(token).digest("hex")});
  writeFileSync(file("package.json"), JSON.stringify({ name: "sample", type:"module", scripts: { dev: "vite" } }));
  mkdirSync(file("src"));
  writeFileSync(file("src/main.jsx"), 'export const App = () => <button>{t("Save")}{t("Café")}{t("")}</button>;');
  writeFileSync(file(".env.local"), "TRANSLATIONS_API_TOKEN=" + token + "\n");
  mkdirSync(file("node_modules/@sanyimah"), {recursive:true});
  symlinkSync(process.cwd(), file("node_modules/@sanyimah/swd-translation-checker"), "junction");
  writeFileSync(file("provider.cjs"), `
    global.fetch = async (_, options) => process.env.QUOTA
      ? { ok:false, status:456, text:async()=>"" }
      : { ok:true, status:200, text:async()=>JSON.stringify({
          translations:JSON.parse(options.body).text.map(text => ({text: "Draft " + text}))
        }) };
  `);
  run("scripts/postinstall.cjs");
  const prepare = extra => run(file("prepare-translations.mjs"), [], extra);
  prepare({ QUOTA: "1" });
  assert.equal(await counts(), 2);
  assert.equal(JSON.parse(readFileSync(file("Translations/en.json"))).Save, "Save");
  prepare();
  assert.equal(await counts(), 14);
  assert(!readFileSync(file("src/i18n.generated.js"), "utf8").includes("Draft"));
  await db.query("UPDATE r SET status='approved' FROM translation_reviews r JOIN translations t ON r.translation_id=t.id WHERE t.locale='fr';", {});
  prepare();
  assert.equal(await counts(), 14);
  assert.equal(JSON.parse(readFileSync(file("Translations/fr.json")))["Café"], "Draft Café");
  assert.throws(() => run("dist/cli.js", ["prepare"], { TRANSLATIONS_API_TOKEN: randomUUID() }), /could not match TRANSLATIONS_API_TOKEN/);
  prepare({ I18N_APP_ID: "wrong-app" });
  assert.equal(JSON.parse(readFileSync(file("Translations/fr.json"))).Save, "Draft Save");
  writeFileSync(file("src/main.jsx"), 'export const App = () => <button>{t("Save")}</button>;');
  prepare();
  assert.deepEqual(JSON.parse(readFileSync(file("Translations/fr.json"))), {Save:"Draft Save"});
  assert.equal((await db.query("SELECT COUNT(*) AS total FROM app_strings WHERE status='archived'", {}))[0].total, 1);
  console.log("ReviewDesk SQL Server integration passed.");
} finally {
  if (created) await master.query("DROP DATABASE [" + name + "]", {});
  rmSync(cwd, { recursive:true, force:true });
}
