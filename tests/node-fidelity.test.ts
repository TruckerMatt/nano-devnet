import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NanoLedger, ZERO_HASH, xnoToRaw } from "../src/ledger";
import { block, wallet } from "../src/nano-web";
import { handleRpcRequest } from "../src/rpc-handler";
import { createNanoDevnet, type NanoDevnetInstance } from "../src/server";
import type { DevnetOptions, SerializedLedgerState } from "../src/types";

const NO_WORK = "0".repeat(16);
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function newLedger(options: DevnetOptions = {}): NanoLedger {
  const ledger = new NanoLedger({ accountCount: 3, difficulty: "none", ...options });
  cleanups.push(() => ledger.close());
  return ledger;
}

async function rpc(ledger: NanoLedger, body: Record<string, unknown>) {
  return (await handleRpcRequest(ledger, body)).body as Record<string, any>;
}

function send(ledger: NanoLedger, from: number, to: number, xno: string): string {
  const res = ledger.sendFromKnownAccount(
    ledger.knownAccounts[from].address,
    ledger.knownAccounts[to].address,
    xnoToRaw(xno)
  );
  if (!res.ok) throw new Error(res.error);
  return res.sendHash;
}

function signedSend(ledger: NanoLedger, amountRaw = "1") {
  const [a, b] = ledger.knownAccounts;
  const state = ledger.getAccount(a.address)!;
  return block.send(
    {
      walletBalanceRaw: state.balance,
      fromAddress: a.address,
      toAddress: b.address,
      representativeAddress: state.representative,
      frontier: state.frontier,
      amountRaw,
      work: NO_WORK,
    },
    a.privateKey
  );
}

describe("starting funds", () => {
  const funds = xnoToRaw("1000").toString();
  const modes: DevnetOptions[] = [{ autoConfirm: false }, { confirmDelayMs: 60_000 }];

  async function expectFunded(ledger: NanoLedger) {
    const accounts = ledger.knownAccounts.map((a) => a.address);
    const one = await rpc(ledger, { action: "account_balance", account: accounts[0] });
    expect(one).toMatchObject({ balance: funds, receivable: "0" });
    const { balances } = await rpc(ledger, { action: "accounts_balances", accounts });
    expect(accounts.map((a) => balances[a].balance)).toEqual(accounts.map(() => funds));
  }

  it.each(modes)("are confirmed at startup and after a reset with %o", async (mode) => {
    const ledger = newLedger(mode);
    await expectFunded(ledger);
    const sent = send(ledger, 0, 1, "1");
    expect(ledger.getBlock(sent)!.confirmed).toBe(false);
    await rpc(ledger, { action: "devnet_reset" });
    await expectFunded(ledger);
    expect(ledger.exportState().pendingConfirmations).toEqual([]);
    expect(ledger.getBlock(send(ledger, 0, 1, "1"))!.confirmed).toBe(false);
  });

  /** What 0.1.0 wrote in these modes: only genesis is confirmed. */
  function oldFile(ledger: NanoLedger): SerializedLedgerState {
    const state = JSON.parse(JSON.stringify(ledger.exportState())) as SerializedLedgerState;
    delete state.pendingConfirmations;
    for (const [, b] of state.blocks) b.confirmed = b.height === 1 && b.block.account === state.genesis.address;
    for (const [, a] of state.accounts) {
      if (a.account === state.genesis.address) continue;
      a.confirmationHeight = 0;
      a.confirmationHeightFrontier = ZERO_HASH;
    }
    const genesis = state.accounts.find(([k]) => k === state.genesis.address)![1];
    genesis.confirmationHeight = 1;
    genesis.confirmationHeightFrontier = genesis.openBlock;
    return state;
  }

  it.each(modes)("are confirmed in an imported 0.1.0 file, unlike the user's own blocks, with %o", async (mode) => {
    const source = newLedger(mode);
    const sent = send(source, 0, 1, "1");
    const faucet = source.faucet(source.knownAccounts[2].address, xnoToRaw("5"), true);
    if (!faucet.ok) throw new Error(faucet.error);

    const restored = newLedger({ accountCount: 1 });
    restored.importState(oldFile(source));
    for (const { address } of source.knownAccounts) {
      expect((await rpc(restored, { action: "account_balance", account: address })).balance).toBe(funds);
    }
    for (const hash of [sent, faucet.sendHash, faucet.receiveHash!]) {
      expect(restored.getBlock(hash)!.confirmed).toBe(false);
    }
  });

  it("does not mistake the user's own faucet blocks for starting funds", () => {
    const source = newLedger({ autoConfirm: false, initialBalanceXno: "0", difficulty: "dev" });
    const own = source.knownAccounts.map((a) => source.faucet(a.address, xnoToRaw("1"), true));
    const restored = newLedger();
    restored.importState(oldFile(source));
    for (const res of own) {
      if (!res.ok) throw new Error(res.error);
      expect(restored.getBlock(res.sendHash)!.confirmed).toBe(false);
    }
  });
});

