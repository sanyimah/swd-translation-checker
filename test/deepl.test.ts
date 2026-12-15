import { describe, expect, it, vi } from "vitest";
import { translateWithDeepL } from "../demo/deepl.mjs";

describe("demo DeepL proxy", () => {
  it("uses the server key and maps supported target locales", async () => {
    const previousFetch = globalThis.fetch;
    const previousKey = process.env.DEEPL_API_KEY;
    process.env.DEEPL_API_KEY = "server-secret:fx";
    const requests: { url: string; init?: RequestInit }[] = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), init });
      return new Response(
        JSON.stringify({ translations: [{ text: "Bonjour" }] }),
        { status: 200 },
      );
    });

    try {
      await expect(translateWithDeepL("Hello", "fr")).resolves.toBe("Bonjour");
      expect(requests[0].url).toBe("https://api-free.deepl.com/v2/translate");
      expect(requests[0].init?.headers).toMatchObject({
        Authorization: "DeepL-Auth-Key server-secret:fx",
      });
      expect(JSON.parse(requests[0].init?.body as string)).toMatchObject({
        text: ["Hello"],
        source_lang: "EN",
        target_lang: "FR",
      });
    } finally {
      globalThis.fetch = previousFetch;
      if (previousKey === undefined) delete process.env.DEEPL_API_KEY;
      else process.env.DEEPL_API_KEY = previousKey;
    }
  });

  it("fails clearly when the server key is missing", async () => {
    await expect(translateWithDeepL("Hello", "fr", "")).rejects.toThrow(
      "DEEPL_API_KEY to be set on the translation API server",
    );
  });
});
