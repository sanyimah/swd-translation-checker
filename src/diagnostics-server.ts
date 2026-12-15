import { createServer, type ServerResponse } from "node:http";
import path from "node:path";
import { OVERLAY_PORT } from "./diagnostics-shared.js";
import { collectSourceDiagnostics } from "./source-diagnostics.js";
import { watchSourceChanges, type SourceWatcher } from "./watcher.js";
import type { DiagnosticSnapshot, ResolvedConfig } from "./types.js";

const LOCAL_ORIGIN =
  /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;

function sendSnapshot(response: ServerResponse, snapshot: DiagnosticSnapshot) {
  response.write(`data: ${JSON.stringify(snapshot)}\n\n`);
}

export interface DiagnosticsServer {
  port: number;
  close: () => Promise<void>;
}

export class DiagnosticsPortInUseError extends Error {
  constructor(port: number) {
    super(`Could not start the diagnostics overlay: port ${port} is already in use.`);
  }
}

export async function startDiagnosticsServer(
  config: ResolvedConfig,
  port = OVERLAY_PORT,
): Promise<DiagnosticsServer> {
  let snapshot: DiagnosticSnapshot = {
    issues: [],
    error: "Checking source text…",
  };
  const eventClients = new Set<ServerResponse>();
  let watcher: SourceWatcher | undefined;
  let refreshRunning = false;
  let refreshAgain = false;

  const broadcast = () => {
    for (const client of eventClients) {
      if (!client.destroyed) sendSnapshot(client, snapshot);
    }
  };

  const refresh = async (): Promise<void> => {
    if (refreshRunning) {
      refreshAgain = true;
      return;
    }
    refreshRunning = true;
    try {
      const issues = await collectSourceDiagnostics(config);
      snapshot = { issues, updatedAt: new Date().toISOString() };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      snapshot = {
        ...snapshot,
        error: message,
        updatedAt: new Date().toISOString(),
      };
      console.error(`Source diagnostics failed: ${message}`);
    } finally {
      refreshRunning = false;
      broadcast();
      if (refreshAgain) {
        refreshAgain = false;
        void refresh();
      }
    }
  };

  const server = createServer((request, response) => {
    const origin = request.headers.origin;
    if (origin && !LOCAL_ORIGIN.test(origin)) {
      response.writeHead(403);
      response.end("Local development origin required.");
      return;
    }
    if (origin) {
      response.setHeader("Access-Control-Allow-Origin", origin);
      response.setHeader("Vary", "Origin");
      response.setHeader("Access-Control-Allow-Private-Network", "true");
    }
    response.setHeader("Cache-Control", "no-store");

    if (request.method === "OPTIONS") {
      response.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
      response.writeHead(204);
      response.end();
      return;
    }
    if (request.method !== "GET") {
      response.writeHead(405);
      response.end("Method not allowed.");
      return;
    }

    const pathname = new URL(
      request.url ?? "/",
      "http://127.0.0.1",
    ).pathname;
    if (pathname === "/diagnostics") {
      response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(snapshot));
      return;
    }
    if (pathname === "/events") {
      response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        Connection: "keep-alive",
      });
      response.write("retry: 1500\n\n");
      sendSnapshot(response, snapshot);
      eventClients.add(response);
      request.on("close", () => eventClients.delete(response));
      return;
    }
    response.writeHead(404);
    response.end("Not found.");
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.removeListener("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  }).catch((error: unknown) => {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "EADDRINUSE"
    ) {
      throw new DiagnosticsPortInUseError(port);
    }
    throw error;
  });

  watcher = watchSourceChanges(path.join(config.cwd, "src"), refresh);
  void refresh();

  const address = server.address();
  const listeningPort =
    address && typeof address !== "string" ? address.port : port;

  return {
    port: listeningPort,
    close: async () => {
      await watcher?.close();
      for (const client of eventClients) client.end();
      eventClients.clear();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
