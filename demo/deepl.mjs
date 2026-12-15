import nodeFetch from "node-fetch";

export async function translateWithDeepL(text, target, apiKey = process.env.DEEPL_API_KEY) {
  if (!apiKey?.trim()) {
    throw new Error("DeepL requires DEEPL_API_KEY to be set on the translation API server.");
  }

  const endpoint = apiKey.trim().endsWith(":fx")
    ? "https://api-free.deepl.com"
    : "https://api.deepl.com";
  const targetLanguage = target === "zh"
    ? "ZH"
    : target === "pt"
      ? "PT-PT"
      : target.toUpperCase();
  const fetcher = typeof globalThis.fetch === "function" ? globalThis.fetch : nodeFetch;
  const response = await fetcher(`${endpoint}/v2/translate`, {
    method: "POST",
    headers: {
      Authorization: `DeepL-Auth-Key ${apiKey.trim()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      text: [text],
      source_lang: "EN",
      target_lang: targetLanguage,
    }),
  });
  const responseText = await response.text();
  let body;
  try {
    body = responseText ? JSON.parse(responseText) : {};
  } catch {
    throw new Error(`Invalid DeepL response (HTTP ${response.status}).`);
  }
  if (!response.ok) {
    const detail = typeof body.message === "string" ? `: ${body.message}` : "";
    throw new Error(`DeepL translation failed (HTTP ${response.status})${detail}`);
  }
  const translatedText = body.translations?.[0]?.text;
  if (typeof translatedText !== "string" || !translatedText.trim()) {
    throw new Error("DeepL returned an empty or invalid translation.");
  }
  return translatedText;
}
