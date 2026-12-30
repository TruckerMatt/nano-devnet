import { block } from "../src/nano-web";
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

describe("Nano402 / WebNano end-to-end compatibility", () => {
  it("broadcasts signed send via process, emits live WS confirmation, and verifies via block_info", async () => {
    active = await createNanoDevnet({
      port: 0,
      accountCount: 2,
      initialBalanceXno: "5",
      difficulty: "dev",
    });

    const payer = active.accounts[0];
    const merchant = active.accounts[1];

    // 1. Subscribe merchant confirmation listener (same format as Nano402 ws-listener.ts)
    const ws = new WebSocket(active.wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    const receivedConf = new Promise<{
      hash: string;
      amount: string;
      block: { subtype: string; link_as_account: string };
    }>((resolve) => {
      ws.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString("utf8")) as {
          topic?: string;
          message?: {
            hash: string;
            amount: string;
            block: { subtype: string; link_as_account: string };
          };
        };
        if (parsed.topic === "confirmation" && parsed.message) {
          resolve(parsed.message);
        }
      });
    });

    ws.send(
      JSON.stringify({
        action: "subscribe",
        topic: "confirmation",
        options: { accounts: [merchant.address] },
      })
    );
    await new Promise((r) => setTimeout(r, 30));

    // 2. Client fetches account_info & work_generate, signs block locally
    const acctInfoRes = await fetch(active.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "account_info",
        account: payer.address,
        representative: "true",
      }),
    });
    const acctInfo = (await acctInfoRes.json()) as {
      frontier: string;
      balance: string;
      representative: string;
    };

    const workRes = await fetch(active.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "work_generate",
        hash: acctInfo.frontier,
      }),
    });
    const { work } = (await workRes.json()) as { work: string };

    const paymentRaw = xnoToRaw("0.000105").toString();
    const signedSend = block.send(
      {
        walletBalanceRaw: acctInfo.balance,
        fromAddress: payer.address,
        toAddress: merchant.address,
        representativeAddress: acctInfo.representative,
        frontier: acctInfo.frontier,
        amountRaw: paymentRaw,
        work,
      },
      payer.privateKey
    );

    // 3. Publish signed block via RPC `process`
    const procRes = await fetch(active.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "process",
        json_block: "true",
        subtype: "send",
        block: signedSend,
      }),
    });
    const procJson = (await procRes.json()) as { hash?: string; error?: string };
    expect(procJson.error).toBeUndefined();
    expect(procJson.hash).toMatch(/^[0-9A-F]{64}$/);

    // 4. Confirm live WS event arrived with exact amount & destination
    const conf = await receivedConf;
    expect(conf.hash).toBe(procJson.hash);
    expect(conf.amount).toBe(paymentRaw);
    expect(conf.block.subtype).toBe("send");
    expect(conf.block.link_as_account).toBe(merchant.address);

    // 5. Verify block_info returns everything Nano402 expects
    const biRes = await fetch(active.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "block_info",
        json_block: "true",
        hash: procJson.hash,
      }),
    });
    const bi = (await biRes.json()) as {
      confirmed: string;
      subtype: string;
      amount: string;
      local_timestamp: string;
      contents: { link_as_account: string };
    };
    expect(bi.confirmed).toBe("true");
    expect(bi.subtype).toBe("send");
    expect(bi.amount).toBe(paymentRaw);
    expect(Number(bi.local_timestamp)).toBeGreaterThan(1_700_000_000);
    expect(bi.contents.link_as_account).toBe(merchant.address);

    ws.close();
  });
});
