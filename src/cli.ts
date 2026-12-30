import { rawToXno } from "./ledger";
import { createNanoDevnet } from "./server";
import type { DevnetOptions, DifficultyPreset } from "./types";
import { VERSION } from "./version";

function printHelp(): void {
  console.log(`
nano-devnet v${VERSION} — Anvil/Hardhat-style local Nano (XNO) block-lattice simulator

USAGE:
  npx nano-devnet [options]

OPTIONS:
  --port <number>          HTTP JSON-RPC & Explorer port (default: 7076)
  --ws-port <number>       Optional dedicated WebSocket port (default: shares HTTP port at /ws)
  --host <string>          Bind host (default: 127.0.0.1)
  --accounts <number>      Number of pre-funded dev accounts, 1..50 (default: 10)
  --balance <xno>          Initial XNO balance per account (default: 1000)
  --mnemonic <phrase>      Custom BIP39 mnemonic (default: devnet test mnemonic)
  --difficulty <preset>    PoW preset: dev | none | mainnet (default: dev)
  --confirm-delay <ms>     Auto-confirmation delay in ms (default: 0)
  --no-auto-confirm        Leave new blocks unconfirmed until devnet_confirm_block
  --state-file <path>      Load state on startup and save on clean exit
  --cors <origin>          Allowed CORS origin (use "*" only if needed locally)
  --quiet                  Suppress startup banner
  -v, --version            Show version
  -h, --help               Show this help
`);
}

function parseArgs(argv: string[]): DevnetOptions {
  const opts: DevnetOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const rawArg = argv[i];
    const eqIdx = rawArg.startsWith("--") ? rawArg.indexOf("=") : -1;
    const arg = eqIdx >= 0 ? rawArg.slice(0, eqIdx) : rawArg;
    const inlineVal = eqIdx >= 0 ? rawArg.slice(eqIdx + 1) : undefined;
    const next = () => {
      const val = inlineVal !== undefined ? inlineVal : argv[++i];
      if (val === undefined || val === "") {
        throw new Error(`Missing value for ${arg}`);
      }
      return val;
    };
    switch (arg) {
      case "-h":
      case "--help":
        printHelp();
        process.exit(0);
      case "-v":
      case "--version":
        console.log(VERSION);
        process.exit(0);
      case "--port": {
        const s = next();
        const n = s.length > 0 ? Number(s) : Number.NaN;
        if (!Number.isInteger(n) || n < 0 || n > 65535) {
          throw new Error("--port must be an integer between 0 and 65535");
        }
        opts.port = n;
        break;
      }
      case "--ws-port": {
        const s = next();
        const n = s.length > 0 ? Number(s) : Number.NaN;
        if (!Number.isInteger(n) || n < 0 || n > 65535) {
          throw new Error("--ws-port must be an integer between 0 and 65535");
        }
        opts.wsPort = n;
        break;
      }
      case "--host":
        opts.host = next();
        break;
      case "--accounts": {
        const s = next();
        const n = s.length > 0 ? Number(s) : Number.NaN;
        if (!Number.isInteger(n) || n < 1 || n > 50) {
          throw new Error("--accounts must be an integer between 1 and 50");
        }
        opts.accountCount = n;
        break;
      }
      case "--balance":
        opts.initialBalanceXno = next();
        break;
      case "--mnemonic":
        opts.mnemonic = next();
        break;
      case "--difficulty": {
        const d = next();
        if (d !== "dev" && d !== "none" && d !== "mainnet") {
          throw new Error("--difficulty must be one of: dev, none, mainnet");
        }
        opts.difficulty = d as DifficultyPreset;
        break;
      }
      case "--confirm-delay": {
        const s = next();
        const n = s.length > 0 ? Number(s) : Number.NaN;
        if (!Number.isFinite(n) || n < 0) {
          throw new Error("--confirm-delay must be a non-negative number");
        }
        opts.confirmDelayMs = Math.floor(n);
        break;
      }
      case "--no-auto-confirm":
        opts.autoConfirm = false;
        break;
      case "--state-file":
        opts.stateFile = next();
        break;
      case "--cors":
        opts.corsOrigin = next();
        break;
      case "--quiet":
        opts.quiet = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const devnet = await createNanoDevnet(opts);

  if (!opts.quiet) {
    const isLoopback =
      devnet.host === "127.0.0.1" ||
      devnet.host === "localhost" ||
      devnet.host === "::1";

    console.log("╔══════════════════════════════════════════════════════════════╗");
    console.log(`║   nano-devnet v${VERSION} — Local Nano (XNO) Block-Lattice Devnet   ║`);
    console.log("║   WARNING: LOCAL DEVNET ONLY — DO NOT SEND MAINNET XNO!      ║");
    console.log("╚══════════════════════════════════════════════════════════════╝");
    if (!isLoopback) {
      console.log(
        `\n[!] Binding to non-loopback host (${devnet.host}). No authentication: anyone who can reach it can read private keys and move funds.`
      );
    }
    console.log(`\nRPC Endpoint : ${devnet.rpcUrl}`);
    console.log(`WebSocket    : ${devnet.wsUrl}`);
    console.log(`Explorer UI  : ${devnet.explorerUrl}`);
    console.log(
      `PoW Preset   : ${devnet.ledger.difficulty} (threshold 0x${devnet.ledger.getThresholdHex(false)})`
    );
    if (devnet.mnemonic) {
      console.log(`Mnemonic     : ${devnet.mnemonic}`);
    }
    console.log(`\nGenesis / Faucet:\n  ${devnet.genesis.address}`);
    console.log("\nAvailable Accounts");
    console.log("==================");
    for (const acc of devnet.accounts) {
      const bal = rawToXno(devnet.ledger.getAccountBalance(acc.address).balance);
      console.log(`(${acc.index}) ${acc.address} (${bal} XNO)`);
      console.log(`    Private Key: ${acc.privateKey}`);
    }
    console.log("\nPress Ctrl+C to stop.\n");
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    let exitCode = 0;
    try {
      await devnet.close();
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      exitCode = 1;
    } finally {
      process.exit(exitCode);
    }
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
