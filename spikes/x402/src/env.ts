import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import { AccountId, PrivateKey } from "@hiero-ledger/sdk";

export const NETWORK = "hedera:testnet";
export const MIRROR_URL = "https://testnet.mirrornode.hedera.com";
export const HBAR = "0.0.0";
export const USDC_TESTNET = "0.0.429274";

const spikeDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(spikeDir, "..", "..");
export const SPIKE_ENV_FILE = resolve(spikeDir, ".env.spike");

loadDotenv({ path: resolve(repoRoot, ".env"), quiet: true });
loadDotenv({ path: resolve(spikeDir, ".env"), override: true, quiet: true });
loadDotenv({ path: SPIKE_ENV_FILE, override: true, quiet: true });

assertTestnet();

function assertTestnet(): void {
  const network = process.env.HEDERA_NETWORK ?? "testnet";
  if (network !== "testnet") {
    throw new Error(`Refusing to run: HEDERA_NETWORK is "${network}", only testnet is allowed`);
  }
  const mirror = process.env.HEDERA_MIRROR_URL;
  if (mirror && mirror.replace(/\/+$/, "") !== MIRROR_URL) {
    throw new Error(`Refusing to run: HEDERA_MIRROR_URL must be ${MIRROR_URL}`);
  }
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value || value.includes("xxxxx")) {
    throw new Error(`Missing environment variable ${name}`);
  }
  return value;
}

export function optionalEnv(name: string): string | undefined {
  const value = process.env[name];
  return value && !value.includes("xxxxx") ? value : undefined;
}

export function usdcTokenId(): string {
  return optionalEnv("HEDERA_USDC_TOKEN_ID") ?? USDC_TESTNET;
}

export async function parseAccountKey(accountId: string, keyText: string): Promise<PrivateKey> {
  const trimmed = keyText.trim().replace(/^0x/, "");
  if (trimmed.startsWith("30")) {
    return PrivateKey.fromStringDer(trimmed);
  }
  const response = await fetch(`${MIRROR_URL}/api/v1/accounts/${AccountId.fromString(accountId)}`);
  const account = (await response.json()) as { key?: { _type?: string } };
  if (account.key?._type === "ECDSA_SECP256K1") {
    return PrivateKey.fromStringECDSA(trimmed);
  }
  return PrivateKey.fromStringED25519(trimmed);
}

export async function operator(): Promise<{ id: string; key: PrivateKey }> {
  const id = requireEnv("HEDERA_OPERATOR_ID");
  return { id, key: await parseAccountKey(id, requireEnv("HEDERA_OPERATOR_KEY")) };
}

function assertSpikeEnvIgnored(): void {
  try {
    execFileSync("git", ["check-ignore", "-q", SPIKE_ENV_FILE], { cwd: spikeDir });
  } catch {
    throw new Error(`${SPIKE_ENV_FILE} is not ignored by git; refusing to write keys to it`);
  }
}

export function saveSpikeEnv(values: Record<string, string>): void {
  assertSpikeEnvIgnored();
  const existing = existsSync(SPIKE_ENV_FILE) ? readFileSync(SPIKE_ENV_FILE, "utf8") : "";
  const lines = existing.split("\n").filter((line) => {
    const name = line.split("=")[0];
    return line.trim() !== "" && !(name in values);
  });
  for (const [name, value] of Object.entries(values)) {
    lines.push(`${name}=${value}`);
    process.env[name] = value;
  }
  writeFileSync(SPIKE_ENV_FILE, `${lines.join("\n")}\n`, { mode: 0o600 });
  chmodSync(SPIKE_ENV_FILE, 0o600);
}
