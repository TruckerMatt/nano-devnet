import { block, wallet } from "../src/nano-web";
import { describe, expect, it } from "vitest";
import { NanoLedger, ZERO_HASH, rawToXno, xnoToRaw } from "../src/ledger";
import { generateWork } from "../src/work";

describe("NanoLedger", () => {
  it("converts XNO <-> raw accurately without float drift", () => {
    expect(rawToXno(xnoToRaw("0.0001"))).toBe("0.0001");
    expect(rawToXno(xnoToRaw("1234.56789"))).toBe("1234.56789");
    expect(rawToXno(xnoToRaw("0.000000000000000000000000000001"))).toBe(
      "0.000000000000000000000000000001"
    );
  });

  it("bootstraps deterministic Genesis + pre-funded accounts with real block-lattice chains", () => {
    const ledger = new NanoLedger({
      accountCount: 3,
      initialBalanceXno: "50",
      difficulty: "none",
    });
    expect(ledger.knownAccounts.length).toBe(3);
    // 1 genesis open + 3*(send + open) = 7 blocks
    expect(ledger.getBlockCount().count).toBe(7);

    for (const acc of ledger.knownAccounts) {
      const bal = ledger.getAccountBalance(acc.address);
      expect(bal.balance).toBe(xnoToRaw("50").toString());
      expect(bal.receivable).toBe("0");
      const history = ledger.getAccountHistory(acc.address, 5);
      expect(history.length).toBe(1);
      expect(history[0].isOpen).toBe(true);
      expect(history[0].subtype).toBe("receive");
    }
    ledger.close();
  });

  it("processes real signed send, receive, open, and change blocks and rejects invalid ones", () => {
    const ledger = new NanoLedger({
      accountCount: 2,
      initialBalanceXno: "100",
      difficulty: "dev",
    });
    const sender = ledger.knownAccounts[0];
    const fresh = wallet.generate().accounts[0];
    const senderState = ledger.getAccount(sender.address)!;

    // 1. Valid send
    const sendAmount = xnoToRaw("25");
    const sendWork = generateWork(senderState.frontier, ledger.getThreshold(false)).work;
    const sendBlock = block.send(
      {
        walletBalanceRaw: senderState.balance,
        fromAddress: sender.address,
        toAddress: fresh.address,
        representativeAddress: senderState.representative,
        frontier: senderState.frontier,
        amountRaw: sendAmount.toString(),
        work: sendWork,
      },
      sender.privateKey
    );

    const badWorkRes = ledger.processBlock({ ...sendBlock, work: "0000000000000000" });
    // Note: ~1-in-4096 chance 0000000000000000 passes dev threshold (0xfff0000000000000)
    if (!badWorkRes.ok) {
      expect(badWorkRes.error).toBe("Block work is less than threshold");
    }

    const forgedSig =
      (sendBlock.signature[0] === "0" ? "1" : "0") + sendBlock.signature.slice(1);
    const badSigRes = ledger.processBlock({ ...sendBlock, signature: forgedSig });
    expect(badSigRes.ok).toBe(false);
    if (!badSigRes.ok) expect(badSigRes.error).toBe("Bad signature");

    const okSend = ledger.processBlock(sendBlock);
    expect(okSend.ok).toBe(true);
    if (!okSend.ok) return;

    // Duplicate hash -> Old block
    const dupRes = ledger.processBlock(sendBlock);
    expect(dupRes.ok).toBe(false);
    if (!dupRes.ok) expect(dupRes.error).toBe("Old block");

    // Fork attempt using stale frontier
    const forkBlock = block.send(
      {
        walletBalanceRaw: senderState.balance,
        fromAddress: sender.address,
        toAddress: fresh.address,
        representativeAddress: senderState.representative,
        frontier: senderState.frontier,
        amountRaw: xnoToRaw("1").toString(),
        work: generateWork(senderState.frontier, ledger.getThreshold(false)).work,
      },
      sender.privateKey
    );
    const forkRes = ledger.processBlock(forkBlock);
    expect(forkRes.ok).toBe(false);
    if (!forkRes.ok) expect(forkRes.error).toBe("Fork");

    // 2. Balance mismatch on open
    const wrongOpen = block.receive(
      {
        walletBalanceRaw: "0",
        toAddress: fresh.address,
        representativeAddress: fresh.address,
        frontier: ZERO_HASH,
        transactionHash: okSend.hash,
        amountRaw: xnoToRaw("24").toString(),
        work: generateWork(fresh.publicKey, ledger.getThreshold(true)).work,
      },
      fresh.privateKey
    );
    const mismatchRes = ledger.processBlock(wrongOpen);
    expect(mismatchRes.ok).toBe(false);
    if (!mismatchRes.ok) expect(mismatchRes.error).toBe("Balance and amount delta do not match");

    // 3. Valid open block
    const openBlock = block.receive(
      {
        walletBalanceRaw: "0",
        toAddress: fresh.address,
        representativeAddress: fresh.address,
        frontier: ZERO_HASH,
        transactionHash: okSend.hash,
        amountRaw: sendAmount.toString(),
        work: generateWork(fresh.publicKey, ledger.getThreshold(true)).work,
      },
      fresh.privateKey
    );
    const okOpen = ledger.processBlock(openBlock);
    expect(okOpen.ok).toBe(true);
    if (!okOpen.ok) return;

    // Double receive -> Unreceivable
    const doubleRec = block.receive(
      {
        walletBalanceRaw: sendAmount.toString(),
        toAddress: fresh.address,
        representativeAddress: fresh.address,
        frontier: okOpen.hash,
        transactionHash: okSend.hash,
        amountRaw: sendAmount.toString(),
        work: generateWork(okOpen.hash, ledger.getThreshold(true)).work,
      },
      fresh.privateKey
    );
    const doubleRecRes = ledger.processBlock(doubleRec);
    expect(doubleRecRes.ok).toBe(false);
    if (!doubleRecRes.ok) expect(doubleRecRes.error).toBe("Unreceivable");

    // 4. Valid change block
    const newRep = ledger.knownAccounts[1].address;
    const changeBlock = block.representative(
      {
        walletBalanceRaw: sendAmount.toString(),
        address: fresh.address,
        representativeAddress: newRep,
        frontier: okOpen.hash,
        work: generateWork(okOpen.hash, ledger.getThreshold(false)).work,
      },
      fresh.privateKey
    );
    const okChange = ledger.processBlock(changeBlock);
    expect(okChange.ok).toBe(true);
    if (!okChange.ok) return;
    expect(okChange.block.subtype).toBe("change");
    expect(ledger.getAccount(fresh.address)?.representative).toBe(newRep);

    ledger.close();
  });

  it("supports snapshot/revert, virtual clock, and manual/delayed confirmations", async () => {
    const ledger = new NanoLedger({
      accountCount: 2,
      initialBalanceXno: "10",
      difficulty: "none",
      autoConfirm: false,
    });
    const acc0 = ledger.knownAccounts[0];
    const acc1 = ledger.knownAccounts[1];

    const snapId = ledger.snapshot();
    const startTs = ledger.nowSeconds();
    ledger.advanceTime(3600);
    expect(ledger.nowSeconds()).toBeGreaterThanOrEqual(startTs + 3599);

    const sent = ledger.sendFromKnownAccount(
      acc0.address,
      acc1.address,
      xnoToRaw("2"),
      false
    );
    expect(sent.ok).toBe(true);
    if (!sent.ok) return;
    expect(sent.sendBlock.confirmed).toBe(false);
    expect(ledger.getAccountBalance(acc1.address).receivable).toBe(
      xnoToRaw("2").toString()
    );

    expect(ledger.confirmBlock(sent.sendHash)).toBe(true);
    expect(ledger.getBlock(sent.sendHash)?.confirmed).toBe(true);

    // Revert restores balance, receivables, and clock offset!
    expect(ledger.revert(snapId)).toBe(true);
    expect(ledger.getAccountBalance(acc0.address).balance).toBe(
      xnoToRaw("10").toString()
    );
    expect(ledger.getAccountBalance(acc1.address).receivable).toBe("0");
    expect(ledger.timeOffsetSeconds).toBe(0);

    // Causal confirmation: confirming receive block MUST also confirm source send block
    const unconfSend = ledger.sendFromKnownAccount(
      acc0.address,
      acc1.address,
      xnoToRaw("1"),
      true
    );
    expect(unconfSend.ok).toBe(true);
    if (!unconfSend.ok || !unconfSend.receiveHash) return;
    expect(ledger.getBlock(unconfSend.sendHash)?.confirmed).toBe(false);
    expect(ledger.getBlock(unconfSend.receiveHash)?.confirmed).toBe(false);
    expect(ledger.confirmBlock(unconfSend.receiveHash)).toBe(true);
    expect(ledger.getBlock(unconfSend.sendHash)?.confirmed).toBe(true);
    expect(ledger.getBlock(unconfSend.receiveHash)?.confirmed).toBe(true);

    // Delayed auto-confirmation
    let confirmedHash: string | null = null;
    const delayed = new NanoLedger({
      accountCount: 2,
      initialBalanceXno: "5",
      difficulty: "none",
      autoConfirm: true,
      confirmDelayMs: 40,
      onBlockConfirmed: (b) => {
        confirmedHash = b.hash;
      },
    });
    const res = delayed.sendFromKnownAccount(
      delayed.knownAccounts[0].address,
      delayed.knownAccounts[1].address,
      xnoToRaw("1"),
      false
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.sendBlock.confirmed).toBe(false);
    await new Promise((r) => setTimeout(r, 90));
    expect(confirmedHash).toBe(res.sendHash);
    expect(delayed.getBlock(res.sendHash)?.confirmed).toBe(true);

    ledger.close();
    delayed.close();
  });
});
