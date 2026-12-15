export default {
  appId: "demo-app",
  projectName: "Localization demo",
  api: {
    baseUrl: process.env.I18N_DEMO_API_URL ?? "http://127.0.0.1:4179",
    getUrl: (appId) => `/generics/translations/${encodeURIComponent(appId)}`,
    postUrl: (appId) => `/generics/translations/${encodeURIComponent(appId)}`,
    sourcesUrl: (appId) => `/generics/translations/${encodeURIComponent(appId)}/sources`,
    buildSourcesPayload: (keys, appId) => ({ appId, keys }),
    draftsUrl: (appId) => `/generics/translations/${encodeURIComponent(appId)}/drafts`,
    batchSize: 1,
    parseExisting: (body) => {
      const english = body?.en;
      if (!english || typeof english !== "object" || Array.isArray(english) ||
          Object.values(english).some((value) => typeof value !== "string")) {
        throw new Error("Expected an English translation map in the GET response");
      }
      return Object.keys(english);
    },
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
};
