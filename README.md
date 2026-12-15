# @sanyimah/swd-translation-checker

**Internal distribution only.** Version 0.1.28 bundles the company DeepL
credential in `dist/.env.deepl`. Anyone with the archive or installed files
can recover the key and charge requests to the company account. Keep the
GitHub package private. Do not commit archives, serve `node_modules` as static
files, or copy the entire package into a frontend build.

Run `npm publish` from this repository with lifecycle scripts enabled.
The pack hook reads `DEEPL_API_KEY` from the publishing environment or the
repository's ignored `.env`. Only that setting is staged, then the temporary
file is removed after packing. After an interrupted pack, run
`node scripts/package-deepl.cjs clean`. Rotate a shared key by publishing a
new version, updating consumers and revoking the old credential.

Local generation uses an explicit key first. During `prepare`, custom
`adapter.syncSources` implementations such as StudioLane's .NET sync process
can inherit the bundled fallback as `DEEPL_API_KEY`. Use only trusted adapters.
The standard HTTP adapter does not forward this key to a remote API.

Set up runtime translations for a JavaScript or TypeScript app, scan its `src/`
folder for existing `t("...")` calls, and generate per-language catalogs.
Optional API preparation submits source keys and pulls approved app-scoped
catalogs from your translation service.

## Features

- The `init` setup scans only existing direct `t("...")` calls under `src/`.
- Exports `t()` and `setLocale()` from the package runtime entrypoint.
- Detects the browser language and falls back to English, then to the original
  key when no English value exists.
- Adds preparation hooks to `dev`, `start`, `build`, `serve`, and `preview`
  without replacing their commands.
- During preparation, rewrites eligible plain JSX child text as `t()` calls
  and adds a runtime import in ES modules. Set `I18N_AUTO_WRAP=false` to disable
  automatic source edits. Files with conflicting bindings or parse errors are skipped.
- Reports dynamic key usages that cannot be resolved statically.
- Adds a localhost development overlay for spelling, grammar, and unwrapped
  user-facing strings in JSX/TSX, with source locations and suggestions.
- Writes `Translations/en.json`, `fr.json`, `zh.json`, `es.json`, `de.json`,
  `it.json`, and `pt.json`.
- Preserves existing translations and translates only missing entries.
- Submits source-key inventories separately from translation values; API-backed
  apps receive only approved translations.
- Archives keys missing from a complete source scan without deleting their
  translations or existing draft records.
- Prompts before applying grammar suggestions.

## Requirements

- Node.js 16 or later.
- Internet access when generating translations or checking grammar.

## Install

Run this from the client app folder (the folder containing its `package.json`):

```sh
npm install @sanyimah/swd-translation-checker@latest
```

With npm lifecycle scripts enabled, installation sets up source sync even
without a standard entrypoint. It also imports the generated runtime catalog
when it detects a conventional `src/main.*` or `src/index.*`. If install
scripts are disabled, run `npx i18n-keys init` once.

If npm reports a peer-dependency resolution error, retry with:

```sh
npm install @sanyimah/swd-translation-checker@latest --legacy-peer-deps
```

## Quick start

```sh
npm install @sanyimah/swd-translation-checker@latest
```

The package's npm postinstall automatically creates
`i18n-keys.config.mjs` with a stable app ID, adds the generated-catalog bootstrap
to a detected entrypoint under `src/`, and prepares existing app scripts.
Run the usual app command, such as `npm run dev` or `npm start`. Installation
sets up the config and hooks. Database access begins when preparation runs.

### ReviewDesk through SQL Server

For a registered application, paste the ReviewDesk token into the client
app's ignored `.env.local` or `.env` next to package.json.

```dotenv
TRANSLATIONS_API_TOKEN=your-reviewdesk-token
```

The CLI looks up the application ID by the token's SHA-256 digest. If you
also supply `I18N_APP_ID`, it must match. The installer creates
`prepare-translations.mjs`. The startup, build and preview hooks call it
automatically. Development scripts including `dev`, `start` and `studio`
also rescan on source changes. On failed sync the runner warns and uses
the last local catalog or English fallback. Run `npx i18n-keys prepare`
directly for a strict check with a nonzero exit on failure.

The token contains no database address or SQL login. Provision SQL access
once on the machine or build agent. Use an environment variable named
`TRANSLATIONS_DB_CONNECTION_STRING` or `ConnectionStrings__Translations`,
or put the setting below in `~/.swd-translation-checker/.env`. The CLI checks
shell variables, project .env.local and .env first. With a token and no HTTP
URL, it also checks the project's Bff/.env (including a sibling Bff for
client, ClientApp, frontend or web) before using the home directory file.
Never prefix secrets with VITE_. Start ReviewDesk once to create schema v1.

