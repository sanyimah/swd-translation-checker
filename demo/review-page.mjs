export const REVIEW_DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Translation review</title>
  <style>
    body { max-width: 900px; margin: 32px auto; padding: 0 16px; color: #20242b; font: 15px/1.5 system-ui, sans-serif; }
    header, .entry, .draft { border: 1px solid #d5d9df; border-radius: 8px; padding: 16px; margin: 12px 0; }
    header { display: flex; flex-wrap: wrap; align-items: end; gap: 12px; }
    label { display: grid; gap: 4px; }
    input, button { padding: 8px 10px; font: inherit; }
    button { cursor: pointer; }
    .entry h2 { margin: 0 0 8px; font-size: 16px; }
    .draft { background: #f5f7fa; }
    .actions { display: flex; gap: 8px; margin-top: 8px; }
    .error { color: #a32121; white-space: pre-wrap; }
    .muted { color: #5e6672; }
  </style>
</head>
<body>
  <h1>Translation review</h1>
  <header>
    <label>App ID<input id="app-id" value="demo-app"></label>
    <button id="load" type="button">Load queue</button>
    <button id="generate" type="button">Generate missing DeepL drafts</button>
  </header>
  <p id="status" class="muted" aria-live="polite"></p>
  <p id="error" class="error" role="alert"></p>
  <main id="queue"></main>
  <script>
    const appIdInput = document.querySelector("#app-id");
    const queue = document.querySelector("#queue");
    const status = document.querySelector("#status");
    const errorBox = document.querySelector("#error");
    const endpoint = (suffix = "") =>
      "/generics/translations/" + encodeURIComponent(appIdInput.value.trim()) + suffix;
    async function request(url, method = "GET", body) {
      const response = await fetch(url, {
        method,
        headers: body ? { "Content-Type": "application/json" } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Request failed: " + response.status);
      return result;
    }
    function button(label, action) {
      const element = document.createElement("button");
      element.type = "button";
      element.textContent = label;
      element.addEventListener("click", action);
      return element;
    }
    async function act(key, locale, action, value) {
      errorBox.textContent = "";
      try {
        await request(endpoint("/review"), "POST", {
          appId: appIdInput.value.trim(), key, locale, action, value,
        });
        await load();
      } catch (error) {
        errorBox.textContent = error.message;
      }
    }
    async function load() {
      errorBox.textContent = "";
      queue.replaceChildren();
      try {
        const result = await request(endpoint("/review"));
        status.textContent = result.strings.length + " source strings";
        for (const entry of result.strings) {
          const card = document.createElement("article");
          card.className = "entry";
          const heading = document.createElement("h2");
          heading.textContent = entry.key;
          const state = document.createElement("p");
          state.className = "muted";
          state.textContent = entry.status;
          card.append(heading, state);
          for (const translation of entry.approved) {
            const approved = document.createElement("p");
            approved.className = "muted";
            approved.textContent = translation.locale + " approved: " + translation.value;
            card.append(approved);
          }
          for (const draft of entry.drafts) {
            const item = document.createElement("section");
            item.className = "draft";
            const editor = document.createElement("textarea");
            editor.value = draft.value;
            editor.readOnly = draft.status !== "pending" || entry.status !== "active";
            editor.setAttribute("aria-label", "Edit " + draft.locale + " translation");
            editor.style.width = "100%";
            editor.style.minHeight = "64px";
            const value = document.createElement("p");
            value.textContent = draft.locale + " draft";
            const draftState = document.createElement("p");
            draftState.className = "muted";
            draftState.textContent = draft.status;
            item.append(value, editor, draftState);
            if (draft.status === "pending" && entry.status === "active") {
              const actions = document.createElement("div");
              actions.className = "actions";
              actions.append(
                button("Approve edited translation", () =>
                  act(entry.key, draft.locale, "approve", editor.value),
                ),
                button("Reject", () => act(entry.key, draft.locale, "reject")),
              );
              item.append(actions);
            }
            card.append(item);
          }
          queue.append(card);
        }
      } catch (error) {
        status.textContent = "";
        errorBox.textContent = error.message;
      }
    }
    document.querySelector("#load").addEventListener("click", load);
    document.querySelector("#generate").addEventListener("click", async () => {
      errorBox.textContent = "";
      try {
        const result = await request(endpoint("/drafts"), "POST");
        status.textContent = result.draftsCreated.length + " DeepL drafts created";
        await load();
      } catch (error) {
        errorBox.textContent = error.message;
      }
    });
    void load();
  </script>
</body>
</html>`;
