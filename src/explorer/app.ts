interface DevnetAccountRow {
  index: number;
  label: string;
  address: string;
  balance: string;
  balanceXno: string;
  receivable: string;
  receivableXno: string;
}

interface RecentBlockRow {
  hash: string;
  subtype: "send" | "receive" | "change";
  isOpen?: boolean;
  account: string;
  linkAsAccount: string;
  amount: string;
  amountXno: string;
  confirmed: boolean;
  localTimestamp: number;
  block: Record<string, unknown>;
}

function getEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

const wsDot = getEl<HTMLSpanElement>("ws-dot");
const wsLabel = getEl<HTMLSpanElement>("ws-label");
const blockCountPill = getEl<HTMLSpanElement>("block-count-pill");
const timePill = getEl<HTMLSpanElement>("time-pill");
const snapshotBtn = getEl<HTMLButtonElement>("snapshot-btn");
const revertBtn = getEl<HTMLButtonElement>("revert-btn");
const resetBtn = getEl<HTMLButtonElement>("reset-btn");
const toastEl = getEl<HTMLDivElement>("toast");

const accountsTbody = getEl<HTMLTableSectionElement>("accounts-tbody");
const receiveAllBtn = getEl<HTMLButtonElement>("receive-all-btn");
const sendForm = getEl<HTMLFormElement>("send-form");
const sendFrom = getEl<HTMLSelectElement>("send-from");
const sendTo = getEl<HTMLInputElement>("send-to");
const sendAmount = getEl<HTMLInputElement>("send-amount");
const sendAutoReceive = getEl<HTMLInputElement>("send-autoreceive");

const chaosDifficulty = getEl<HTMLSelectElement>("chaos-difficulty");
const chaosDelay = getEl<HTMLInputElement>("chaos-delay");
const chaosAutoConfirm = getEl<HTMLInputElement>("chaos-autoconfirm");
const chaosApplyBtn = getEl<HTMLButtonElement>("chaos-apply-btn");
const chaosFail429Btn = getEl<HTMLButtonElement>("chaos-fail429-btn");
const advanceTimeBtn = getEl<HTMLButtonElement>("advance-time-btn");
const chaosStatus = getEl<HTMLParagraphElement>("chaos-status");

const blocksList = getEl<HTMLDivElement>("blocks-list");
const refreshBlocksBtn = getEl<HTMLButtonElement>("refresh-blocks-btn");
const blockInspector = getEl<HTMLPreElement>("block-inspector");

const rpcPreset = getEl<HTMLSelectElement>("rpc-preset");
const rpcRequest = getEl<HTMLTextAreaElement>("rpc-request");
const rpcResponse = getEl<HTMLPreElement>("rpc-response");
const rpcRunBtn = getEl<HTMLButtonElement>("rpc-run-btn");

let lastSnapshotId: string | null = null;
let cachedAccounts: DevnetAccountRow[] = [];
let toastTimer: number | null = null;

function showToast(msg: string): void {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.hidden = true;
  }, 2600);
}

function shortAddr(addr: string): string {
  return addr.length > 20 ? `${addr.slice(0, 12)}…${addr.slice(-6)}` : addr;
}

function shortHash(hash: string): string {
  return hash.length > 16 ? `${hash.slice(0, 8)}…${hash.slice(-6)}` : hash;
}

async function rpc(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch("/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(typeof data.error === "string" ? data.error : `HTTP ${res.status}`);
  }
  return data;
}

async function refreshInfo(): Promise<void> {
  const info = (await rpc({ action: "devnet_info" })) as {
    blockCount: { count: number; cemented: number };
    difficulty: string;
    virtualTimeSeconds: number;
    chaos: { autoConfirm: boolean; confirmDelayMs: number; failNextRpc: number };
  };
  blockCountPill.textContent = `Blocks: ${info.blockCount.count} (${info.blockCount.cemented} conf)`;
  timePill.textContent = `Time: ${new Date(info.virtualTimeSeconds * 1000).toLocaleTimeString()}`;
  chaosDifficulty.value = info.difficulty;
  chaosDelay.value = String(info.chaos.confirmDelayMs);
  chaosAutoConfirm.checked = info.chaos.autoConfirm;
  chaosStatus.textContent = `Active: ${info.difficulty} PoW · ${info.chaos.confirmDelayMs}ms delay · failNext=${info.chaos.failNextRpc}`;
}

