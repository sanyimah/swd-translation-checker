import type {
  DiagnosticSnapshot,
  SourceDiagnostic,
  SourceDiagnosticCategory,
} from "./types.js";
import { OVERLAY_PORT } from "./diagnostics-shared.js";

const CATEGORY_COLORS: Record<SourceDiagnosticCategory, string> = {
  spelling: "#f0c64a",
  grammar: "#ee963b",
  unwrapped: "#e65353",
};
const IGNORED_DIAGNOSTICS_STORAGE_KEY =
  "swd-translation-checker:ignored-diagnostics:v1";

interface DevelopmentImportMeta extends ImportMeta {
  env?: { DEV?: boolean };
}

function isLocalHost(hostname: string): boolean {
  return ["localhost", "127.0.0.1", "::1"].includes(hostname);
}

function createElement<Tag extends keyof HTMLElementTagNameMap>(
  tag: Tag,
  className: string,
  text?: string,
): HTMLElementTagNameMap[Tag] {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function editorUri(issue: SourceDiagnostic): string {
  const file = issue.absoluteFile.replace(/\\/g, "/");
  return `vscode://file/${file}:${issue.line}:${issue.column}`;
}

function diagnosticId(issue: SourceDiagnostic): string {
  return JSON.stringify([
    issue.absoluteFile,
    issue.line,
    issue.column,
    issue.category,
    issue.text,
  ]);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function startTranslationDiagnosticsOverlay(port = OVERLAY_PORT): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  if (!isLocalHost(window.location.hostname)) return;
  if ((import.meta as DevelopmentImportMeta).env?.DEV === false) return;
  if (document.getElementById("swd-translation-diagnostics")) return;

  const host = document.createElement("div");
  host.id = "swd-translation-diagnostics";
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `
    <style>
      :host { all: initial; color-scheme: dark; font-family: system-ui, sans-serif; }
      * { box-sizing: border-box; }
      .bar {
        position: fixed; z-index: 2147483647; right: 20px; bottom: 20px;
        display: flex; align-items: center; gap: 12px; padding: 10px 14px;
        border: 1px solid #454b54; border-radius: 999px; background: #20242b;
        color: #f5f7fa; box-shadow: 0 8px 26px #0006; cursor: pointer;
        font: 600 13px/1.2 system-ui, sans-serif;
      }
      .bar:hover { background: #2a3039; }
      .count { display: inline-flex; align-items: center; gap: 5px; }
      .dot { width: 8px; height: 8px; border-radius: 50%; }
      .connection { color: #aeb6c2; font-size: 11px; font-weight: 400; }
      .panel {
        position: fixed; z-index: 2147483647; right: 20px; bottom: 76px;
        width: min(540px, calc(100vw - 40px));
        visibility: hidden; opacity: 0; pointer-events: none;
        transform: translateY(8px) scale(.985);
        transition: opacity 180ms ease, transform 180ms ease,
          visibility 0s linear 180ms;
      }
      .panel.open {
        visibility: visible; opacity: 1; pointer-events: auto;
        transform: translateY(0) scale(1);
        transition-delay: 0s;
      }
      .dialog {
        display: flex; flex-direction: column; height: min(680px, calc(100vh - 110px));
        overflow: hidden; border: 1px solid #414751;
        border-radius: 14px; background: #171a20; color: #f2f4f7;
        box-shadow: 0 12px 38px #0008;
        transform-origin: bottom right;
      }
      .header {
        display: flex; align-items: center; justify-content: space-between;
        padding: 16px 20px; border-bottom: 1px solid #343943;
      }
      h2 { margin: 0; font: 650 16px/1.3 system-ui, sans-serif; }
      .close {
        border: 0; border-radius: 6px; padding: 6px 9px; background: transparent;
        color: #c5cad2; cursor: pointer; font-size: 18px;
      }
      .close:hover { background: #303640; color: white; }
      .summary { padding: 12px 18px 8px; color: #aeb6c2; font-size: 12px; }
      .summary-row {
        display: flex; align-items: center; justify-content: space-between;
        gap: 8px; padding-right: 14px;
      }
      .summary-row .summary { padding-right: 0; }
      .ignored-toggle {
        padding: 4px 7px; border: 0; border-radius: 5px; background: transparent;
        color: #aeb6c2; cursor: pointer; font: 11px/1.2 system-ui, sans-serif;
        white-space: nowrap;
      }
      .ignored-toggle:hover { background: #262b33; color: #f5f7fa; }
      .filters {
        display: flex; gap: 5px; padding: 0 14px 10px;
        border-bottom: 1px solid #343943;
      }
      .filter {
        display: inline-flex; align-items: center; gap: 6px; padding: 6px 9px;
        border: 1px solid transparent; border-radius: 7px; background: transparent;
        color: #aeb6c2; cursor: pointer; font: 500 11px/1.2 system-ui, sans-serif;
        white-space: nowrap;
      }
      .filter:hover { background: #262b33; color: #f5f7fa; }
      .filter[aria-selected="true"] {
        border-color: #454b54; background: #292f38; color: #f5f7fa;
      }
      .filter-count { color: #8993a1; font-variant-numeric: tabular-nums; }
      .issues { min-height: 0; flex: 1; overflow: auto; padding: 0 14px 14px; }
      .issue {
        margin: 8px 0; padding: 11px 13px; border-left: 4px solid;
        border-radius: 5px; background: #22262e;
      }
      .issue-head { display: flex; align-items: center; gap: 9px; margin-bottom: 6px; }
      .kind { font-size: 11px; font-weight: 700; text-transform: uppercase; }
      .source { color: #aeb6c2; font: 11px/1.4 ui-monospace, monospace; }
      .source a { color: inherit; text-decoration: underline; text-underline-offset: 2px; }
      .source a:hover { color: white; }
      .ignore-action {
        margin-left: auto; padding: 4px 7px; border: 0; border-radius: 5px;
        background: transparent; color: #aeb6c2; cursor: pointer;
        font: 11px/1.2 system-ui, sans-serif;
      }
      .ignore-action:hover { background: #303640; color: #f5f7fa; }
      .text { margin: 0 0 5px; color: #f5f7fa; font-size: 13px; white-space: pre-wrap; }
      .message { margin: 0; color: #c1c7d0; font-size: 12px; }
      .code { margin-top: 8px; padding: 7px 9px; overflow-x: auto; border-radius: 4px; background: #14171c; color: #aeb6c2; font: 11px/1.5 ui-monospace, monospace; white-space: pre; }
      .suggestions { margin: 8px 0 0; padding-left: 17px; color: #d3d8e0; font-size: 12px; }
      .empty { padding: 28px 14px; color: #aeb6c2; text-align: center; font-size: 13px; }
      .error { padding: 10px 20px; color: #ff9a9a; font-size: 12px; }
      @media (prefers-reduced-motion: reduce) {
        .panel { transition: none; }
      }
      @media (max-width: 560px) {
        .bar { right: 10px; bottom: 10px; gap: 8px; padding: 9px 11px; }
        .panel { right: 8px; bottom: 64px; width: calc(100vw - 16px); }
        .dialog { height: calc(100vh - 80px); }
        .filters { overflow-x: auto; }
      }
    </style>
    <button class="bar" type="button" aria-label="Open source text diagnostics" aria-expanded="false">
      <span class="count spelling"><i class="dot"></i><b>0</b> spelling</span>
      <span aria-hidden="true">·</span>
      <span class="count grammar"><i class="dot"></i><b>0</b> grammar</span>
      <span aria-hidden="true">·</span>
      <span class="count unwrapped"><i class="dot"></i><b>0</b> unwrapped</span>
      <span class="connection">connecting</span>
    </button>
    <div class="panel" aria-hidden="true">
      <section class="dialog" role="dialog" aria-modal="false" aria-labelledby="swd-title">
        <header class="header">
          <h2 id="swd-title">Source text diagnostics</h2>
          <button class="close" type="button" aria-label="Close diagnostics">×</button>
        </header>
        <div class="summary-row">
          <div class="summary" aria-live="polite"></div>
          <button class="ignored-toggle" type="button" aria-pressed="false" hidden>Show ignored (0)</button>
        </div>
        <div class="filters" role="tablist" aria-label="Filter diagnostics">
          <button class="filter" type="button" role="tab" data-filter="all" aria-selected="true">All <span class="filter-count">0</span></button>
          <button class="filter" type="button" role="tab" data-filter="spelling" aria-selected="false">Spelling <span class="filter-count">0</span></button>
          <button class="filter" type="button" role="tab" data-filter="grammar" aria-selected="false">Grammar <span class="filter-count">0</span></button>
          <button class="filter" type="button" role="tab" data-filter="unwrapped" aria-selected="false">Unwrapped <span class="filter-count">0</span></button>
        </div>
        <div class="error" hidden></div>
        <div class="issues"></div>
      </section>
    </div>
  `;
  document.body.appendChild(host);

  const bar = shadow.querySelector<HTMLButtonElement>(".bar")!;
  const panel = shadow.querySelector<HTMLDivElement>(".panel")!;
  const closeButton = shadow.querySelector<HTMLButtonElement>(".close")!;
  const issueList = shadow.querySelector<HTMLDivElement>(".issues")!;
  const summary = shadow.querySelector<HTMLDivElement>(".summary")!;
  const ignoredToggle =
    shadow.querySelector<HTMLButtonElement>(".ignored-toggle")!;
  const errorBox = shadow.querySelector<HTMLDivElement>(".error")!;
  const connection = shadow.querySelector<HTMLSpanElement>(".connection")!;
  const filterTabs = Array.from(
    shadow.querySelectorAll<HTMLButtonElement>(".filter"),
  );
  const filterCounts = Array.from(
    shadow.querySelectorAll<HTMLElement>(".filter-count"),
  );
  const countElements = {
    spelling: shadow.querySelector<HTMLElement>(".spelling b")!,
    grammar: shadow.querySelector<HTMLElement>(".grammar b")!,
    unwrapped: shadow.querySelector<HTMLElement>(".unwrapped b")!,
  };
  let activeFilter: "all" | SourceDiagnosticCategory = "all";
  let showIgnored = false;
  let currentSnapshot: DiagnosticSnapshot = { issues: [] };
  let ignoredDiagnosticIds = new Set<string>();
  let storageError: string | undefined;

  try {
    const stored = window.localStorage.getItem(
      IGNORED_DIAGNOSTICS_STORAGE_KEY,
    );
    if (stored) {
      const parsed: unknown = JSON.parse(stored);
      if (
        !Array.isArray(parsed) ||
        !parsed.every((value) => typeof value === "string")
      ) {
        throw new Error("Stored ignored diagnostics are not a string list.");
      }
      ignoredDiagnosticIds = new Set(parsed);
    }
  } catch (error) {
    storageError = `Could not load ignored diagnostics: ${errorText(error)}`;
  }

  const saveIgnoredDiagnostics = () => {
    try {
      window.localStorage.setItem(
        IGNORED_DIAGNOSTICS_STORAGE_KEY,
        JSON.stringify([...ignoredDiagnosticIds]),
      );
      storageError = undefined;
    } catch (error) {
      storageError = `Could not save ignored diagnostics: ${errorText(error)}`;
    }
  };

  const close = () => {
    panel.classList.remove("open");
    panel.setAttribute("aria-hidden", "true");
    bar.setAttribute("aria-expanded", "false");
    bar.focus();
  };
  bar.addEventListener("click", () => {
    const expanded = panel.classList.toggle("open");
    panel.setAttribute("aria-hidden", String(!expanded));
    bar.setAttribute("aria-expanded", String(expanded));
  });
  closeButton.addEventListener("click", close);
  ignoredToggle.addEventListener("click", () => {
    showIgnored = !showIgnored;
    ignoredToggle.setAttribute("aria-pressed", String(showIgnored));
    render(currentSnapshot);
  });
  shadow.addEventListener("keydown", (event) => {
    if (event instanceof KeyboardEvent && event.key === "Escape") close();
  });
  for (const [index, tab] of filterTabs.entries()) {
    tab.tabIndex = index === 0 ? 0 : -1;
    tab.addEventListener("click", () => {
      const filter = tab.dataset.filter;
      if (
        filter === "all" ||
        filter === "spelling" ||
        filter === "grammar" ||
        filter === "unwrapped"
      ) {
        activeFilter = filter;
        for (const filterTab of filterTabs) {
          const selected = filterTab === tab;
          filterTab.setAttribute("aria-selected", String(selected));
          filterTab.tabIndex = selected ? 0 : -1;
        }
        render(currentSnapshot);
      }
    });
    tab.addEventListener("keydown", (event) => {
      const direction =
        event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
      if (!direction) return;
      event.preventDefault();
      const nextIndex =
        (index + direction + filterTabs.length) % filterTabs.length;
      filterTabs[nextIndex].focus();
      filterTabs[nextIndex].click();
    });
  }

  const render = (snapshot: DiagnosticSnapshot) => {
    currentSnapshot = snapshot;
    const ignoredIssues = snapshot.issues.filter((issue) =>
      ignoredDiagnosticIds.has(diagnosticId(issue)),
    );
    const activeIssues = snapshot.issues.filter(
      (issue) => !ignoredDiagnosticIds.has(diagnosticId(issue)),
    );
    if (!ignoredIssues.length) showIgnored = false;
    ignoredToggle.hidden = ignoredIssues.length === 0;
    ignoredToggle.textContent = `${showIgnored ? "Hide" : "Show"} ignored (${ignoredIssues.length})`;
    ignoredToggle.setAttribute("aria-pressed", String(showIgnored));

    const countedIssues = showIgnored ? ignoredIssues : activeIssues;
    const counts = { spelling: 0, grammar: 0, unwrapped: 0 };
    for (const issue of activeIssues) counts[issue.category] += 1;
    countElements.spelling.textContent = String(counts.spelling);
    countElements.grammar.textContent = String(counts.grammar);
    countElements.unwrapped.textContent = String(counts.unwrapped);
    for (let index = 0; index < filterTabs.length; index += 1) {
      const category = filterTabs[index].dataset.filter;
      filterCounts[index].textContent = String(
        category === "all"
          ? activeIssues.length
          : category === "spelling" || category === "grammar" || category === "unwrapped"
            ? counts[category]
            : 0,
      );
    }
    connection.textContent = snapshot.error ? "check issue" : "live";
    const errors = [snapshot.error, storageError].filter(Boolean);
    errorBox.hidden = errors.length === 0;
    errorBox.textContent = errors.join(" ");
    issueList.replaceChildren();

    const visibleIssues = countedIssues.filter(
      (issue) => activeFilter === "all" || issue.category === activeFilter,
    );
    const total = countedIssues.length;
    summary.textContent = showIgnored
      ? `${visibleIssues.length} ignored issue${visibleIssues.length === 1 ? "" : "s"}`
      : activeFilter === "all"
        ? `${visibleIssues.length} issue${visibleIssues.length === 1 ? "" : "s"} found`
        : `Showing ${visibleIssues.length} of ${total} issue${total === 1 ? "" : "s"}`;

    if (!visibleIssues.length) {
      issueList.appendChild(
        createElement(
          "div",
          "empty",
          showIgnored
            ? `No ignored ${activeFilter === "all" ? "issues" : `${activeFilter} issues`} found.`
            : activeFilter === "all"
              ? "No spelling, grammar, or wrapping issues found."
              : `No ${activeFilter} issues found.`,
        ),
      );
      return;
    }

    for (const issue of visibleIssues) {
      const card = createElement("article", "issue");
      card.style.borderLeftColor = CATEGORY_COLORS[issue.category];
      const header = createElement("div", "issue-head");
      const kind = createElement("span", "kind", issue.category);
      kind.style.color = CATEGORY_COLORS[issue.category];
      const location = createElement("span", "source");
      const link = createElement("a", "", `${issue.file}:${issue.line}:${issue.column}`);
      link.href = editorUri(issue);
      location.appendChild(link);
      const ignoreButton = createElement(
        "button",
        "ignore-action",
        showIgnored ? "Restore" : "Ignore",
      );
      ignoreButton.type = "button";
      ignoreButton.setAttribute(
        "aria-label",
        `${showIgnored ? "Restore" : "Ignore"} ${issue.category} issue at ${issue.file}:${issue.line}`,
      );
      ignoreButton.addEventListener("click", () => {
        const id = diagnosticId(issue);
        if (showIgnored) {
          ignoredDiagnosticIds.delete(id);
        } else {
          ignoredDiagnosticIds.add(id);
        }
        saveIgnoredDiagnostics();
        render(currentSnapshot);
      });
      header.append(kind, location, ignoreButton);

      const text = createElement("p", "text", issue.text);
      const message = createElement("p", "message", issue.message);
      card.append(header, text, message);
      if (issue.suggestions.length) {
        const suggestions = createElement("ul", "suggestions");
        for (const suggestion of issue.suggestions.slice(0, 5)) {
          suggestions.appendChild(createElement("li", "", suggestion));
        }
        card.appendChild(suggestions);
      }
      if (issue.codeLine) card.appendChild(createElement("pre", "code", issue.codeLine));
      issueList.appendChild(card);
    }
  };

  const events = new EventSource(
    `http://127.0.0.1:${port}/events`,
  );
  events.onopen = () => {
    connection.textContent = "live";
  };
  events.onmessage = (event) => {
    try {
      render(JSON.parse(event.data) as DiagnosticSnapshot);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Invalid diagnostics response";
      connection.textContent = "response error";
      errorBox.hidden = false;
      errorBox.textContent = message;
    }
  };
  events.onerror = () => {
    connection.textContent = "waiting";
  };
}