describe("confirmation (D1, D5)", () => {
  it("confirms ancestors and the source send when auto-confirm is switched back on", async () => {
    const ledger = newLedger({ autoConfirm: false });
    const first = send(ledger, 0, 1, "5");
    await rpc(ledger, { action: "devnet_set_chaos", autoConfirm: true });

    const received = ledger.receiveAll(ledger.knownAccounts[1].address).received[0];
    expect(ledger.getBlock(received)!.confirmed).toBe(true);
    expect(ledger.getBlock(first)!.confirmed).toBe(true);

    ledger.chaos.autoConfirm = false;
    const parent = send(ledger, 0, 1, "1");
    ledger.chaos.autoConfirm = true;
    send(ledger, 0, 1, "1");
    expect(ledger.getBlock(parent)!.confirmed).toBe(true);
  });

  describe("with delayed confirmation", () => {
    beforeEach(() => void vi.useFakeTimers());

    it("still confirms a waiting block after revert, but not one left unconfirmed on purpose", () => {
      const ledger = newLedger({ confirmDelayMs: 100 });
      ledger.chaos.autoConfirm = false;
      const manual = send(ledger, 2, 1, "1");
      ledger.chaos.autoConfirm = true;
      const waiting = send(ledger, 0, 1, "1");

      ledger.revert(ledger.snapshot());
      vi.advanceTimersByTime(150);
      expect(ledger.getBlock(waiting)!.confirmed).toBe(true);
      expect(ledger.getBlock(manual)!.confirmed).toBe(false);
    });

    it("still confirms a waiting block after export and import, including 0.1.0 files", () => {
      for (const oldFormat of [false, true]) {
        const source = newLedger({ confirmDelayMs: 100 });
        const waiting = send(source, 0, 1, "1");
        const state = JSON.parse(JSON.stringify(source.exportState())) as SerializedLedgerState;
        if (oldFormat) delete state.pendingConfirmations;

        const restored = newLedger();
        restored.importState(state);
        expect(restored.getBlock(waiting)!.confirmed).toBe(false);
        vi.advanceTimersByTime(150);
        expect(restored.getBlock(waiting)!.confirmed).toBe(true);
      }
    });
  });

  it("repairs a 0.1.0 state file whose confirmed block has unconfirmed ancestors", () => {
    const source = newLedger({ autoConfirm: false });
    const parent = send(source, 0, 1, "1");
    const child = send(source, 0, 1, "1");
    const state = JSON.parse(JSON.stringify(source.exportState())) as SerializedLedgerState;
    delete state.pendingConfirmations;
    state.blocks.find(([h]) => h === child)![1].confirmed = true;

    const restored = newLedger();
    restored.importState(state);
    expect(restored.getBlock(parent)!.confirmed).toBe(true);
  });
});

describe("mainnet difficulty (D2)", () => {
  it("lets the devnet_* helpers work without solving mainnet proof of work", async () => {
    const ledger = newLedger({ difficulty: "mainnet" });
    const [a, b] = ledger.knownAccounts;
    const faucet = await rpc(ledger, { action: "devnet_faucet", account: a.address, amountXno: "1" });
    expect(faucet.receiveHash).toMatch(/^[0-9A-F]{64}$/);
    const sent = await rpc(ledger, { action: "devnet_send", from: a.address, to: b.address });
    expect(sent.hash).toMatch(/^[0-9A-F]{64}$/);

    // Blocks submitted by a client still need real work.
    const res = ledger.processBlock(signedSend(ledger));
    expect(res).toEqual({ ok: false, error: "Block work is less than threshold" });
  });
});