```dotenv
TRANSLATIONS_DB_CONNECTION_STRING="Server=db.example.com;Database=Translations;User Id=translator;Password=REPLACE_ME;Encrypt=True"
```

Use the same database and default schema as ReviewDesk's
`ConnectionStrings__Translations`. The client may have its own SQL login.
On Windows, `Integrated Security=True` uses Windows PowerShell and SqlClient.
Limit database access to trusted machines and grant only required operations.
No HTTP URL or .NET project is needed in the client.

1. With a project or environment SQL connection and no supplied token,
   preparation can register a new app automatically under its generated ID
   or `I18N_APP_ID`. A supplied token must already belong to a registered app.
2. For a new app the CLI keeps its registration token in a per-app file in
   `~/.swd-translation-checker`. For an already registered ID on another machine
   set `TRANSLATIONS_API_TOKEN` to that app's current token in the private
   environment. A mismatched credential stops synchronization.
3. Sources and locations are saved before DeepL runs. Check **Applications**
   in ReviewDesk, select the app and choose **English** and **Approved**.
   For a target language select **Pending**. DeepL failure leaves English
   sources available. Complete scans archive missing keys. Empty scans,
   read failures and scans with invalid keys cannot archive sources.
4. Only approved translations are loaded into the runtime on the next
   preparation. The review action itself does not trigger a client rebuild.
   Missing drafts are sent to DeepL automatically and can incur charges.

Upgrading preserves existing config files. Generated configs with
a SQL connection automatically use ReviewDesk during preparation. Custom
adapters such as the demo's .NET sync still take precedence. The old
`SwdTranslationCatalogs` table is left intact. The next scan submits current
sources. Local locale files are regenerated from approved values, so back up
manual edits first. Previous machine-generated values do not count as approvals.

### Other modes

- Without a SQL Server connection, `TRANSLATIONS_API_URL` enables the HTTP API.
  Set `TRANSLATIONS_API_TOKEN` if required by that API.
- With neither setting, a dedicated SQLite cache is created automatically at
   `Translations/.swd.sqlite`. Use a local path such as
   `TRANSLATIONS_DB_CONNECTION_STRING=file:./cache/translations.sqlite` to
   relocate it. Use a dedicated file with a single writer.

Local SQLite generation uses DeepL directly without review. If DeepL fails,
missing translations fall back to English until the next preparation.

The package wraps `npm run dev` with the original dev command plus a source
watcher; the original command is retained as an internal npm script. When a
`.js`, `.jsx`, `.ts`, or `.tsx` file changes under `src/`, the watcher repeats
the preparation flow and updates the runtime catalog for normal hot reload.
The generated app ID can be overridden with `I18N_APP_ID`. If the
entrypoint is not detected, specify it with
`npx i18n-keys init --entry src/path/to/main.tsx`.

