#!/usr/bin/env node

import { parseArgs } from "node:util";
import { spawn } from "node:child_process";

import packageMetadata from "../package.json" with { type: "json" };
import { getBrowserOpenInvocation } from "../lib/platform.mjs";
import { assertSupportedNode } from "../lib/runtime.mjs";
import { findAvailableUpdate, formatUpdateNotice } from "../lib/update-check.mjs";

assertSupportedNode();

if (process.argv[2] === "mcp") {
  process.argv.splice(2, 1);
  await import("./session-steward-mcp.mjs");
} else if (process.argv[2] === "insights") {
  // "session-steward insights [--scale month] [--date YYYY-MM-DD] [--json]"
  process.argv.splice(2, 1, "--insights");
  await import("./session-steward-cli.mjs");
} else if (process.argv[2] === "update") {
  process.argv.splice(2, 1);
  if (process.argv.length !== 2) {
    process.stderr.write("Usage: session-steward update\n");
    process.exitCode = 1;
  } else {
    const { updateSessionSteward } = await import("../lib/self-update.mjs");
    try {
      process.exitCode = await updateSessionSteward();
    } catch (error) {
      process.stderr.write(`Could not run the update: ${error.message}\n`);
      process.exitCode = 1;
    }
  }
} else {
  await startBrowser();
}

async function startBrowser() {
  const { values } = parseArgs({
    allowPositionals: false,
    options: {
      "codex-home": { type: "string" },
      "claude-home": { type: "string" },
      help: { short: "h", type: "boolean" },
      "no-open": { type: "boolean", default: false },
      port: { type: "string" },
      version: { short: "v", type: "boolean" },
    },
  });

  if (values.help) {
    process.stdout.write(`Usage: session-steward [options]
       session-steward mcp [options]
       session-steward update

Commands:
  mcp                  Run the MCP server over stdio
  update               Install the latest version with npm

Options:
  --codex-home <path>  Use a custom Codex session folder
  --claude-home <path> Use a custom Claude session folder
  --port <number>      Use a specific local port
  --no-open            Start without opening a browser
  -h, --help           Show this help
  -v, --version        Show the installed version
`);
    return;
  }

  if (values.version) {
    process.stdout.write(`${packageMetadata.version}\n`);
    return;
  }

  const { startLocalServer } = await import("../lib/server.mjs");
  const port = values.port === undefined ? 0 : Number.parseInt(values.port, 10);
  const availableUpdate = await findAvailableUpdate({ packageMetadata });

  if (availableUpdate) {
    process.stdout.write(`${formatUpdateNotice(availableUpdate)}\n`);
  }

  const server = await startLocalServer({
    claudeHome: values["claude-home"],
    codexHome: values["codex-home"],
    port,
  });

  process.stdout.write(`Session Steward is running at http://127.0.0.1:${server.port}\n`);

  if (!values["no-open"]) {
    const url = `http://127.0.0.1:${server.port}`;
    const invocation = getBrowserOpenInvocation(url);

    if (invocation) {
      const opener = spawn(invocation.command, invocation.args, {
        detached: true,
        stdio: "ignore",
        windowsHide: invocation.windowsHide,
      });
      opener.unref();
    } else {
      process.stdout.write(`Open ${url} in a browser.\n`);
    }
  }

  process.stdout.write("Press Ctrl+C to stop.\n");
}
