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
| `--difficulty <preset>` | `dev` | PoW preset: `dev` (`0xfff0...`), `none` (`0x0`), or `mainnet` (see below) |
| `--confirm-delay <ms>` | `0` | Simulated auto-confirmation delay in ms |
| `--no-auto-confirm` | `false` | Leave blocks unconfirmed until `devnet_confirm_block` |
| `--state-file <path>` | *(none)* | Restore state on startup and persist atomically on exit |
| `--cors <origin>` | *(same-host)* | One extra allowed browser origin, which can also read private keys and the mnemonic, so name only a site you trust. `*` lets any website call the devnet, but private keys and the mnemonic are left out of replies to other websites |
| `--quiet` | `false` | Suppress startup banner |

**Mainnet difficulty.** With `--difficulty mainnet` (or a custom threshold above `dev`), blocks you submit through `process` need real mainnet work, which you must generate yourself: `work_generate` refuses it. Blocks made by the devnet itself (`devnet_faucet`, `devnet_send`, `devnet_receive_all`) skip proof of work, because solving it in JavaScript would block the server for minutes.

**Exposure.** There is no authentication. Binding to a non-loopback `--host` lets everyone who can reach the port use every action, including `devnet_accounts`, which returns private keys. The state file holds the seed and private keys; it is written readable by its owner only (POSIX systems). On a non-loopback `--host`, open the explorer by IP address (`http://192.168.1.5:7076/explorer`): a page opened by a host name is refused, because that is how DNS rebinding attacks look. Add `--cors http://<name>:<port>` to allow a name.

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
- **Accounts:** `account_info`, `account_balance`, `accounts_balances`, `accounts_frontiers`, `account_history`, `receivable` / `pending`, `accounts_receivable` / `accounts_pending` (`include_only_confirmed` defaults to `true`)
- **Blocks:** `block_info`, `blocks_info`, `process` (full Ed25519-BLAKE2b signature, BLAKE2b state-block hash, PoW, fork, gap, balance, and unreceivable checks)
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

## Differences From a Real Node

RPC behaviour follows the [Nano RPC documentation](https://docs.nano.org/commands/rpc-protocol/) and the error texts of nano-node V27.1 where implemented:
- `process` reads `block` as a JSON string. Send an object only with `json_block: "true"`; otherwise the reply is `Block is invalid` (plus a `devnet_hint`).
- `account_balance`, `accounts_balances`, `receivable` and `accounts_receivable` count only confirmed blocks unless `include_only_confirmed` is `"false"`. `only_confirmed` is not a real parameter and is ignored.
- `account_history` accepts `count: "-1"`, returns `previous` when more blocks remain, and shows change blocks only with `raw: "true"`. Hidden change blocks do not use up `count`.

What this simulator does **not** reproduce, so passing here proves nothing about it:
- **Forks and rollback.** There is one ledger and no voting. The first block wins; a competing block is always refused with `Fork`, and an accepted block is never rolled back.
- **Epoch and legacy blocks.** Only state blocks without epoch upgrades are supported.
- **Confirmation timing.** By default a block is confirmed before `process` replies, so a WebSocket confirmation can arrive before the reply and code that forgets to wait for confirmation still passes. Test that code with `--confirm-delay` or `--no-auto-confirm`; the starting funds of the test accounts are always confirmed.
- **Order and wording of some checks.** For a block with several faults, or malformed fields, the error may differ from a real node's.
- **Network limits.** No peers, bandwidth limits, block-processing queue or RPC permissions (`enable_control`).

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
