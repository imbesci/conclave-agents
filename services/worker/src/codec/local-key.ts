import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { dirname } from "node:path";

export function loadLocalKey(): Buffer {
  const inline = process.env.CONCLAVE_TEMPORAL_CODEC_KEY?.trim();
  if (inline) {
    const buf = /^[0-9a-f]{64}$/i.test(inline) ? Buffer.from(inline, "hex") : Buffer.from(inline, "base64");
    if (buf.length !== 32) throw new Error("CONCLAVE_TEMPORAL_CODEC_KEY must decode to 32 bytes");
    return buf;
  }
  const primary = process.env.CONCLAVE_TEMPORAL_CODEC_KEY_FILE ?? ".conclave/temporal-codec.key";
  for (const candidate of [primary, "/tmp/conclave-temporal-codec.key"]) {
    if (existsSync(candidate)) {
      const buf = Buffer.from(readFileSync(candidate, "utf8").trim(), "hex");
      if (buf.length === 32) return buf;
    }
  }
  const key = randomBytes(32);
  try {
    mkdirSync(dirname(primary), { recursive: true });
    writeFileSync(primary, key.toString("hex") + "\n", { mode: 0o600 });
    chmodSync(primary, 0o600);
  } catch {
    writeFileSync("/tmp/conclave-temporal-codec.key", key.toString("hex") + "\n", {
      mode: 0o600,
    });
    try {
      chmodSync("/tmp/conclave-temporal-codec.key", 0o600);
    } catch {}
  }
  return key;
}