async function refreshAccounts(): Promise<void> {
  const data = (await rpc({ action: "devnet_accounts" })) as {
    genesis: { address: string };
    accounts: DevnetAccountRow[];
  };
  cachedAccounts = data.accounts;
  accountsTbody.replaceChildren();

  const prevFrom = sendFrom.value;
  sendFrom.replaceChildren();
  const genesisOpt = document.createElement("option");
  genesisOpt.value = "FAUCET";
  genesisOpt.textContent = "Genesis / Faucet";
  sendFrom.appendChild(genesisOpt);

  for (const acc of data.accounts) {
    const opt = document.createElement("option");
    opt.value = acc.address;
    opt.textContent = `${acc.label} (${acc.balanceXno} XNO)`;
    sendFrom.appendChild(opt);

    const tr = document.createElement("tr");

    const tdIdx = document.createElement("td");
    tdIdx.textContent = String(acc.index);
    tr.appendChild(tdIdx);

    const tdAddr = document.createElement("td");
    tdAddr.className = "addr-cell";
    tdAddr.textContent = acc.address;
    tr.appendChild(tdAddr);

    const tdBal = document.createElement("td");
    tdBal.className = "num";
    tdBal.textContent = acc.balanceXno;
    tr.appendChild(tdBal);

    const tdPend = document.createElement("td");
    tdPend.className = "num";
    tdPend.textContent = acc.receivableXno;
    tr.appendChild(tdPend);

    const tdAct = document.createElement("td");
    const row = document.createElement("div");
    row.className = "btn-row";

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "btn btn-sm";
    copyBtn.textContent = "Copy";
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(acc.address);
        showToast("Copied address!");
      } catch {
        showToast("Copy failed");
      }
    });

    const faucetBtn = document.createElement("button");
    faucetBtn.type = "button";
    faucetBtn.className = "btn btn-sm btn-primary";
    faucetBtn.textContent = "+10 XNO";
    faucetBtn.addEventListener("click", async () => {
      try {
        await rpc({
          action: "devnet_faucet",
          account: acc.address,
          amountXno: "10",
          autoReceive: true,
        });
        showToast(`Sent 10 XNO to ${acc.label}`);
        await refreshAll();
      } catch (err) {
        showToast(err instanceof Error ? err.message : "Faucet failed");
      }
    });

    row.appendChild(copyBtn);
    row.appendChild(faucetBtn);
    tdAct.appendChild(row);
    tr.appendChild(tdAct);
    accountsTbody.appendChild(tr);
  }

  if (prevFrom) sendFrom.value = prevFrom;
}

async function refreshBlocks(): Promise<void> {
  const data = (await rpc({ action: "devnet_recent_blocks", count: 30 })) as {
    blocks: RecentBlockRow[];
  };
  blocksList.replaceChildren();
  for (const b of data.blocks) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "block-item";

    const left = document.createElement("div");
    const badge = document.createElement("span");
    badge.className = `badge badge-${b.subtype}`;
    badge.textContent = b.isOpen ? "open" : b.subtype;

    const hashSpan = document.createElement("span");
    hashSpan.className = "mono";
    hashSpan.textContent = ` ${shortHash(b.hash)} `;

    const acctSpan = document.createElement("span");
    acctSpan.className = "hint";
    acctSpan.textContent = shortAddr(b.account);

    left.appendChild(badge);
    left.appendChild(hashSpan);
    left.appendChild(acctSpan);

    const right = document.createElement("span");
    right.className = "mono";
    right.textContent = `${b.amountXno} XNO ${b.confirmed ? "✓" : "…"}`;

    item.appendChild(left);
    item.appendChild(right);
    item.addEventListener("click", () => {
      blockInspector.textContent = JSON.stringify(b, null, 2);
    });
    blocksList.appendChild(item);
  }
}

async function refreshAll(): Promise<void> {
  await Promise.all([refreshInfo(), refreshAccounts(), refreshBlocks()]);
}

function setPreset(name: string): void {
  const acct0 = cachedAccounts[0]?.address ?? "nano_...";
  const presets: Record<string, Record<string, unknown>> = {
    block_count: { action: "block_count" },
    version: { action: "version" },
    active_difficulty: { action: "active_difficulty" },
    devnet_info: { action: "devnet_info" },
    devnet_accounts: { action: "devnet_accounts" },
    account_info: {
      action: "account_info",
      account: acct0,
      representative: "true",
      receivable: "true",
    },
    work_generate: {
      action: "work_generate",
      hash: "0".repeat(64),
    },
  };
  rpcRequest.value = JSON.stringify(presets[name] ?? presets.block_count, null, 2);
}

function runSafe(fn: () => Promise<void>, label: string): void {
  void fn().catch((err) => {
    showToast(err instanceof Error ? err.message : `${label} failed`);
  });
}

