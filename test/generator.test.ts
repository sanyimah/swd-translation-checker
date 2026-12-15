import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { generateTranslationFiles } from "../src/generator.js";

describe("translation file generation", () => {
  it("creates locale files before checking grammar and preserves each completed translation on failure", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "i18n-keys-progress-"));
    const translationsPath = path.join(cwd, "Translations");
    const checkGrammar = vi.fn(async () => {
      expect(JSON.parse(await readFile(path.join(translationsPath, "en.json"), "utf8"))).toEqual({
        First: "First",
        Second: "Second",
      });
      expect(JSON.parse(await readFile(path.join(translationsPath, "fr.json"), "utf8"))).toEqual({});
      return { matches: [] };
    });
    const translateText = vi.fn(async (text: string, locale: string) => {
      if (locale === "zh") {
        expect(JSON.parse(await readFile(path.join(translationsPath, "fr.json"), "utf8"))).toEqual({
          First: "fr:First",
        });
        throw new Error("translation service failed");
      }
      return `${locale}:${text}`;
    });

    try {
      await expect(
        generateTranslationFiles(["Second", "First"], cwd, "Translations", {
          translateText,
          checkGrammar,
        }),
      ).rejects.toThrow("Translation failed for zh \"First\": translation service failed");

      expect(JSON.parse(await readFile(path.join(translationsPath, "fr.json"), "utf8"))).toEqual({
        First: "fr:First",
      });
      expect(JSON.parse(await readFile(path.join(translationsPath, "en.json"), "utf8"))).toEqual({
        First: "First",
        Second: "Second",
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("uses node-fetch for custom translation engines when global fetch is unavailable", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "i18n-keys-node-fetch-"));
    const previousEngine = process.env.TRANSLATE_ENGINE;
    const previousKey = process.env.TRANSLATE_KEY;
    const previousUrl = process.env.TRANSLATE_URL;
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ translatedText: "Translated" }));
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected the test server to have a TCP address.");
    }

    process.env.TRANSLATE_ENGINE = "libre";
    delete process.env.TRANSLATE_KEY;
    process.env.TRANSLATE_URL = `http://127.0.0.1:${address.port}/translate`;
    vi.stubGlobal("fetch", undefined);

    try {
      await generateTranslationFiles(["Hello"], cwd, "Translations", {
        checkGrammar: async () => ({ matches: [] }),
      });

      expect(
        JSON.parse(await readFile(path.join(cwd, "Translations", "fr.json"), "utf8")),
      ).toEqual({ Hello: "Translated" });
    } finally {
      if (previousEngine === undefined) delete process.env.TRANSLATE_ENGINE;
      else process.env.TRANSLATE_ENGINE = previousEngine;
      if (previousKey === undefined) delete process.env.TRANSLATE_KEY;
      else process.env.TRANSLATE_KEY = previousKey;
      if (previousUrl === undefined) delete process.env.TRANSLATE_URL;
      else process.env.TRANSLATE_URL = previousUrl;
      vi.unstubAllGlobals();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("uses DeepL's current POST and authorization-header API", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "i18n-keys-deepl-"));
    const previousEngine = process.env.TRANSLATE_ENGINE;
    const previousKey = process.env.TRANSLATE_KEY;
    const previousDeepLKey = process.env.DEEPL_API_KEY;
    const previousUrl = process.env.TRANSLATE_URL;
    const requests: { url: string; init?: RequestInit }[] = [];
    delete process.env.TRANSLATE_ENGINE;
    delete process.env.TRANSLATE_KEY;
    process.env.DEEPL_API_KEY = "test-key:fx";
    delete process.env.TRANSLATE_URL;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        requests.push({ url: String(input), init });
        return {
          status: 200,
          ok: true,
          text: async () =>
            JSON.stringify({ translations: [{ text: "DeepL translation" }] }),
        };
      }),
    );

    try {
      await generateTranslationFiles(["Hello"], cwd, "Translations", {
        checkGrammar: async () => ({ matches: [] }),
      });

      expect(requests).toHaveLength(6);
      expect(requests.map(({ url }) => new URL(url).hostname)).toEqual(
        Array(6).fill("api-free.deepl.com"),
      );
      expect(requests[0].url).not.toContain("auth_key");
      expect(requests[0].init?.method).toBe("POST");
      expect(requests[0].init?.headers).toMatchObject({
        Authorization: "DeepL-Auth-Key test-key:fx",
        "Content-Type": "application/json",
      });
      expect(JSON.parse(requests[0].init?.body as string)).toEqual({
        text: ["Hello"],
        source_lang: "EN",
        target_lang: "FR",
      });
      expect(
        JSON.parse(await readFile(path.join(cwd, "Translations", "fr.json"), "utf8")),
      ).toEqual({ Hello: "DeepL translation" });
      expect(
        JSON.parse(await readFile(path.join(cwd, "Translations", "pt.json"), "utf8")),
      ).toEqual({ Hello: "DeepL translation" });
    } finally {
      if (previousEngine === undefined) delete process.env.TRANSLATE_ENGINE;
      else process.env.TRANSLATE_ENGINE = previousEngine;
      if (previousKey === undefined) delete process.env.TRANSLATE_KEY;
      else process.env.TRANSLATE_KEY = previousKey;
      if (previousDeepLKey === undefined) delete process.env.DEEPL_API_KEY;
      else process.env.DEEPL_API_KEY = previousDeepLKey;
      if (previousUrl === undefined) delete process.env.TRANSLATE_URL;
      else process.env.TRANSLATE_URL = previousUrl;
      vi.unstubAllGlobals();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("stops translating when DeepL reports its quota has been exceeded", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "i18n-keys-deepl-quota-"));
    const previousEngine = process.env.TRANSLATE_ENGINE;
    const previousKey = process.env.TRANSLATE_KEY;
    const previousUrl = process.env.TRANSLATE_URL;
    process.env.TRANSLATE_ENGINE = "deepl";
    process.env.TRANSLATE_KEY = "test-key:fx";
    delete process.env.TRANSLATE_URL;
    const fetchMock = vi.fn(async () => ({
      status: 456,
      ok: false,
      text: async () => JSON.stringify({ message: "Quota exceeded" }),
    }));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", fetchMock);

    try {
      await expect(
        generateTranslationFiles(["Hello"], cwd, "Translations", {
          checkGrammar: async () => ({ matches: [] }),
        }),
      ).resolves.toBeUndefined();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining("remaining translations are left missing"),
      );
    } finally {
      if (previousEngine === undefined) delete process.env.TRANSLATE_ENGINE;
      else process.env.TRANSLATE_ENGINE = previousEngine;
      if (previousKey === undefined) delete process.env.TRANSLATE_KEY;
      else process.env.TRANSLATE_KEY = previousKey;
      if (previousUrl === undefined) delete process.env.TRANSLATE_URL;
      else process.env.TRANSLATE_URL = previousUrl;
      vi.unstubAllGlobals();
      warning.mockRestore();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("creates per-locale files, preserves existing translations, and only translates missing entries", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "i18n-keys-generate-"));
    const translationsPath = path.join(cwd, "Translations");
    await mkdir(translationsPath);
    await writeFile(
      path.join(translationsPath, "fr.json"),
      JSON.stringify({ Save: "Enregistrer" }),
    );
    const translateText = vi.fn(async (text: string, locale: string) => `${locale}:${text}`);
    const checkGrammar = vi.fn(async () => ({ matches: [] }));

    try {
      await generateTranslationFiles(
        ["Save", "Cancel", "Save"],
        cwd,
        "Translations",
        { translateText, checkGrammar },
      );

      expect(JSON.parse(await readFile(path.join(translationsPath, "en.json"), "utf8"))).toEqual({
        Cancel: "Cancel",
        Save: "Save",
      });
      expect(JSON.parse(await readFile(path.join(translationsPath, "fr.json"), "utf8"))).toEqual({
        Cancel: "fr:Cancel",
        Save: "Enregistrer",
      });
      expect(JSON.parse(await readFile(path.join(translationsPath, "zh.json"), "utf8"))).toEqual({
        Cancel: "zh:Cancel",
        Save: "zh:Save",
      });
      const runtimeCatalog = await readFile(
        path.join(cwd, "src", "i18n.generated.js"),
        "utf8",
      );
      expect(runtimeCatalog).toContain('"fr"');
      expect(runtimeCatalog).toContain('"Save": "Enregistrer"');
      expect(translateText).toHaveBeenCalledTimes(11);
      expect(checkGrammar).toHaveBeenCalledTimes(2);
      expect(checkGrammar).toHaveBeenCalledWith("Cancel", "en-GB");
      expect(checkGrammar).toHaveBeenCalledWith("Save", "en-GB");

      translateText.mockClear();
      checkGrammar.mockClear();
      await generateTranslationFiles(
        ["Save", "Cancel"],
        cwd,
        "Translations",
        { translateText, checkGrammar },
      );
      expect(translateText).not.toHaveBeenCalled();
      expect(checkGrammar).not.toHaveBeenCalled();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("reviews English (en-GB) before translation and applies corrections automatically", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "i18n-keys-grammar-"));
    const checkGrammar = vi.fn(async (text: string, language: string) => ({
      matches:
        language === "en-GB" && text === "Color"
          ? [
              {
                message: "British English spelling",
                offset: 0,
                length: 5,
                replacements: [{ value: "Colour" }],
              },
            ]
          : [],
    }));
    const translateText = vi.fn(async (text: string, locale: string) => `${locale}:${text}`);

    try {
      await generateTranslationFiles(["Color"], cwd, "Translations", {
        translateText,
        checkGrammar,
      });

      expect(checkGrammar).toHaveBeenCalledTimes(1);
      expect(checkGrammar).toHaveBeenCalledWith("Color", "en-GB");
      expect(translateText).toHaveBeenCalledWith("Colour", "fr");
      expect(
        JSON.parse(await readFile(path.join(cwd, "Translations", "en.json"), "utf8")),
      ).toEqual({ Color: "Colour" });
      expect(
        JSON.parse(await readFile(path.join(cwd, "Translations", "fr.json"), "utf8")),
      ).toEqual({ Color: "fr:Colour" });
      expect(
        JSON.parse(await readFile(path.join(cwd, "Translations", "es.json"), "utf8")),
      ).toEqual({ Color: "es:Colour" });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("skips abbreviation corrections during English grammar review", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "i18n-keys-grammar-abbrev-"));
    const checkGrammar = vi.fn(async (text: string, language: string) => ({
      matches:
        language === "en-GB" && text === "API color"
          ? [
              {
                message: "Abbreviation suggestion",
                offset: 0,
                length: 3,
                replacements: [{ value: "Api" }],
              },
              {
                message: "British English spelling",
                offset: 4,
                length: 5,
                replacements: [{ value: "colour" }],
              },
            ]
          : [],
    }));
    const translateText = vi.fn(async (text: string, locale: string) => `${locale}:${text}`);

    try {
      await generateTranslationFiles(["API color"], cwd, "Translations", {
        translateText,
        checkGrammar,
      });

      expect(translateText).toHaveBeenCalledWith("API colour", "fr");
      expect(
        JSON.parse(await readFile(path.join(cwd, "Translations", "en.json"), "utf8")),
      ).toEqual({ "API color": "API colour" });
      expect(
        JSON.parse(await readFile(path.join(cwd, "Translations", "fr.json"), "utf8")),
      ).toEqual({ "API color": "fr:API colour" });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
