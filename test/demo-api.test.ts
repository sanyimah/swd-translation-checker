import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import fetch from "node-fetch";
import { createDemoApiServer } from "../demo/api-server.mjs";
import { REVIEW_DASHBOARD_HTML } from "../demo/review-page.mjs";
import { openTranslationStore } from "../demo/sqlite-store.mjs";

async function withStore(run: (store: Awaited<ReturnType<typeof openTranslationStore>>, file: string) => Promise<void>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "i18n-keys-sqlite-"));
  const file = path.join(directory, "translations.sqlite");
  const store = await openTranslationStore(file);
  try {
    await run(store, file);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
}

async function withApi(
  translateText: (key: string, locale: string) => Promise<string>,
  run: (
    baseUrl: string,
    store: Awaited<ReturnType<typeof openTranslationStore>>,
  ) => Promise<void>,
) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "i18n-keys-api-"));
  const store = await openTranslationStore(path.join(directory, "translations.sqlite"));
  const server = createDemoApiServer(store, { translateText });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test API address");
    await run(`http://127.0.0.1:${address.port}`, store);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
}

describe("local SQLite API store", () => {
  it("serves a syntactically valid review dashboard that renders translations as text", () => {
    const script = REVIEW_DASHBOARD_HTML.match(/<script>([\s\S]*)<\/script>/)?.[1];
    if (!script) throw new Error("Missing review dashboard script.");
    expect(() => new Function(script)).not.toThrow();
    expect(script).toContain("textContent");
    expect(script).not.toContain("innerHTML");
  });

  it("shares identical source and translation records while isolating app GET results", async () => {
    await withStore(async (store, file) => {
      const first = store.addTranslation("app-one", {
        key: "cumbersome",
        value: "lourd",
        locale: "fr",
      });
      const second = store.addTranslation("app-two", {
        key: "cumbersome",
        value: "lourd",
        locale: "fr",
      });

      expect(second).toMatchObject({
        status: "registered",
        stringId: first.stringId,
        translationId: first.translationId,
      });
      expect(store.counts()).toEqual({
        strings: 1,
        translations: 1,
        appStrings: 2,
        appTranslations: 2,
      });
      expect(store.getAppTranslations("app-one")).toEqual({
        fr: { cumbersome: "lourd" },
      });
      expect(store.getAppTranslations("app-two")).toEqual({
        fr: { cumbersome: "lourd" },
      });

      const reopened = await openTranslationStore(file);
      try {
        expect(reopened.getAppTranslations("app-two")).toEqual({
          fr: { cumbersome: "lourd" },
        });
      } finally {
        reopened.close();
      }
    });
  });

  it("stores different translations as variants and rejects an app's duplicate locale entry", async () => {
    await withStore(async (store) => {
      store.addTranslation("app-one", {
        key: "cumbersome",
        value: "lourd",
        locale: "fr",
      });
      store.addTranslation("app-two", {
        key: "cumbersome",
        value: "encombrant",
        locale: "fr",
      });
      const duplicate = store.addTranslation("app-one", {
        key: "cumbersome",
        value: "lourd",
        locale: "fr",
      });

      expect(store.counts()).toEqual({
        strings: 1,
        translations: 2,
        appStrings: 2,
        appTranslations: 2,
      });
      expect(duplicate).toEqual({ status: "duplicate" });
      expect(store.getAppTranslations("app-one")).toEqual({
        fr: { cumbersome: "lourd" },
      });
      expect(store.getAppTranslations("app-two")).toEqual({
        fr: { cumbersome: "encombrant" },
      });
    });
  });

  it("lets one app link a source string to multiple locales", async () => {
    await withStore(async (store) => {
      store.addTranslation("app-one", {
        key: "cumbersome",
        value: "cumbersome",
        locale: "en",
      });
      store.addTranslation("app-one", {
        key: "cumbersome",
        value: "lourd",
        locale: "fr",
      });

      expect(store.counts()).toMatchObject({ strings: 1, translations: 2 });
      expect(store.getAppTranslations("app-one")).toEqual({
        en: { cumbersome: "cumbersome" },
        fr: { cumbersome: "lourd" },
      });
    });
  });

  it("archives keys absent from a complete source snapshot without deleting translations", async () => {
    await withStore(async (store) => {
      store.addTranslation("app-one", {
        key: "Old label",
        value: "Ancien libellé",
        locale: "fr",
      });
      store.syncSourceKeys("app-one", ["Old label", "Current label"]);
      const result = store.syncSourceKeys("app-one", ["Current label"]);

      expect(result).toEqual({ active: 1, archived: ["Old label"] });
      expect(store.getAppTranslations("app-one")).toEqual({
        en: { "Current label": "Current label" },
      });
      expect(store.getReviewQueue("app-one")).toEqual([
        {
          key: "Current label",
          status: "active",
          approved: [{ locale: "en", value: "Current label" }],
          drafts: [],
        },
        {
          key: "Old label",
          status: "archived",
          approved: [
            { locale: "en", value: "Old label" },
            { locale: "fr", value: "Ancien libellé" },
          ],
          drafts: [],
        },
      ]);

      store.syncSourceKeys("app-one", ["Old label", "Current label"]);
      expect(store.getAppTranslations("app-one").fr).toEqual({
        "Old label": "Ancien libellé",
      });
    });
  });

  it("keeps DeepL drafts out of the app catalog until a reviewer approves them", async () => {
    await withApi(async (key, locale) => `${locale}:${key}`, async (baseUrl, store) => {
      const route = `${baseUrl}/generics/translations/review-app`;
      const sourceResponse = await fetch(`${route}/sources`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appId: "review-app", keys: ["Hello"] }),
      });
      expect(sourceResponse.status).toBe(200);
      store.addTranslation("review-app", { key: "Hello", value: "Hallo", locale: "de" });

      const draftResponse = await fetch(`${route}/drafts`, { method: "POST" });
      expect(draftResponse.status).toBe(201);
      const created = await draftResponse.json();
      expect(created.draftsCreated).toContainEqual({ key: "Hello", locale: "fr" });
      expect(created.draftsCreated).not.toContainEqual({ key: "Hello", locale: "de" });

      const beforeApproval = await fetch(route);
      expect(await beforeApproval.json()).toEqual({
        en: { Hello: "Hello" },
        de: { Hello: "Hallo" },
      });

      const reviewResponse = await fetch(`${route}/review`);
      const queue = await reviewResponse.json();
      expect(queue.strings[0].drafts).toContainEqual(
        expect.objectContaining({ locale: "fr", value: "fr:Hello", status: "pending" }),
      );

      const approvalResponse = await fetch(`${route}/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          appId: "review-app",
          key: "Hello",
          locale: "fr",
          action: "approve",
          value: "Bonjour!",
        }),
      });
      expect(approvalResponse.status).toBe(200);
      const afterApproval = await fetch(route);
      expect(await afterApproval.json()).toEqual({
        en: { Hello: "Hello" },
        de: { Hello: "Hallo" },
        fr: { Hello: "Bonjour!" },
      });
    });
  });
});