// Event bindings
snapshotBtn.addEventListener("click", () =>
  runSafe(async () => {
    const res = (await rpc({ action: "devnet_snapshot" })) as { id: string };
    lastSnapshotId = res.id;
    revertBtn.disabled = false;
    showToast(`Saved snapshot ${res.id.slice(0, 13)}…`);
  }, "Snapshot")
);

revertBtn.addEventListener("click", () =>
  runSafe(async () => {
    if (!lastSnapshotId) return;
    await rpc({ action: "devnet_revert", id: lastSnapshotId });
    showToast("Reverted to snapshot!");
    await refreshAll();
  }, "Revert")
);

resetBtn.addEventListener("click", () =>
  runSafe(async () => {
    await rpc({ action: "devnet_reset" });
    lastSnapshotId = null;
    revertBtn.disabled = true;
    showToast("Devnet reset to genesis state");
    await refreshAll();
  }, "Reset")
);

receiveAllBtn.addEventListener("click", () =>
  runSafe(async () => {
    const res = (await rpc({ action: "devnet_receive_all" })) as { received: string[] };
    showToast(`Pocketed ${res.received.length} pending block(s)`);
    await refreshAll();
  }, "Receive all")
);

sendForm.addEventListener("submit", async (evt) => {
  evt.preventDefault();
  try {
    const to = sendTo.value.trim();
    const amountXno = sendAmount.value.trim();
    const autoReceive = sendAutoReceive.checked;
    if (sendFrom.value === "FAUCET") {
      await rpc({ action: "devnet_faucet", account: to, amountXno, autoReceive });
    } else {
      await rpc({
        action: "devnet_send",
        from: sendFrom.value,
        to,
        amountXno,
        autoReceive,
      });
    }
    showToast(`Sent ${amountXno} XNO`);
    await refreshAll();
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Send failed");
  }
});

chaosApplyBtn.addEventListener("click", () =>
  runSafe(async () => {
    await rpc({
      action: "devnet_set_chaos",
      difficulty: chaosDifficulty.value,
      confirmDelayMs: Number(chaosDelay.value) || 0,
      autoConfirm: chaosAutoConfirm.checked,
    });
    showToast("Updated devnet chaos settings");
    await refreshInfo();
  }, "Apply chaos settings")
);

chaosFail429Btn.addEventListener("click", () =>
  runSafe(async () => {
    await rpc({
      action: "devnet_set_chaos",
      failNextRpc: 1,
      failStatus: 429,
      failMessage: "Rate limit exceeded (simulated devnet chaos)",
    });
    showToast("Next standard RPC will return HTTP 429");
    await refreshInfo();
  }, "Fail next RPC")
);

advanceTimeBtn.addEventListener("click", () =>
  runSafe(async () => {
    await rpc({ action: "devnet_advance_time", seconds: 3600 });
    showToast("Advanced virtual clock by +1 hour");
    await refreshInfo();
  }, "Advance clock")
);

refreshBlocksBtn.addEventListener("click", () =>
  runSafe(() => refreshBlocks(), "Refresh blocks")
);
rpcPreset.addEventListener("change", () => setPreset(rpcPreset.value));

rpcRunBtn.addEventListener("click", async () => {
  try {
    const parsed = JSON.parse(rpcRequest.value) as Record<string, unknown>;
    const res = await fetch("/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(parsed),
    });
    const data = await res.json();
    rpcResponse.textContent = `// HTTP ${res.status}\n${JSON.stringify(data, null, 2)}`;
  } catch (err) {
    rpcResponse.textContent = `// Error: ${err instanceof Error ? err.message : String(err)}`;
  }
});

// Live WebSocket subscription (debounced refresh to avoid bursts)
let wsRefreshTimer: number | null = null;
function scheduleRefreshAll(): void {
  if (wsRefreshTimer !== null) return;
  wsRefreshTimer = window.setTimeout(() => {
    wsRefreshTimer = null;
    void refreshAll().catch(() => {});
  }, 150);
}

function connectWs(): void {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
  ws.addEventListener("open", () => {
    wsDot.classList.add("open");
    wsLabel.textContent = "WS Live";
    ws.send(JSON.stringify({ action: "subscribe", topic: "confirmation" }));
  });
  ws.addEventListener("message", () => {
    scheduleRefreshAll();
  });
  ws.addEventListener("close", () => {
    wsDot.classList.remove("open");
    wsLabel.textContent = "WS Reconnecting…";
    window.setTimeout(connectWs, 2000);
  });
}

async function init(): Promise<void> {
  await refreshAll();
  setPreset("block_count");
  connectWs();
}

runSafe(() => init(), "Initialize explorer");
