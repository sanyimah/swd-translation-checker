import { createServer } from "node:http";
import { translateWithDeepL } from "./deepl.mjs";
import { REVIEW_DASHBOARD_HTML } from "./review-page.mjs";

const TARGET_LOCALES = ["fr", "zh", "es", "de", "it", "pt"];

function respond(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  request.setEncoding("utf8");
  let raw = "";
  for await (const chunk of request) {
    raw += chunk;
    if (raw.length > 1_000_000) throw new Error("Request body exceeds 1 MB.");
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("Expected a JSON request body.");
  }
}

export function createDemoApiServer(store, { translateText = translateWithDeepL } = {}) {
  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (request.method === "GET" && url.pathname === "/review") {
        response.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        response.end(REVIEW_DASHBOARD_HTML);
        return;
      }
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts.length < 3 || parts[0] !== "generics" || parts[1] !== "translations") {
        return respond(response, 404, { error: "Unknown endpoint or app" });
      }

      let appId;
      try {
        appId = decodeURIComponent(parts[2]);
      } catch {
        return respond(response, 400, { error: "Invalid app ID." });
      }
      if (!appId) return respond(response, 400, { error: "App ID is required." });
      const endpoint = parts[3] ?? "";

      if (request.method === "GET" && !endpoint) {
        return respond(response, 200, store.getAppTranslations(appId));
      }
      if (request.method === "GET" && endpoint === "review") {
        return respond(response, 200, { appId, strings: store.getReviewQueue(appId) });
      }
      if (request.method === "PUT" && endpoint === "sources") {
        const payload = await readJson(request);
        if (payload?.appId !== appId || !Array.isArray(payload.keys)) {
          return respond(response, 400, { error: "Expected matching appId and a keys array." });
        }
        const result = store.syncSourceKeys(appId, payload.keys);
        return respond(response, 200, { appId, ...result });
      }
      if (request.method === "POST" && endpoint === "drafts") {
        const queue = store.getReviewQueue(appId);
        const created = [];
        for (const entry of queue) {
          if (entry.status !== "active") continue;
          for (const locale of TARGET_LOCALES) {
            const existing = entry.drafts.find((draft) => draft.locale === locale);
            if (
              entry.approved.some((translation) => translation.locale === locale) ||
              existing?.status === "pending"
            ) continue;
            const value = await translateText(entry.key, locale);
            store.createDraft(appId, { key: entry.key, locale, value });
            created.push({ key: entry.key, locale });
          }
        }
        return respond(response, 201, { appId, draftsCreated: created });
      }
      if (request.method === "POST" && endpoint === "review") {
        const payload = await readJson(request);
        if (
          payload?.appId !== appId ||
          typeof payload.key !== "string" ||
          typeof payload.locale !== "string" ||
          (payload.value !== undefined &&
            (typeof payload.value !== "string" || !payload.value.trim())) ||
          !["approve", "reject"].includes(payload.action)
        ) {
          return respond(response, 400, {
            error: "Expected matching appId, key, locale, and approve/reject action.",
          });
        }
        store.reviewDraft(appId, payload);
        return respond(response, 200, { appId, key: payload.key, locale: payload.locale, status: payload.action === "approve" ? "approved" : "rejected" });
      }
      if (request.method === "POST" && !endpoint) {
        const payload = await readJson(request);
        if (payload?.appId !== appId || !Array.isArray(payload.strings)) {
          return respond(response, 400, { error: "Expected matching appId and a strings array." });
        }
        let registeredCount = 0;
        for (const item of payload.strings) {
          if (
            !item ||
            typeof item.key !== "string" ||
            !item.key.trim() ||
            !item.translations ||
            typeof item.translations !== "object" ||
            Array.isArray(item.translations) ||
            !Object.keys(item.translations).length ||
            Object.entries(item.translations).some(
              ([locale, value]) => !/^[a-zA-Z0-9-]+$/.test(locale) || typeof value !== "string",
            )
          ) {
            return respond(response, 400, { error: "Each string needs a key and locale-to-string translations." });
          }
        }
        for (const { key, translations } of payload.strings) {
          for (const [locale, value] of Object.entries(translations)) {
            const result = store.addTranslation(appId, { key, value, locale });
            if (result.status === "registered") registeredCount += 1;
          }
        }
        if (!registeredCount) return respond(response, 409, { error: "Translations already existed." });
        return respond(response, 201, { appId, registeredTranslations: registeredCount });
      }
      return respond(response, 404, { error: "Unknown endpoint or method." });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = /DEEPL_API_KEY/.test(message)
        ? 503
        : /request body|source keys|empty source scan|inactive source key|pending translation draft|Draft action|Reviewed translation/.test(message)
          ? 400
          : 502;
      return respond(response, status, { error: message });
    }
  });
}
