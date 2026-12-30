import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { isIP, type AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NanoLedger } from "./ledger";
import { handleRpcRequest } from "./rpc-handler";
import type { DevnetAccount, DevnetOptions, SerializedLedgerState } from "./types";
import { DevnetWebSocketServer } from "./ws-server";

const MAX_BODY_BYTES = 256 * 1024;

const EXPLORER_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ws: wss:; form-action 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'";

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";
}

function extractHostname(hostHeader: string): string {
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export interface NanoDevnetInstance {
  readonly host: string;
  readonly port: number;
  readonly wsPort: number;
  readonly rpcUrl: string;
  readonly wsUrl: string;
  readonly explorerUrl: string;
  readonly ledger: NanoLedger;
  readonly wsServer: DevnetWebSocketServer;
  readonly accounts: DevnetAccount[];
  readonly genesis: DevnetAccount;
  readonly mnemonic?: string;
  faucet(toAddress: string, amountRaw: bigint, autoReceive?: boolean): ReturnType<NanoLedger["faucet"]>;
  snapshot(): string;
  revert(id: string): boolean;
  close(): Promise<void>;
}

function isLocalOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

/** An http page addressed by IP. DNS rebinding always needs a host name, so it cannot fake this. */
function isIpOrigin(origin: string): boolean {
  try {
    const { protocol, hostname } = new URL(origin);
    return protocol === "http:" && isIP(hostname.replace(/^\[|\]$/g, "")) !== 0;
  } catch {
    return false;
  }
}

/** True for a page served by this devnet itself (same host and port). */
function isSameHostOrigin(origin: string, reqHostHeader: string | undefined): boolean {
  if (!isLocalOrigin(origin) && !(reqHostHeader && isIpOrigin(origin))) return false;
  if (!reqHostHeader) return true;
  return new URL(origin).host.toLowerCase() === reqHostHeader.toLowerCase();
}

/** Remove private keys and the mnemonic from a devnet_info / devnet_accounts reply. */
function withoutSecrets(body: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify(body, (key, value: unknown) =>
      key === "privateKey" || key === "mnemonic" ? undefined : value
    )
  ) as Record<string, unknown>;
}

function readJsonBodyWithLimit(req: IncomingMessage, maxBytes: number): Promise<
  { ok: true; data: unknown } | { ok: false; status: number; error: string }
> {
  return new Promise((resolve) => {
    const contentLen = Number(req.headers["content-length"] ?? "0");
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      resolve({ ok: false, status: 413, error: "Payload too large" });
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        resolve({ ok: false, status: 413, error: "Payload too large" });
        req.pause();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        resolve({ ok: true, data: JSON.parse(text) });
      } catch {
        resolve({ ok: false, status: 400, error: "Unable to parse JSON" });
      }
    });

    req.on("error", () => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, status: 400, error: "Request stream error" });
    });
  });
}

