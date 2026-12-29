#!/usr/bin/env node
/**
 * Local MCP stdio bridge for hirahmat-brain (T3 Code project-scoped MCP).
 * Forwards line-delimited JSON-RPC 2.0 requests from stdin to the remote
 * Worker `/internal/mcp` endpoint using the local 0600 watcher token.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const TOKEN_FILE =
  process.env.HIRAHMAT_BRAIN_TOKEN_FILE?.trim() ||
  path.join(os.homedir(), ".nera-r4", "hirahmat-brain", "watcher-token");

const FALLBACK_URL = process.env.HIRAHMAT_BRAIN_FALLBACK_URL?.trim();
const ENDPOINTS = [
  process.env.HIRAHMAT_BRAIN_MCP_URL?.trim() ||
    "https://brain.hirahmat.dev/internal/mcp",
  ...(FALLBACK_URL ? [FALLBACK_URL] : []),
];

function loadToken() {
  return fs.readFileSync(TOKEN_FILE, "utf8").trim();
}

function writeJsonLine(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function forwardJsonRpc(rawLine, parsed) {
  const token = loadToken();
  let lastError = null;

  for (const url of ENDPOINTS) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "User-Agent": "hirahmat-brain-stdio/1.0",
        },
        body: rawLine,
        redirect: "manual",
        signal: AbortSignal.timeout(25_000),
      });

      const text = await res.text();
      if (!res.ok) {
        lastError = new Error(`HTTP ${res.status} from ${url}: ${text.slice(0, 200)}`);
        continue;
      }

      if (!text.trim()) {
        return null;
      }

      // Worker runs with enableJsonResponse: true, so response is plain JSON.
      try {
        return JSON.parse(text);
      } catch {
        // Fallback if an SSE frame is ever returned
        const dataLine = text
          .split(/\r?\n/)
          .find((l) => l.startsWith("data:"));
        if (dataLine) {
          return JSON.parse(dataLine.slice("data:".length).trim());
        }
        throw new Error(`Non-JSON MCP response: ${text.slice(0, 160)}`);
      }
    } catch (err) {
      lastError = err;
    }
  }

  return {
    jsonrpc: "2.0",
    id: parsed.id ?? null,
    error: {
      code: -32603,
      message:
        lastError instanceof Error
          ? lastError.message
          : "Failed to reach hirahmat-brain MCP upstream",
    },
  };
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

const inFlight = new Set();

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }

  // JSON-RPC notifications have no id and must not receive a stdout response.
  if (parsed.id === undefined || parsed.id === null) {
    return;
  }

  const job = forwardJsonRpc(trimmed, parsed)
    .then((response) => {
      if (response) {
        writeJsonLine(response);
      }
    })
    .catch((err) => {
      writeJsonLine({
        jsonrpc: "2.0",
        id: parsed.id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : "MCP bridge error",
        },
      });
    })
    .finally(() => {
      inFlight.delete(job);
    });

  inFlight.add(job);
});

rl.on("close", async () => {
  if (inFlight.size > 0) {
    await Promise.allSettled(Array.from(inFlight));
  }
});