describe("RPC behaviour matching a real node (D3, D4, D7)", () => {
  it("process takes a JSON string, or an object only with json_block", async () => {
    const ledger = newLedger();
    const signed = signedSend(ledger, "9007199254740993");
    expect((await rpc(ledger, { action: "process", block: signed })).error).toBe("Block is invalid");
    expect(
      (await rpc(ledger, { action: "process", json_block: "true", block: JSON.stringify(signed) })).error
    ).toBe("Block is invalid");

    const ok = await rpc(ledger, { action: "process", block: JSON.stringify(signed) });
    expect(ledger.getBlock(ok.hash)!.amount).toBe("9007199254740993");
    const next = signedSend(ledger);
    expect((await rpc(ledger, { action: "process", json_block: "true", block: next })).hash).toBeTruthy();
  });

  it("reports only confirmed funds unless include_only_confirmed is false", async () => {
    const ledger = newLedger({ initialBalanceXno: "10" });
    const [a, b] = ledger.knownAccounts;
    ledger.chaos.autoConfirm = false;
    const hash = send(ledger, 0, 1, "3");
    const ten = xnoToRaw("10").toString();

    const sender = { action: "account_balance", account: a.address };
    expect((await rpc(ledger, sender)).balance).toBe(ten);
    expect((await rpc(ledger, { ...sender, include_only_confirmed: "false" })).balance).toBe(
      xnoToRaw("7").toString()
    );

    const receiver = { action: "account_balance", account: b.address };
    expect((await rpc(ledger, receiver)).receivable).toBe("0");
    expect((await rpc(ledger, { ...receiver, include_only_confirmed: false })).receivable).toBe(
      xnoToRaw("3").toString()
    );
    const many = await rpc(ledger, { action: "accounts_balances", accounts: [b.address] });
    expect(many.balances[b.address].receivable).toBe("0");

    for (const [action, pick] of [
      ["receivable", (r: any) => r.blocks],
      ["accounts_receivable", (r: any) => r.blocks[b.address]],
    ] as const) {
      const req = { action, account: b.address, accounts: [b.address] };
      expect(pick(await rpc(ledger, req))).toEqual([]);
      expect(pick(await rpc(ledger, { ...req, include_only_confirmed: "false" }))).toEqual([hash]);
    }
    ledger.confirmBlock(hash);
    expect((await rpc(ledger, receiver)).receivable).toBe(xnoToRaw("3").toString());
  });

  it("account_history supports count -1, previous, and hides change blocks in the simple view", async () => {
    const ledger = newLedger();
    const [a, b] = ledger.knownAccounts;
    for (let i = 0; i < 12; i++) send(ledger, 0, 1, "1");
    const state = ledger.getAccount(a.address)!;
    const change = block.representative(
      {
        walletBalanceRaw: state.balance,
        address: a.address,
        representativeAddress: b.address,
        frontier: state.frontier,
        work: NO_WORK,
      },
      a.privateKey
    );
    expect(ledger.processBlock(change).ok).toBe(true);

    const base = { action: "account_history", account: a.address };
    const all = await rpc(ledger, { ...base, count: "-1" });
    expect(all.history).toHaveLength(13); // 1 open + 12 sends
    expect(all.previous).toBeUndefined();
    const raw = await rpc(ledger, { ...base, count: "-1", raw: "true" });
    expect(raw.history).toHaveLength(14);
    expect(raw.history[0].subtype).toBe("change");

    // The newest block is a hidden change block, which does not use up `count`.
    const newest = await rpc(ledger, { ...base, count: "1" });
    expect(newest.history).toHaveLength(1);
    expect(newest.history[0]).toMatchObject({ type: "send", hash: state.frontier });
    expect(newest.previous).toBe(ledger.getBlock(state.frontier)!.block.previous);
    const newestRaw = await rpc(ledger, { ...base, count: "1", raw: "true" });
    expect(newestRaw).toMatchObject({ history: [{ subtype: "change" }], previous: state.frontier });

    const page = await rpc(ledger, { ...base, count: "2" });
    const rest = await rpc(ledger, { ...base, count: "-1", head: page.previous });
    expect(page.history.length + rest.history.length).toBe(13);

    // Weight is what is delegated to the account, not its own balance.
    const info = await rpc(ledger, { action: "account_info", account: b.address, weight: "true" });
    const sum = BigInt(state.balance) + BigInt(ledger.getAccount(b.address)!.balance);
    expect(info.weight).toBe(sum.toString());
  });

  it("tells an unknown source apart from one that is not receivable", () => {
    const ledger = newLedger();
    const fresh = wallet.generate().accounts[0];
    const open = (link: string) =>
      ledger.processBlock(
        block.receive(
          {
            walletBalanceRaw: "0",
            toAddress: fresh.address,
            representativeAddress: fresh.address,
            frontier: ZERO_HASH,
            transactionHash: link,
            amountRaw: "1",
            work: NO_WORK,
          },
          fresh.privateKey
        )
      );
    expect(open("AB".repeat(32))).toEqual({ ok: false, error: "Gap source block" });
    expect(open(send(ledger, 0, 1, "1"))).toEqual({ ok: false, error: "Unreceivable" });
  });
});

