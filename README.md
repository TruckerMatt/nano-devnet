# nano-devnet

**Anvil / Hardhat for Nano (XNO)** — a zero-config local Nano block-lattice simulator with real Ed25519/BLAKE2b cryptography, BLAKE2b-64 Proof-of-Work, standard JSON-RPC, live WebSocket confirmation streams, chaos testing, and a built-in Explorer UI.

> **WARNING:** `nano-devnet` is strictly for **local development and automated testing**. Never send real mainnet XNO to devnet addresses and never use the default devnet mnemonic on mainnet.

## Quickstart (CLI)

```bash
npx nano-devnet
```

On startup, `nano-devnet` prints:
- **HTTP JSON-RPC:** `http://127.0.0.1:7076`
- **WebSocket:** `ws://127.0.0.1:7076/ws`
- **Explorer & Debugger UI:** `http://127.0.0.1:7076/explorer`
- Deterministic **Genesis / Faucet** address and **10 pre-funded accounts** (`1000 XNO` each) with real signed open/send block chains.

### CLI Options

| Flag | Default | Description |
| :--- | :--- | :--- |
| `--port <n>` | `7076` | HTTP JSON-RPC & Explorer port (`0` for ephemeral) |
| `--ws-port <n>` | *(shared)* | Optional dedicated WebSocket port |
| `--host <addr>` | `127.0.0.1` | Bind host (supports IPv6 e.g. `::1`) |
| `--accounts <n>` | `10` | Number of pre-funded dev accounts (`1..50`) |
| `--balance <xno>` | `1000` | Initial XNO balance per account |
| `--mnemonic <phrase>` | *(test vector)* | Custom 24-word BIP39 mnemonic |
| `--difficulty <preset>` | `dev` | PoW preset: `dev` (`0xfff0...`), `none` (`0x0`), or `mainnet` |
| `--confirm-delay <ms>` | `0` | Simulated auto-confirmation delay in ms |
| `--no-auto-confirm` | `false` | Leave blocks unconfirmed until `devnet_confirm_block` |
| `--state-file <path>` | *(none)* | Restore state on startup and persist atomically on exit |
| `--cors <origin>` | *(same-host)* | Allowed CORS origin (`*` only if explicitly needed) |
| `--quiet` | `false` | Suppress startup banner |

## Programmatic Usage (Vitest / CI)

```ts
import { createNanoDevnet, xnoToRaw } from "nano-devnet";

const devnet = await createNanoDevnet({
  port: 0, // OS-assigned ephemeral port
  accountCount: 3,
  initialBalanceXno: "100",
  difficulty: "dev",
});

console.log(devnet.rpcUrl, devnet.wsUrl);
const snap = devnet.snapshot();

devnet.faucet(devnet.accounts[0].address, xnoToRaw("10"), true);
// ... run your Nano402 / WebNano / wallet integration tests ...

devnet.revert(snap);
await devnet.close();
```

## Supported RPC Actions

### Standard Nano RPC
- **Node & Consensus:** `version`, `telemetry`, `block_count`, `active_difficulty`, `confirmation_quorum`, `confirmation_active`
- **Accounts:** `account_info`, `account_balance`, `accounts_balances`, `accounts_frontiers`, `account_history`, `receivable` / `pending`, `accounts_receivable` / `accounts_pending` (supports `include_only_confirmed` and `only_confirmed`)
- **Blocks:** `block_info`, `blocks_info`, `process` (full Ed25519-BLAKE2b signature, BLAKE2b state-block hash, PoW, fork, gap, balance-mismatch, and unreceivable checks)
- **Work & Utils:** `work_generate`, `work_validate` (separate send/receive thresholds), `account_key`, `validate_account_number`

### Devnet Admin & Chaos Helpers (`devnet_*`)
- `devnet_info` — genesis, difficulty, virtual clock, active chaos config
- `devnet_accounts` — known test accounts, balances, receivables, and private keys
- `devnet_recent_blocks` — recent blocks for the Explorer UI
- `devnet_faucet` — send XNO from Genesis to any valid `nano_` address
- `devnet_send` — send XNO from any known devnet account
- `devnet_receive_all` — pocket pending receivables for one or all devnet accounts
- `devnet_confirm_block` — manually confirm a block (and its causal ancestors/source sends)
- `devnet_snapshot` / `devnet_revert` / `devnet_reset` — fast deterministic test isolation
- `devnet_advance_time` / `devnet_set_time` — virtual clock manipulation
- `devnet_set_chaos` — inject `latencyMs`, `failNextRpc` (`429`/`503`/etc.), `confirmDelayMs`, `autoConfirm`, or `difficulty`

*(Admin `devnet_*` actions bypass `failNextRpc` so chaos can always be cleared.)*

## WebSocket Confirmation Stream

Connect to `ws://127.0.0.1:7076/ws` and send standard Nano WebSocket messages:
- `{"action":"subscribe","topic":"confirmation","ack":true,"options":{"accounts":["nano_..."]}}`
- `{"action":"update","topic":"confirmation","options":{"accounts_add":[...],"accounts_del":[...]}}`
- `{"action":"unsubscribe","topic":"confirmation"}`
- `{"action":"ping","id":"1"}` → `{"ack":"pong","time":"...","id":"1"}`

## Ecosystem Links

- **Nano402 (HTTP 402 / `x402` v2 middleware):** https://github.com/TruckerMatt/nano402
- **WebNano (Extension, PWA & Android APK):** https://github.com/TruckerMatt/webnano
- **NanoPlace (1000×1000 Feeless Canvas):** https://github.com/TruckerMatt/nano-place

## License

MIT © TruckerMatt
