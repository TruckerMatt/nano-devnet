import { WebSocketServer, type WebSocket } from "ws";
import { isValidAddress, normalizeAddress } from "./ledger";
import type { StoredBlock } from "./types";

interface ClientSub {
  subscribed: boolean;
  /** True only when subscribe omitted options.accounts (subscribe to all confirmations). */
  allAccounts: boolean;
  accounts: Set<string>;
}

interface WsIncomingMessage {
  action?: unknown;
  topic?: unknown;
  ack?: unknown;
  id?: unknown;
  options?: {
    accounts?: unknown;
    accounts_add?: unknown;
    accounts_del?: unknown;
  };
}

export class DevnetWebSocketServer {
  public readonly wss: WebSocketServer;
  private readonly subs = new Map<WebSocket, ClientSub>();
  private readonly getNowMillis: () => number;

  constructor(getNowMillis: () => number = () => Date.now()) {
    this.getNowMillis = getNowMillis;
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 16_384,
    });

    this.wss.on("connection", (ws: WebSocket) => {
      this.subs.set(ws, { subscribed: false, allAccounts: false, accounts: new Set() });

      ws.on("message", (data) => {
        const text = typeof data === "string" ? data : data.toString("utf8");
        this.handleMessage(ws, text);
      });

      ws.on("close", () => {
        this.subs.delete(ws);
      });

      ws.on("error", () => {
        this.subs.delete(ws);
      });
    });
  }

  public getClientCount(): number {
    return this.subs.size;
  }

  private sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
    if (ws.readyState === ws.OPEN) {
      try {
        ws.send(JSON.stringify(payload));
      } catch {
        // Ignore dead sockets
      }
    }
  }

  private handleMessage(ws: WebSocket, raw: string): void {
    let msg: WsIncomingMessage;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as WsIncomingMessage;
    } catch {
      return;
    }

    const sub = this.subs.get(ws);
    if (!sub) return;

    const action = typeof msg.action === "string" ? msg.action : "";
    const topic = typeof msg.topic === "string" ? msg.topic : "";
    const ack = msg.ack === true;
    const id = typeof msg.id === "string" ? msg.id : undefined;

    if (action === "ping") {
      this.sendJson(ws, {
        ack: "pong",
        time: String(this.getNowMillis()),
        ...(id ? { id } : {}),
      });
      return;
    }

    if (action === "subscribe" && (topic === "confirmation" || topic === "")) {
      sub.subscribed = true;
      sub.accounts.clear();
      const accounts = msg.options?.accounts;
      if (Array.isArray(accounts)) {
        sub.allAccounts = false;
        for (const a of accounts) {
          if (typeof a === "string" && isValidAddress(a)) {
            sub.accounts.add(normalizeAddress(a));
          }
        }
      } else {
        sub.allAccounts = true;
      }
      if (ack) {
        this.sendJson(ws, {
          ack: "subscribe",
          time: String(this.getNowMillis()),
          ...(id ? { id } : {}),
        });
      }
      return;
    }

    if (action === "update" && topic === "confirmation") {
      const addList = msg.options?.accounts_add;
      if (Array.isArray(addList)) {
        sub.allAccounts = false;
        for (const a of addList) {
          if (typeof a === "string" && isValidAddress(a)) {
            sub.accounts.add(normalizeAddress(a));
          }
        }
      }
      const delList = msg.options?.accounts_del;
      if (Array.isArray(delList)) {
        for (const a of delList) {
          if (typeof a === "string" && isValidAddress(a)) {
            sub.accounts.delete(normalizeAddress(a));
          }
        }
      }
      if (ack) {
        this.sendJson(ws, {
          ack: "update",
          time: String(this.getNowMillis()),
          ...(id ? { id } : {}),
        });
      }
      return;
    }

    if (action === "unsubscribe" && topic === "confirmation") {
      sub.subscribed = false;
      sub.allAccounts = false;
      sub.accounts.clear();
      if (ack) {
        this.sendJson(ws, {
          ack: "unsubscribe",
          time: String(this.getNowMillis()),
          ...(id ? { id } : {}),
        });
      }
    }
  }

  public broadcastConfirmation(stored: StoredBlock): void {
    if (this.subs.size === 0) return;

    const payload = JSON.stringify({
      topic: "confirmation",
      time: String(this.getNowMillis()),
      message: {
        account: stored.block.account,
        amount: stored.amount,
        hash: stored.hash,
        confirmation_type: "active_quorum",
        block: {
          type: "state",
          account: stored.block.account,
          previous: stored.block.previous,
          representative: stored.block.representative,
          balance: stored.block.balance,
          link: stored.block.link,
          link_as_account: stored.block.link_as_account,
          signature: stored.block.signature,
          work: stored.block.work,
          subtype: stored.subtype,
        },
      },
    });

    const sender = stored.block.account;
    const recipient = stored.block.link_as_account;

    for (const [ws, sub] of this.subs.entries()) {
      if (!sub.subscribed || ws.readyState !== ws.OPEN) continue;
      if (
        !sub.allAccounts &&
        !sub.accounts.has(sender) &&
        !(stored.subtype === "send" && sub.accounts.has(recipient))
      ) {
        continue;
      }
      try {
        ws.send(payload);
      } catch {
        // Ignore dead sockets
      }
    }
  }

  public close(): Promise<void> {
    for (const ws of this.subs.keys()) {
      try {
        ws.terminate();
      } catch {
        // Ignore
      }
    }
    this.subs.clear();
    return new Promise((resolve) => {
      this.wss.close(() => resolve());
    });
  }
}