For ESM projects with a `dev` script, setup also adds a development-only source
diagnostics overlay to the detected entrypoint. On localhost, a floating status
bar reports spelling, grammar, and unwrapped user-facing strings found in JSX/TSX
files; opening it shows suggestions, the source line, and a link to the file in
VS Code. Spelling and grammar checks use the configured `LANGUAGETOOL_URL` (or
LanguageTool's public service by default), so source text is sent there during
development. Issues can be ignored and restored from the overlay; ignored issue
locations are remembered in the browser's local storage. The diagnostics server
listens on `127.0.0.1:43771`.

You can also run `npx i18n-keys init` manually to apply or retry setup.

Import the runtime in the components where translations are needed:

```tsx
import { t, setLocale } from "@sanyimah/swd-translation-checker/runtime";

export function SaveButton() {
  return <button>{t("Save")}</button>;
}

setLocale("fr"); // optional: override browser language
```

CommonJS projects can load the same runtime with
`const { t, setLocale } = require("@sanyimah/swd-translation-checker/runtime");`.

The runtime recognizes `en`, `fr`, `zh`, `es`, `de`, `it`, and `pt` (including
regional browser tags such as `fr-CA`). Unsupported locales use English.
`init` does not add or rewrite `t()` calls or translate raw JSX text.

The npm lifecycle hooks prepare catalogs before the matching commands.
During `npm run dev`, source changes trigger the same preparation. To watch separately, run
`npx i18n-keys watch`. To generate local drafts directly:

```powershell
$env:DEEPL_API_KEY = "your-deepl-key"
```

```sh
npx i18n-keys generate
```

`generate` scans `src/**/*.{js,jsx,ts,tsx}` and, in an initialized project,
collects only direct `t("...")` calls. It does not collect plain JSX text,
attributes, `i18n.t()`, or translation hooks. It creates one JSON file per
locale in `Translations/` and updates the generated runtime catalog module in
`src/`. English text is used as the key in every locale file, and as the value
in `en.json`.
The output directory and locale files are created before grammar or translation
requests start, then updated after each reviewed English string and each
completed translation. DeepL is the default provider for this explicit local
generation command. Set `DEEPL_API_KEY` in the shell or app's secret store to
override the bundled key. Free keys use DeepL's free endpoint automatically.
`TRANSLATE_KEY` remains an alias for direct DeepL generation. Other providers
can be selected explicitly with `TRANSLATE_ENGINE`, `TRANSLATE_KEY`, and
optionally `TRANSLATE_URL`. Use `--skip-translation` to use English
placeholders. Grammar corrections are applied only when selected.

For a shared API workflow, DeepL-generated text is a draft until a translator
approves it. A remote API server needs its own DeepL configuration.
Existing approved values are not overwritten by new drafts.

## Configure

`npx i18n-keys init` creates `i18n-keys.config.mjs`. It scans direct `t()` calls
in `src/` and includes an optional generic API adapter using
`TRANSLATIONS_API_URL`. The initializer assigns a stable app ID; override it
with `I18N_APP_ID` if needed. Customize the paths, endpoints, or request and
response callbacks for a different API. The generated default uses the same
contract as the local SQLite demo:

```js
export default {
  appId: "your-generated-stable-app-id",
  include: ["src/**/*.{js,jsx,ts,tsx}"],
  exclude: ["**/*.test.*", "**/*.stories.*", "**/*.generated.*"],
  functions: ["t"],
  hooks: [],
  i18nObjects: [],
  transComponents: [],
  dynamicKeys: "warn",
  translationsDir: "Translations",
  runtimeCatalog: "src/i18n.generated.js",
  api: process.env.TRANSLATIONS_API_URL
    ? {
        baseUrl: process.env.TRANSLATIONS_API_URL,
        getUrl: (id) => `/generics/translations/${encodeURIComponent(id)}`,
        postUrl: (id) => `/generics/translations/${encodeURIComponent(id)}`,
        sourcesUrl: (id) => `/generics/translations/${encodeURIComponent(id)}/sources`,
        buildSourcesPayload: (keys, appId) => ({ appId, keys }),
        buildPayload: (keys, appId, catalog) => ({
          appId,
          strings: keys.map((key) => ({
            key,
            translations: Object.fromEntries(
              Object.entries(catalog)
                .filter(([, values]) => typeof values[key] === "string")
                .map(([locale, values]) => [locale, values[key]]),
            ),
          })),
        }),
      }
    : undefined,
};
```

The CLI also supports TypeScript and JSON config files. Local generation
requires a DeepL key; API preparation is skipped until an API URL is configured.

## Usage

```sh
# Generate or update locale JSON files.
npx i18n-keys generate

# Submit source keys, pull approved translations, and archive removed keys.
npx i18n-keys prepare

# Skip translation requests and use English placeholders.
npx i18n-keys generate --skip-translation

# Scan and list discovered text without translating.
npx i18n-keys scan

# Optional: preview plain JSX text conversion; add --apply to rewrite source files.
npx i18n-keys convert
npx i18n-keys convert --apply

# Compare scanned keys with the API.
npx i18n-keys check
```

`convert` only rewrites JSX text inside files where it can identify an existing
translation function, such as a named `t` import or a configured hook (by
default, `useTranslation`). It does not add imports or hook bindings, and it
skips `<Trans>`, code-like elements, JSX attributes, and text without a
recognized binding. It previews changes by default; run `generate` after
applying conversions to create or update locale files.

`generate` uses DeepL by default and LanguageTool for grammar checks. Set
`DEEPL_API_KEY` to override the company default. Use `TRANSLATE_ENGINE`,
`TRANSLATE_KEY`, and optionally `TRANSLATE_URL` only when intentionally using a
different provider. `check` compares scanned keys with the API. `sync` remains
the legacy explicit registration command. In the approval-based workflow,
`prepare` submits a complete source inventory and replaces local catalogs with
approved API values; it never sends local translations. Configure
`sourcesUrl`/`buildSourcesPayload` and `parseCatalog` for APIs with custom
request or response formats.

Use `i18n-keys scan --json scan-report.json` to export discovered keys,
source locations, and unresolved dynamic usages. API adapters can opt in to
source locations through the third argument of `buildSourcesPayload`. The
default source snapshot still contains the app ID and keys.

## Key detection

The default scanner recognizes calls to `t`, `i18n.t`, and `i18next.t`,
including `t` or `i18n` obtained from `useTranslation()`. The config generated
by `init` deliberately narrows extraction to direct `t()` calls. Plain JSX
child text is not included in scan results unless the separate `convert
--apply` command is used. JSX attributes and `<Trans i18nKey="...">` are not
currently extracted.

Static string literals, string concatenations, arrays of keys, and both
branches of a conditional expression are collected. Expressions that depend
on runtime values are reported as dynamic usages. For dynamic keys, declare
the possible keys on the same line or the line above:

```ts
// i18n-keys: "Active", "Inactive"
t(status);
```

Translation strings containing brace placeholders such as `({0} item)` are
ignored rather than exported as incomplete keys.

Add `// i18n-keys-ignore` on a translation call or the line immediately above
it to omit that call from scanning. `dynamicKeys` controls whether unresolved
dynamic usages are warnings, errors, or ignored. `ignoreDynamic` can also
filter dynamic usages by regular expression.

## Options

```text
--config <file>   Use a specific config file
--entry <path>    App entrypoint relative to the project root (init)
--translations-dir <dir> Output directory for generated locale files
--yes             (sync --apply) Skip the confirmation prompt
--skip-translation Use English text for missing locale values
--since <ref>     Scan only files changed since a git ref
--staged          Scan only git-staged files
--apply           (convert) Rewrite source; (sync) Send registration requests; otherwise dry run
--limit <n>       (sync) Register at most n missing keys
--mock            Use the local JSON mock instead of the configured API
--fail-on-missing Exit 1 if keys are still missing afterwards (see below)
--json <file>     Write a JSON report
--export-missing <file> Write missing keys as locale dictionaries
--list            (scan) Print each discovered key
--locations       (scan --list) Show file and line for each key
--filter <text>   (scan --list) Show only keys containing text
--verbose         Don't truncate long lists
```

`--staged` and `--since` limit the source scan.

`prepare` runs automatically before `dev`, `start`, `build`, `serve`, and
`preview`. The selected backend determines whether approval is required.
API-backed source reconciliation requires a
complete, successful scan; `--since` and `--staged` are rejected for `prepare`.

### Exit codes

| Code | Meaning |
| ---- | ------- |
| 0 | Success |
| 1 | Key errors, dynamic-key errors, failed registrations, or declined confirmation |
| 2 | Usage, config, git, or fetch error |

## Configure a shared translations API

The optional API adapter connects to a service that you provide. The toolkit
does not create or host a production API or database. For approval-based
translation workflows, configure a source-inventory endpoint with
`sourcesUrl`/`buildSourcesPayload`, and a GET endpoint returning only approved
locale dictionaries. The API should keep drafts out of that GET response.
Legacy GET/POST adapters remain supported, but retain their existing push
behavior unless they implement source reconciliation.

### 1. Configure each application

Install creates `i18n-keys.config.mjs` with a stable app ID and generic API
callbacks. The app ID can be overridden with `I18N_APP_ID`. Set the service
URL and optional bearer token in the app's `.env`:

```env
TRANSLATIONS_API_URL=https://translations.example.com
TRANSLATIONS_API_TOKEN=replace-with-a-secret-token
```

```js
export default {
  appId: "customer-portal-prod",
  projectName: "Customer Portal",
  api: {
    baseUrl: process.env.TRANSLATIONS_API_URL,
    headers: () => ({
      Authorization: `Bearer ${process.env.TRANSLATIONS_API_TOKEN}`,
    }),
    getUrl: (appId) => `/v1/apps/${encodeURIComponent(appId)}/translations`,
    postUrl: (appId) => `/v1/apps/${encodeURIComponent(appId)}/translations`,
    sourcesUrl: (appId) => `/v1/apps/${encodeURIComponent(appId)}/sources`,
    buildSourcesPayload: (keys, appId) => ({ appId, keys }),
    buildPayload: (keys, appId, catalog) => ({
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
};
```

The GET endpoint should return this app's locale dictionaries, for example:

```json
{
  "en": {
    "Save": "Save",
    "cumbersome": "cumbersome"
  }
}
```

`prepare` submits the current keys to `PUT sourcesUrl`, optionally requests
missing drafts from `POST draftsUrl`, then replaces local catalogs and the
runtime catalog with the approved dictionaries returned by `getUrl`. Keys
absent from this complete inventory should be soft-archived by the API, not
deleted. Configure `parseCatalog(body)` when your GET response uses another
shape. `buildSourcesPayload(keys, appId)` controls the source-only PUT body.
The separate `buildPayload`/`postUrl` callbacks are retained for legacy
registration and explicit `sync`.

Existing project configs are preserved during package updates. To use this
workflow in an already initialized app, add `sourcesUrl` and
`buildSourcesPayload` and implement the matching full-inventory API endpoint.
Add `draftsUrl` if the API should generate missing translations after each
source sync.

### 2. Keep source inventory, drafts, and approvals separate

The API owns translation lifecycle and the DeepL credential. A relational model
can use:

```text
strings
  id | source_text                 UNIQUE(source_text)

translations
  id | string_id | locale | value UNIQUE(string_id, locale, value)

app_strings
  app_id | string_id | status | last_seen_at | archived_at
  UNIQUE(app_id, string_id)

app_translations
  app_id | string_id | locale | translation_id
  UNIQUE(app_id, string_id, locale)

translation_drafts
  app_id | string_id | locale | value | status | created_at | reviewed_at
  UNIQUE(app_id, string_id, locale)
```

`PUT sourcesUrl` accepts the complete set of source keys for one app. Mark keys
missing from a successful full snapshot as archived/inactive, but preserve their
source text, translations, and drafts. `prepare` rejects partial scans
and skips archiving when the scan is empty or has errors. Restoring a key should
reactivate its existing record.

DeepL output belongs in `translation_drafts`, not `app_translations`. The
review workflow can generate drafts, approve or reject them, and must keep
approved values unchanged until an explicit approval. The catalog GET endpoint
returns only approved values for active keys. Keep source strings and
translations app-scoped where needed; never delete globally shared translations
when one app archives a key. Include context in the source identity when
identical text can have different meanings.

Do not treat `appId` by itself as authorization: authenticate the caller and
verify that its credentials are allowed to read or write that app. Store
`DEEPL_API_KEY` on the remote API server (ideally in a secret manager). The demo
server is local-only and intentionally has no authentication; do not deploy it
as-is.

### 3. Prepare and review translations

Run commands from the application folder so its config and `.env` are loaded:

```sh
# Submit source inventory and pull approved translations; no DeepL calls here.
npx i18n-keys prepare

# Explicit local generation uses the company key unless overridden.
npx i18n-keys generate
```

For the API workflow, `prepare` runs automatically before app commands and when
the source watcher detects changes. It uploads source keys only, pulls approved
translations, and archives absent keys. Reviewers can generate DeepL drafts and
approve translations separately. SQL Server review works independently of the HTTP API.

### 4. Try the local SQLite review API

This repository includes a local SQLite-backed API and review page for
prototyping. It listens only on `127.0.0.1`; it is for single-process
development, not production authentication, multi-instance writes, or
deployment. Put the DeepL key in a `.env` file at the repository root, then
start the API. The `.env` file should contain:

```dotenv
DEEPL_API_KEY=your-deepl-key
```

The `.env` file is ignored by Git. Start the API with:

```powershell
npm run demo:api
```

The API listens at `http://127.0.0.1:4179`, stores data in the ignored
`demo/.i18n-test-db.sqlite` file, and serves the review UI at
`http://127.0.0.1:4179/review?appId=demo-app`. Set
`TRANSLATIONS_API_URL=http://127.0.0.1:4179` in an app's `.env`, then run
`npm run dev`. The app submits keys and pulls approved translations; it never
receives the DeepL key. Reviewers can generate drafts and approve/reject each
locale in the review page. A deployed shared service still needs authentication
and a server-side secret manager.

The demo review API uses `PUT /generics/translations/:appId/sources` for a full
source snapshot, `POST /generics/translations/:appId/drafts` to create DeepL
drafts, `GET /generics/translations/:appId/review` to inspect the queue, and
`POST /generics/translations/:appId/review` with `key`, `locale`, and
`action: "approve" | "reject"` to review a draft.

The API endpoints are also available directly:

```powershell
Invoke-RestMethod http://127.0.0.1:4179/generics/translations/demo-app/review
```

Restarting the server preserves source, approved, archived, and draft records.
Run `npm run demo` to build and exercise source submission against the local
API. This demo uses one local SQLite file and a server-provided DeepL key; it
does not yet provide a remotely hosted shared service.

If you already have a client implementation instead of an HTTP API, configure
`adapter` with `fetchExisting(appId)` and `register(keys, appId)`; see the
exported `ApiAdapter` type.