function resolveExplorerAssetPath(filename: string): string | null {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(__dirname, "explorer", filename),
    join(__dirname, "..", "dist", "explorer", filename),
    join(__dirname, "..", "src", "explorer", filename),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  setSecurityHeaders(res);
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

export async function createNanoDevnet(
  options: DevnetOptions = {}
): Promise<NanoDevnetInstance> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 7076;
  const corsOrigin = options.corsOrigin;

  let wsServer!: DevnetWebSocketServer;
  const ledger = new NanoLedger({
    ...options,
    onBlockConfirmed: (stored) => {
      wsServer?.broadcastConfirmation(stored);
    },
  });
  wsServer = new DevnetWebSocketServer(() => ledger.nowMillis());

  // Optionally restore persisted state from --state-file.
  if (options.stateFile && existsSync(options.stateFile)) {
    try {
      const raw = readFileSync(options.stateFile, "utf8");
      const parsed = JSON.parse(raw) as SerializedLedgerState;
      ledger.importState(parsed);
    } catch (err) {
      ledger.close();
      await wsServer.close();
      throw err;
    }
  }

  const urlHost = formatHostForUrl(host);
  const boundToLoopback = isLoopbackHostname(host);

  const isHostHeaderAllowed = (hostHeader: string | undefined): boolean => {
    if (!boundToLoopback) return true;
    if (!hostHeader) return true;
    const hostname = extractHostname(hostHeader);
    return isLoopbackHostname(hostname);
  };

  const checkOriginAllowed = (
    origin: string | undefined,
    reqHostHeader: string | undefined
  ): string | null => {
    if (!origin) return ""; // No Origin header (curl, Node, CLI, CI) is allowed
    if (corsOrigin === "*") return "*";
    if (corsOrigin && origin === corsOrigin) return origin;
    // The devnet's own origin (the explorer) is always allowed.
    return isSameHostOrigin(origin, reqHostHeader) ? origin : null;
  };

  const handleHttpRequest = async (
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const url = new URL(req.url ?? "/", `http://${urlHost}:${port}`);
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    const hostHeader = typeof req.headers.host === "string" ? req.headers.host : undefined;

    if (!isHostHeaderAllowed(hostHeader)) {
      sendJson(res, 403, { error: "Invalid Host header (DNS rebinding protection)" });
      return;
    }

    if (method === "OPTIONS") {
      const allowed = checkOriginAllowed(origin, hostHeader);
      if (allowed === null) {
        sendJson(res, 403, { error: "Forbidden origin" });
        return;
      }
      if (allowed) {
        res.setHeader("Access-Control-Allow-Origin", allowed);
        if (allowed !== "*") res.setHeader("Vary", "Origin");
      }
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === "POST" && (url.pathname === "/" || url.pathname === "/rpc")) {
      const allowed = checkOriginAllowed(origin, hostHeader);
      if (allowed === null) {
        sendJson(res, 403, {
          error: "Cross-origin RPC blocked (pass --cors * to override)",
        });
        return;
      }
      if (allowed) {
        res.setHeader("Access-Control-Allow-Origin", allowed);
        if (allowed !== "*") res.setHeader("Vary", "Origin");
      }

      const parsed = await readJsonBodyWithLimit(req, MAX_BODY_BYTES);
      if (!parsed.ok) {
        if (parsed.status === 413) {
          res.setHeader("Connection", "close");
        }
        sendJson(res, parsed.status, { error: parsed.error });
        return;
      }
      const rpcRes = await handleRpcRequest(ledger, parsed.data);
      // With --cors "*" any website can call this server: do not hand it the keys.
      const anyWebsite =
        corsOrigin === "*" &&
        origin !== undefined &&
        !isSameHostOrigin(origin, hostHeader);
      sendJson(
        res,
        rpcRes.status,
        anyWebsite ? withoutSecrets(rpcRes.body) : rpcRes.body
      );
      return;
    }

    if (method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        service: "nano-devnet",
        blocks: ledger.getBlockCount().count,
        accounts: ledger.getAccountCount(),
        wsClients: wsServer.getClientCount(),
      });
      return;
    }

    if (method === "GET" && (url.pathname === "/" || url.pathname === "/explorer" || url.pathname === "/explorer/")) {
      const htmlPath = resolveExplorerAssetPath("index.html");
      if (!htmlPath) {
        sendJson(res, 404, { error: "Explorer UI not built (run npm run build)" });
        return;
      }
      setSecurityHeaders(res);
      res.setHeader("Content-Security-Policy", EXPLORER_CSP);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      res.end(readFileSync(htmlPath));
      return;
    }

    if (method === "GET" && url.pathname === "/explorer/app.js") {
      const jsPath = resolveExplorerAssetPath("app.js");
      if (!jsPath) {
        sendJson(res, 404, { error: "Explorer script not found" });
        return;
      }
      setSecurityHeaders(res);
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      res.end(readFileSync(jsPath));
      return;
    }

    if (method === "GET" && url.pathname === "/explorer/styles.css") {
      const cssPath = resolveExplorerAssetPath("styles.css");
      if (!cssPath) {
        sendJson(res, 404, { error: "Explorer stylesheet not found" });
        return;
      }
      setSecurityHeaders(res);
      res.writeHead(200, {
        "Content-Type": "text/css; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      res.end(readFileSync(cssPath));
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  };

  const server = http.createServer((req, res) => {
    void handleHttpRequest(req, res).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Internal server error" });
      }
    });
  });

  const handleUpgrade = (
    req: IncomingMessage,
    socket: import("node:stream").Duplex,
    head: Buffer
  ) => {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    const hostHeader = typeof req.headers.host === "string" ? req.headers.host : undefined;
    if (!isHostHeaderAllowed(hostHeader) || checkOriginAllowed(origin, hostHeader) === null) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    wsServer.wss.handleUpgrade(req, socket, head, (ws) => {
      wsServer.wss.emit("connection", ws, req);
    });
  };

  server.on("upgrade", handleUpgrade);

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
  } catch (err) {
    ledger.close();
    await wsServer.close();
    throw err;
  }

  const actualPort = (server.address() as AddressInfo).port;
  let wsServerHttp: http.Server | null = null;
  let actualWsPort = actualPort;

  const closeHttpServer = (srv: http.Server): Promise<void> =>
    new Promise((resolve) => {
      srv.closeIdleConnections?.();
      srv.closeAllConnections?.();
      srv.close(() => resolve());
    });

  if (options.wsPort !== undefined && options.wsPort !== actualPort) {
    wsServerHttp = http.createServer((_req, res) => {
      sendJson(res, 426, { error: "Expected WebSocket upgrade" });
    });
    wsServerHttp.on("upgrade", handleUpgrade);
    try {
      await new Promise<void>((resolve, reject) => {
        wsServerHttp!.once("error", reject);
        wsServerHttp!.listen(options.wsPort, host, () => {
          wsServerHttp!.removeListener("error", reject);
          resolve();
        });
      });
      actualWsPort = (wsServerHttp.address() as AddressInfo).port;
    } catch (err) {
      ledger.close();
      await wsServer.close();
      await closeHttpServer(server);
      throw err;
    }
  }

  const displayHost = formatHostForUrl(
    host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host
  );
  const rpcUrl = `http://${displayHost}:${actualPort}`;
  const wsUrl =
    actualWsPort === actualPort
      ? `ws://${displayHost}:${actualPort}/ws`
      : `ws://${displayHost}:${actualWsPort}`;
  const explorerUrl = `http://${displayHost}:${actualPort}/explorer`;

  return {
    host,
    port: actualPort,
    wsPort: actualWsPort,
    rpcUrl,
    wsUrl,
    explorerUrl,
    ledger,
    wsServer,
    accounts: ledger.knownAccounts,
    genesis: ledger.genesis,
    mnemonic: ledger.mnemonic,
    faucet: (toAddress, amountRaw, autoReceive = false) =>
      ledger.faucet(toAddress, amountRaw, autoReceive),
    snapshot: () => ledger.snapshot(),
    revert: (id) => ledger.revert(id),
    close: async () => {
      try {
        if (options.stateFile) {
          const tmpFile = `${options.stateFile}.tmp-${process.pid}`;
          try {
            writeFileSync(
              tmpFile,
              JSON.stringify(ledger.exportState(), null, 2),
              // The file holds the seed and private keys: owner-only.
              { encoding: "utf8", mode: 0o600 }
            );
            renameSync(tmpFile, options.stateFile);
          } catch (err) {
            try {
              unlinkSync(tmpFile);
            } catch {
              // Ignore missing tmp file
            }
            throw err;
          }
        }
      } finally {
        ledger.close();
        await wsServer.close();
        await closeHttpServer(server);
        if (wsServerHttp) {
          await closeHttpServer(wsServerHttp);
        }
      }
    },
  };
}