it("reports the version from package.json", async () => {
  const { version } = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
  expect((await rpc(newLedger(), { action: "version" })).node_vendor).toBe(`NanoDevnet ${version}`);
});

describe("server exposure (D6)", () => {
  async function start(options: DevnetOptions): Promise<NanoDevnetInstance> {
    const devnet = await createNanoDevnet({ port: 0, accountCount: 1, difficulty: "none", ...options });
    cleanups.push(() => devnet.close());
    return devnet;
  }
  const call = (devnet: NanoDevnetInstance, action: string, origin?: string) =>
    fetch(devnet.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
      body: JSON.stringify({ action }),
    });

  it("keeps the explorer working when --cors names another origin", async () => {
    const devnet = await start({ corsOrigin: "http://localhost:3000" });
    expect((await call(devnet, "devnet_info", devnet.rpcUrl)).status).toBe(200);
    expect((await call(devnet, "devnet_info", "http://localhost:3000")).status).toBe(200);
    expect((await call(devnet, "devnet_info", "http://localhost:3001")).status).toBe(403);
  });

  // 127.0.0.2 stands in for a LAN address; macOS does not route it by default.
  it.skipIf(process.platform === "darwin")("serves the explorer opened by IP on a non-loopback host", async () => {
    const devnet = await start({ host: "127.0.0.2" });
    expect((await call(devnet, "devnet_accounts", devnet.rpcUrl)).status).toBe(200);
    for (const origin of ["http://127.0.0.3:" + devnet.port, "http://127.0.0.2:1", "http://evil.example"]) {
      expect((await call(devnet, "devnet_accounts", origin)).status).toBe(403);
    }
    // DNS rebinding: the page's host name points here, so Origin and Host agree.
    const http = await import("node:http");
    const name = `evil.example:${devnet.port}`;
    const status = await new Promise<number>((resolve, reject) => {
      http
        .request(
          {
            host: "127.0.0.2",
            port: devnet.port,
            method: "POST",
            headers: { Host: name, Origin: `http://${name}`, "Content-Type": "application/json" },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          }
        )
        .on("error", reject)
        .end(JSON.stringify({ action: "devnet_accounts" }));
    });
    expect(status).toBe(403);
  });

  it('does not give keys to other websites under --cors "*", and still checks Host', async () => {
    const devnet = await start({ corsOrigin: "*" });
    const key = devnet.accounts[0].privateKey;
    const words = devnet.mnemonic!;
    const foreign =
      (await (await call(devnet, "devnet_accounts", "https://evil.example")).text()) +
      (await (await call(devnet, "devnet_info", "https://evil.example")).text());
    expect(foreign).toContain(devnet.accounts[0].address);
    expect(foreign).not.toContain(key);
    expect(foreign).not.toContain(words);
    expect(await (await call(devnet, "devnet_accounts", devnet.rpcUrl)).text()).toContain(key);
    expect(await (await call(devnet, "devnet_accounts")).text()).toContain(key);

    const http = await import("node:http");
    const status = await new Promise<number>((resolve, reject) => {
      http
        .get(
          { host: "127.0.0.1", port: devnet.port, path: "/health", headers: { Host: "evil.example" } },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          }
        )
        .on("error", reject);
    });
    expect(status).toBe(403);
  });

  it("writes the state file readable by its owner only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nano-devnet-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const stateFile = join(dir, "state.json");
    // A file from an older version may have wider permissions.
    const first = await createNanoDevnet({ port: 0, accountCount: 1, difficulty: "none" });
    writeFileSync(stateFile, JSON.stringify(first.ledger.exportState()), { mode: 0o644 });
    await first.close();

    const devnet = await createNanoDevnet({ port: 0, accountCount: 1, difficulty: "none", stateFile });
    await devnet.close();
    expect(existsSync(stateFile)).toBe(true);
    expect(JSON.parse(readFileSync(stateFile, "utf8")).version).toBe(1);
    // Windows does not implement POSIX permission bits.
    if (process.platform !== "win32") {
      expect(statSync(stateFile).mode & 0o777).toBe(0o600);
    }
  });
});
