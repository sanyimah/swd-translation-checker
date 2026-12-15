import { watch, type FSWatcher } from "chokidar";
import path from "node:path";

const SOURCE_EXTENSION = /\.(?:js|jsx|ts|tsx)$/i;
const GENERATED_FILE = /\.generated\.[^\\/]+$/i;

export interface SourceWatcher {
  watcher: FSWatcher;
  close: () => Promise<void>;
}

export function watchSourceChanges(
  sourceDirectory: string | string[],
  onChange: () => Promise<void>,
): SourceWatcher {
  const watcher = watch(sourceDirectory, {
    ignored: /(^|[\\/])(node_modules|\.git|\.next|dist|build|coverage|\.cache)([\\/]|$)/,
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 150, pollInterval: 30 },
  });
  let timer: NodeJS.Timeout | undefined;
  let generationRunning = false;
  let rerunRequested = false;

  const generate = async (): Promise<void> => {
    if (generationRunning) {
      rerunRequested = true;
      return;
    }
    generationRunning = true;
    try {
      await onChange();
    } catch (error) {
      console.error(
        `Automatic translation preparation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      generationRunning = false;
      if (rerunRequested) {
        rerunRequested = false;
        void generate();
      }
    }
  };

  watcher.on("all", (event, file) => {
    if (!["add", "change", "unlink"].includes(event)) return;
    const relative = path.basename(file);
    if (!SOURCE_EXTENSION.test(relative) || GENERATED_FILE.test(relative)) return;

    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void generate();
    }, 300);
  });

  const close = async (): Promise<void> => {
    if (timer) clearTimeout(timer);
    await watcher.close();
  };

  return { watcher, close };
}
