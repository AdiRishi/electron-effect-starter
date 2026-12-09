// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalTimers:off - Drives a child app with Playwright and has no Effect runtime.
// Launches the desktop app against an empty home, creates and saves a note, and checks the notes
// list shows it. CI and release jobs run it so a build whose backend, preload or bundle cannot
// start fails before it merges or ships.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeUtil from "node:util";
import { chromium, type Browser } from "playwright-core";

const NOTE_TITLE = "Desktop launch check";
const STEP_TIMEOUT_MS = 60_000;

const { values } = NodeUtil.parseArgs({
  options: {
    executable: { type: "string" },
    // An unpackaged app directory for a plain Electron executable, as PR CI runs it.
    app: { type: "string" },
    "artifacts-dir": { type: "string" },
  },
});
const executable = values.executable;
if (!executable)
  throw new Error(
    "Usage: smoke-desktop-app.ts --executable <app> [--app <dir>] [--artifacts-dir <dir>]",
  );
const artifactsDir = NodePath.resolve(values["artifacts-dir"] ?? "desktop-launch-check");

const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "starter-desktop-launch-"));
const starterHome = NodePath.join(home, "starter");

// Packaged builds turn off Electron's Node inspector fuse, so Playwright's `_electron.launch`
// (which attaches through `--inspect`) never connects. Chromium's DevTools port still works.
const waitForDevToolsEndpoint = (child: NodeChildProcess.ChildProcess) =>
  new Promise<string>((resolve, reject) => {
    let output = "";
    const onData = (chunk: Buffer) => {
      process.stderr.write(chunk);
      output += chunk.toString();
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(output);
      if (match?.[1]) {
        clearTimeout(timer);
        child.off("exit", onExit);
        resolve(match[1]);
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      reject(new Error(`The app exited (code ${code}, signal ${signal}) before DevTools opened.`));
    };
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      reject(new Error(`DevTools did not open within ${STEP_TIMEOUT_MS}ms.`));
    }, STEP_TIMEOUT_MS);
    child.stderr?.on("data", onData);
    child.once("exit", onExit);
  });

let step = "launching the app";
let child: NodeChildProcess.ChildProcess | undefined;
let browser: Browser | undefined;
try {
  child = NodeChildProcess.spawn(
    executable,
    [
      ...(values.app ? [NodePath.resolve(values.app)] : []),
      // Linux CI runners do not allow the Chromium sandbox's user namespaces.
      "--no-sandbox",
      "--remote-debugging-port=0",
    ],
    {
      stdio: ["ignore", "inherit", "pipe"],
      // STARTER_HOME holds the app's state. The XDG paths move the Linux Electron profile; macOS
      // keeps its profile in the runner's real HOME.
      env: {
        ...process.env,
        XDG_CONFIG_HOME: NodePath.join(home, ".config"),
        XDG_DATA_HOME: NodePath.join(home, ".local/share"),
        STARTER_HOME: starterHome,
        STARTER_DISABLE_AUTO_UPDATE: "true",
      },
    },
  );
  const endpoint = await waitForDevToolsEndpoint(child);
  browser = await chromium.connectOverCDP(endpoint, { timeout: STEP_TIMEOUT_MS });
  // A backend that never starts leaves the main window blank and opens the startup recovery
  // window, so the notes wait below fails and the screenshots show the startup error.
  step = "waiting for the first window";
  const context = browser.contexts()[0];
  if (!context) throw new Error("The app exposed no browser context over DevTools.");
  const page =
    context.pages()[0] ?? (await context.waitForEvent("page", { timeout: STEP_TIMEOUT_MS }));
  try {
    step = 'waiting for the "New note" button';
    const newNote = page.getByRole("button", { name: "New note" });
    await newNote.waitFor({ timeout: STEP_TIMEOUT_MS });
    step = "creating a note";
    await newNote.click({ timeout: STEP_TIMEOUT_MS });
    step = "renaming the note";
    await page
      .getByRole("textbox", { name: "Note title" })
      .fill(NOTE_TITLE, { timeout: STEP_TIMEOUT_MS });
    step = "saving the note";
    await page.getByRole("button", { name: "Save note" }).click({ timeout: STEP_TIMEOUT_MS });
    step = `finding "${NOTE_TITLE}" in the notes list`;
    await page
      .getByRole("listbox", { name: "All notes" })
      .getByRole("option", { name: NOTE_TITLE })
      .waitFor({ timeout: STEP_TIMEOUT_MS });
  } catch (error) {
    NodeFS.mkdirSync(artifactsDir, { recursive: true });
    await Promise.all(
      context
        .pages()
        .map((open, index) =>
          open
            .screenshot({
              path: NodePath.join(artifactsDir, `window-${index}.png`),
              timeout: 10_000,
            })
            .catch(() => {}),
        ),
    );
    throw error;
  }
  console.log("Desktop launch check passed: the app opened and saved a note.");
} catch (error) {
  console.error(`Desktop launch check failed while ${step}.`);
  NodeFS.mkdirSync(artifactsDir, { recursive: true });
  console.error(error instanceof Error ? error.message : error);
  const logs = NodePath.join(starterHome, "userdata/logs");
  if (NodeFS.existsSync(logs)) {
    NodeFS.cpSync(logs, NodePath.join(artifactsDir, "logs"), { recursive: true });
    const serverLog = NodePath.join(logs, "server-child.log");
    if (NodeFS.existsSync(serverLog)) {
      console.error("\nLast backend output (server-child.log):");
      console.error(NodeFS.readFileSync(serverLog, "utf8").split("\n").slice(-20).join("\n"));
    }
  }
  process.exitCode = 1;
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    // Let the app quit cleanly, but a hung app never does; kill it so the job does not wait.
    const exited = new Promise((resolve) => child?.once("exit", resolve));
    child.kill("SIGTERM");
    await Promise.race([exited, NodeTimersPromises.setTimeout(10_000, undefined, { ref: false })]);
    child.kill("SIGKILL");
  }
  // Closing first waits 30s on a Browser.close the app never answers; after exit it only disconnects.
  await browser?.close().catch(() => {});
  NodeFS.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
