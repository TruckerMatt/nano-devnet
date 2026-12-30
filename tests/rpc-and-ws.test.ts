import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { xnoToRaw } from "../src/ledger";
import { createNanoDevnet, type NanoDevnetInstance } from "../src/server";

let active: NanoDevnetInstance | null = null;

afterEach(async () => {
  if (active) {
    await active.close();
    active = null;
  }
});

async function rpcCall(url: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown>, headers: res.headers };
}

describe("HTTP JSON-RPC, WebSocket & Explorer Server", () => {
  it("serves standard RPC, devnet_* admin RPC, Explorer UI with strict CSP, and security guards", async () => {
    active = await createNanoDevnet({
      port: 0,
      accountCount: 3,
      initialBalanceXno: "20",
      difficulty: "none",
    });

    const acc0 = active.accounts[0].address;
    const acc1 = active.accounts[1].address;

    // Health check
    const health = await fetch(`${active.rpcUrl}/health`);
    expect(health.status).toBe(200);
    expect(((await health.json()) as { ok: boolean }).ok).toBe(true);

    // Explorer UI security headers
    const explorer = await fetch(active.explorerUrl);
    expect(explorer.status).toBe(200);
    expect(explorer.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(explorer.headers.get("x-frame-options")).toBe("DENY");
    expect(explorer.headers.get("x-content-type-options")).toBe("nosniff");

    // Cross-origin DNS-rebinding block
    const crossOrigin = await rpcCall(
      active.rpcUrl,
      { action: "block_count" },
      { Origin: "https://evil.example" }
    );
    expect(crossOrigin.status).toBe(403);

    // Oversized body rejection
    const huge = await fetch(active.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(300_000) }),
    });
    expect(huge.status).toBe(413);

    // Standard RPC calls
    const bc = await rpcCall(active.rpcUrl, { action: "block_count" });
    expect(bc.status).toBe(200);
    expect(bc.json.count).toBe("7");

    const info = await rpcCall(active.rpcUrl, {
      action: "account_info",
      account: acc0,
      representative: "true",
      receivable: "true",
    });
    expect(info.json.balance).toBe(xnoToRaw("20").toString());
    expect(info.json.representative).toBe(acc0);

    const work = await rpcCall(active.rpcUrl, {
      action: "work_generate",
      hash: "0".repeat(64),
    });
    expect(typeof work.json.work).toBe("string");
    const valid = await rpcCall(active.rpcUrl, {
      action: "work_validate",
      hash: "0".repeat(64),
      work: work.json.work,
    });
    expect(valid.json.valid).toBe("1");

    // devnet_send without autoReceive -> receivable shows it
    const sent = await rpcCall(active.rpcUrl, {
      action: "devnet_send",
      from: acc0,
      to: acc1,
      amountXno: "3",
      autoReceive: false,
    });
    expect(sent.status).toBe(200);
    const sendHash = String(sent.json.hash);

    const rec = await rpcCall(active.rpcUrl, {
      action: "receivable",
      account: acc1,
      source: "true",
      only_confirmed: "true",
    });
    expect((rec.json.blocks as Record<string, { amount: string }>)[sendHash].amount).toBe(
      xnoToRaw("3").toString()
    );

    const bInfo = await rpcCall(active.rpcUrl, {
      action: "block_info",
      hash: sendHash,
      json_block: "true",
    });
    expect(bInfo.json.subtype).toBe("send");
    expect(bInfo.json.confirmed).toBe("true");
    expect((bInfo.json.contents as { link_as_account: string }).link_as_account).toBe(acc1);

    // devnet_receive_all pockets pending block
    const pocket = await rpcCall(active.rpcUrl, { action: "devnet_receive_all", account: acc1 });
    expect((pocket.json.received as string[]).length).toBe(1);
    const bal1 = await rpcCall(active.rpcUrl, { action: "account_balance", account: acc1 });
    expect(bal1.json.balance).toBe(xnoToRaw("23").toString());

    // Chaos injection: failNextRpc returns 429, while devnet_info bypasses it
    await rpcCall(active.rpcUrl, {
      action: "devnet_set_chaos",
      failNextRpc: 1,
      failStatus: 429,
    });
    const adminBypass = await rpcCall(active.rpcUrl, { action: "devnet_info" });
    expect(adminBypass.status).toBe(200);
    const failed = await rpcCall(active.rpcUrl, { action: "block_count" });
    expect(failed.status).toBe(429);
    const recovered = await rpcCall(active.rpcUrl, { action: "block_count" });
    expect(recovered.status).toBe(200);

    // key_expand must NOT echo private key as public
    const ke = await rpcCall(active.rpcUrl, { action: "key_expand", key: "1".repeat(64) });
    expect(typeof ke.json.error).toBe("string");
    expect(ke.json.public).toBeUndefined();

    // work_generate rejects malformed difficulty and excessive mainnet threshold
    const badDiff = await rpcCall(active.rpcUrl, { action: "work_generate", hash: "0".repeat(64), difficulty: "xyz" });
    expect(typeof badDiff.json.error).toBe("string");
    const highDiff = await rpcCall(active.rpcUrl, { action: "work_generate", hash: "0".repeat(64), difficulty: "fffffff800000000" });
    expect(typeof highDiff.json.error).toBe("string");

    // Strict devnet_* input validation
    const badFaucet = await rpcCall(active.rpcUrl, { action: "devnet_faucet", account: acc0, amountRaw: "-5" });
    expect(badFaucet.status).toBe(400);
    const badChaos = await rpcCall(active.rpcUrl, { action: "devnet_set_chaos", failStatus: 200 });
    expect(badChaos.status).toBe(400);
    const badTime = await rpcCall(active.rpcUrl, { action: "devnet_set_time", timestamp: null });
    expect(badTime.status).toBe(400);

    // Host header DNS-rebinding protection (using raw node:http so fetch doesn't override Host)
    const httpMod = await import("node:http");
    const hostStatus = await new Promise<number>((resolve, reject) => {
      const req = httpMod.request(
        { host: "127.0.0.1", port: active!.port, path: "/health", headers: { Host: "evil.example" } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }
      );
      req.on("error", reject);
      req.end();
    });
    expect(hostStatus).toBe(403);
  });

  it("does not widen subscribe({ accounts: [] }) or emptied accounts_del to ALL confirmations", async () => {
    active = await createNanoDevnet({
      port: 0,
      accountCount: 3,
      initialBalanceXno: "10",
      difficulty: "none",
    });
    const acc0 = active.accounts[0].address;
    const acc1 = active.accounts[1].address;

    const ws = new WebSocket(active.wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    const confs: unknown[] = [];
    ws.on("message", (data) => {
      const parsed = JSON.parse(data.toString("utf8")) as { topic?: string };
      if (parsed.topic === "confirmation") confs.push(parsed);
    });

    ws.send(
      JSON.stringify({
        action: "subscribe",
        topic: "confirmation",
        options: { accounts: [acc1] },
      })
    );
    await new Promise((r) => setTimeout(r, 30));
    ws.send(
      JSON.stringify({
        action: "update",
        topic: "confirmation",
        options: { accounts_del: [acc1] },
      })
    );
    await new Promise((r) => setTimeout(r, 30));

    active.ledger.sendFromKnownAccount(acc0, acc1, xnoToRaw("1"), false);
    await new Promise((r) => setTimeout(r, 40));
    expect(confs.length).toBe(0);

    ws.close();
  });

  it("streams filtered confirmation events over WebSocket and supports ping/update", async () => {
    active = await createNanoDevnet({
      port: 0,
      accountCount: 3,
      initialBalanceXno: "10",
      difficulty: "none",
    });

    const acc0 = active.accounts[0].address;
    const acc1 = active.accounts[1].address;
    const acc2 = active.accounts[2].address;

    const ws = new WebSocket(active.wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    const messages: Record<string, unknown>[] = [];
    ws.on("message", (data) => {
      messages.push(JSON.parse(data.toString("utf8")) as Record<string, unknown>);
    });

    ws.send(JSON.stringify({ action: "ping", id: "p1" }));
    ws.send(
      JSON.stringify({
        action: "subscribe",
        topic: "confirmation",
        ack: true,
        options: { accounts: [acc1] },
      })
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(messages.some((m) => m.ack === "pong" && m.id === "p1")).toBe(true);
    expect(messages.some((m) => m.ack === "subscribe")).toBe(true);

    // Send between acc0 -> acc2 (NOT matching acc1)
    active.ledger.sendFromKnownAccount(acc0, acc2, xnoToRaw("1"), false);
    await new Promise((r) => setTimeout(r, 40));
    expect(messages.filter((m) => m.topic === "confirmation").length).toBe(0);

    // Send to acc1 (MATCHES filter)
    const matching = active.ledger.sendFromKnownAccount(acc0, acc1, xnoToRaw("2"), false);
    expect(matching.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    const confs = messages.filter((m) => m.topic === "confirmation");
    expect(confs.length).toBe(1);
    const msg = confs[0].message as { hash: string; block: { subtype: string; link_as_account: string } };
    expect(matching.ok && msg.hash).toBe(matching.ok ? matching.sendHash : "");
    expect(msg.block.subtype).toBe("send");
    expect(msg.block.link_as_account).toBe(acc1);

    ws.close();
  });
});
