import type { ApiAdapter, BatchOutcome, HttpApiConfig, HttpResponseLike, SourceLocation } from "./types.js";
import { parseExisting } from "./parse.js";
import { parseTranslationCatalog } from "./catalog.js";
import nodeFetch from "node-fetch";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const joinUrl = (base: string, p: string) => base.replace(/\/+$/, "") + "/" + p.replace(/^\/+/, "");

export function createHttpAdapter(cfg: HttpApiConfig): ApiAdapter {
  if (!cfg.baseUrl) throw new Error("API configuration requires a baseUrl.");
  const baseUrl = new URL(cfg.baseUrl);
  if (!["http:", "https:"].includes(baseUrl.protocol) || baseUrl.search || baseUrl.hash) {
    throw new Error("API baseUrl must be an HTTP(S) URL without a query or fragment.");
  }

  const retries = cfg.retries ?? 2;
  const delay = cfg.retryDelayMs ?? 500;
  const timeoutMs = cfg.timeoutMs ?? 15_000;
  const batchSize = cfg.batchSize ?? 1;
  const concurrency = cfg.concurrency ?? 3;

  for (const [name, value, minimum] of [["retries", retries, 0], ["concurrency", concurrency, 1]] as const) {
    if (!Number.isSafeInteger(value) || value < minimum) {
      throw new Error(`API ${name} must be an integer greater than or equal to ${minimum}.`);
    }
  }
  if (batchSize !== undefined && (!Number.isSafeInteger(batchSize) || batchSize < 1)) {
    throw new Error("API batchSize must be an integer greater than or equal to 1.");
  }

  const postPath = (appId: string) =>
    typeof cfg.postUrl === "function" ? cfg.postUrl(appId) : (cfg.postUrl ?? "/Generics/TranslationRequests");
  const sourcesPath = cfg.sourcesUrl;

  async function resolveHeaders(): Promise<Record<string, string>> {
    return typeof cfg.headers === "function" ? await cfg.headers() : (cfg.headers ?? {});
  }

  // GET retries network errors and 429/5xx; mutations retry selected transient statuses only.
  async function send(method: "GET" | "POST" | "PUT", url: string, body?: unknown): Promise<HttpResponseLike> {
    const payload = JSON.stringify(body);
    if (method === "POST" && payload === undefined) {
      throw new Error("buildPayload() must return a JSON-serializable request body.");
    }
    const retryStatus = (s: number) => (method === "GET" ? s === 429 || s >= 500 : [429, 502, 503, 504].includes(s));

    for (let attempt = 0; ; attempt++) {
      const last = attempt >= retries;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const requestOptions = {
          method,
          headers: {
            Accept: "application/json",
            ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
            ...await resolveHeaders(),
          },
          body: payload,
          signal: ctrl.signal,
        };
        const res = typeof globalThis.fetch === "function"
          ? await globalThis.fetch(url, requestOptions)
          : await nodeFetch(url, requestOptions);
        const text = await res.text();
        let parsed: unknown = text;
        try {
          parsed = text ? JSON.parse(text) : undefined;
        } catch {
          /* keep raw text */
        }
        if (retryStatus(res.status) && !last) {
          await sleep(delay * 2 ** attempt);
          continue;
        }
        return { status: res.status, body: parsed };
      } catch (err) {
        if (method === "GET" && !last) {
          await sleep(delay * 2 ** attempt);
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  const isSuccess = cfg.isSuccess ?? ((r: HttpResponseLike) => r.status >= 200 && r.status < 300);
  const isDuplicate = cfg.isDuplicate ?? ((r: HttpResponseLike) => r.status === 409);

  return {
    batchSize,
    concurrency,

    async fetchExisting(appId) {
      const p = cfg.getUrl ? cfg.getUrl(appId) : `/api/GetTranslations/${encodeURIComponent(appId)}`;
      const res = await send("GET", joinUrl(cfg.baseUrl, p));
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`GET ${p} failed with HTTP ${res.status}: ${snippet(res.body)}`);
      }
      const keys = cfg.parseExisting
        ? cfg.parseExisting(res.body)
        : parseExisting(res.body, cfg.baseLang ?? "en");
      if (!Array.isArray(keys) || [...keys].some((k) => typeof k !== "string")) {
        throw new Error("parseExisting() must return string[] (a flat list of existing keys).");
      }
      return keys;
    },

    async fetchCatalog(appId) {
      const p = cfg.getUrl ? cfg.getUrl(appId) : `/api/GetTranslations/${encodeURIComponent(appId)}`;
      const res = await send("GET", joinUrl(cfg.baseUrl, p));
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`GET ${p} failed with HTTP ${res.status}: ${snippet(res.body)}`);
      }
      const catalog = cfg.parseCatalog
        ? cfg.parseCatalog(res.body)
        : parseTranslationCatalog(res.body);
      if (
        !catalog ||
        typeof catalog !== "object" ||
        Object.values(catalog).some(
          (dictionary) =>
            !dictionary ||
            typeof dictionary !== "object" ||
            Object.values(dictionary).some((value) => typeof value !== "string"),
        )
      ) {
        throw new Error("parseCatalog() must return locale dictionaries of string values.");
      }
      return catalog;
    },

    ...(sourcesPath
      ? {
          async syncSources(appId: string, keys: string[], locations?: Record<string, SourceLocation[]>) {
            const p = sourcesPath(appId);
            const res = await send(
              "PUT",
              joinUrl(cfg.baseUrl, p),
              cfg.buildSourcesPayload
                ? cfg.buildSourcesPayload(keys, appId, locations)
                : { appId, keys },
            );
            if (res.status < 200 || res.status >= 300) {
              throw new Error(`PUT ${p} failed with HTTP ${res.status}: ${snippet(res.body)}`);
            }
            if (cfg.draftsUrl) {
              const draftsPath = cfg.draftsUrl(appId);
              try {
                const draftsResponse = await send(
                  "POST",
                  joinUrl(cfg.baseUrl, draftsPath),
                  { appId },
                );
                if (draftsResponse.status < 200 || draftsResponse.status >= 300) {
                  return {
                    draftError: `POST ${draftsPath} failed with HTTP ${draftsResponse.status}: ${snippet(draftsResponse.body)}`,
                  };
                }
                const result = draftsResponse.body as { created?: unknown } | null;
                return { draftsCreated: typeof result?.created === "number" ? result.created : undefined };
              } catch (error) {
                return { draftError: error instanceof Error ? error.message : String(error) };
              }
            }
          },
        }
      : {}),

    async register(keys, appId, catalog): Promise<BatchOutcome> {
      try {
        const res = await send(
          "POST",
          joinUrl(cfg.baseUrl, postPath(appId)),
          cfg.buildPayload(keys, appId, catalog),
        );
        if (isDuplicate(res)) return { status: "duplicate" };
        if (isSuccess(res)) return { status: "registered" };
        return { status: "failed", error: `HTTP ${res.status}: ${snippet(res.body)}`, httpStatus: res.status };
      } catch (err) {
        return { status: "failed", error: err instanceof Error ? err.message : String(err) };
      }
    },

    previewPayload: (keys, appId, catalog) => cfg.buildPayload(keys, appId, catalog),
  };
}

function snippet(body: unknown): string {
  const s = typeof body === "string" ? body : JSON.stringify(body);
  return (s ?? "").slice(0, 200);
}
