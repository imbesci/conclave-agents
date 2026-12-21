/**
 * Temporal PayloadCodec: encrypts workflow inputs, signals, queries, failures and activity results before they
 * leave the worker or client, so Temporal's database and UI only ever hold ciphertext (AES-256-GCM).
 *
 * Security invariants (M4):
 * - `decode()` strictly REFUSES unencrypted plaintext payloads (no plaintext signal injection via Temporal UI/API).
 * - On AWS (`CONCLAVE_TEMPORAL_KMS_KEY_ID`): envelope encryption with KMS GenerateDataKey / Decrypt bound to
 *   EncryptionContext (`service=conclave-agents` + workflow/space context when available) and a bounded LRU DEK cache
 *   (preventing unbounded memory growth on `agents-api` polling).
 * - In k8s mode (`CONCLAVE_SERVICE_AUTH=k8s`), fails closed if `CONCLAVE_TEMPORAL_KMS_KEY_ID` is unset.
 * - Locally, stores its 0600 dev key in `CONCLAVE_TEMPORAL_CODEC_KEY_FILE` (default `/tmp/conclave-temporal-codec.key`,
 *   writable even under `readOnlyRootFilesystem: true`).
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DecryptCommand,
  GenerateDataKeyCommand,
  KMSClient,
} from "@aws-sdk/client-kms";
import type {
  DataConverter,
  Payload,
  PayloadCodec,
  SerializationContext,
} from "@temporalio/common";

const ENC_META = Buffer.from("binary/conclave-encrypted-v1");
const ENC_STR = "binary/conclave-encrypted-v1";
const MODE_LOCAL = Buffer.from("local-aes-256-gcm");
const MODE_KMS = Buffer.from("kms-aes-256-gcm");

const DEK_CACHE_MAX = 256;
const DEK_TTL_MS = 5 * 60_000;

function loadLocalKey(): Buffer {
  const inline = process.env.CONCLAVE_TEMPORAL_CODEC_KEY?.trim();
  if (inline) {
    const buf = /^[0-9a-f]{64}$/i.test(inline)
      ? Buffer.from(inline, "hex")
      : Buffer.from(inline, "base64");
    if (buf.length !== 32)
      throw new Error("CONCLAVE_TEMPORAL_CODEC_KEY must decode to 32 bytes");
    return buf;
  }
  const primary =
    process.env.CONCLAVE_TEMPORAL_CODEC_KEY_FILE ?? ".conclave/temporal-codec.key";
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
    // Fallback to writable /tmp under readOnlyRootFilesystem (N10).
    writeFileSync("/tmp/conclave-temporal-codec.key", key.toString("hex") + "\n", {
      mode: 0o600,
    });
    try {
      chmodSync("/tmp/conclave-temporal-codec.key", 0o600);
    } catch {
      // ignore on platforms without chmod
    }
  }
  return key;
}

function serializePayload(p: Payload): Buffer {
  const meta: Record<string, string> = {};
  for (const [k, v] of Object.entries(p.metadata ?? {})) {
    meta[k] = Buffer.from(v).toString("base64");
  }
  return Buffer.from(
    JSON.stringify({
      metadata: meta,
      data: p.data ? Buffer.from(p.data).toString("base64") : "",
    }),
  );
}

function deserializePayload(buf: Buffer): Payload {
  let obj: { metadata?: Record<string, string>; data?: string };
  try {
    obj = JSON.parse(buf.toString("utf8")) as {
      metadata?: Record<string, string>;
      data?: string;
    };
  } catch (err) {
    throw new Error(`corrupt decrypted Temporal payload: ${String(err)}`);
  }
  const metadata: Record<string, Uint8Array> = {};
  for (const [k, v] of Object.entries(obj.metadata ?? {})) {
    metadata[k] = Buffer.from(v, "base64");
  }
  return {
    metadata,
    data: obj.data ? Buffer.from(obj.data, "base64") : new Uint8Array(),
  };
}

function aesEncrypt(key: Buffer, plaintext: Buffer, aad?: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  if (aad) cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ct]);
}

function aesDecrypt(key: Buffer, blob: Buffer, aad?: Buffer): Buffer {
  if (blob.length < 28) throw new Error("corrupt encrypted Temporal payload");
  const iv = blob.subarray(0, 12);
  const tag = blob.subarray(12, 28);
  const ct = blob.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

function kmsContextFrom(ctx?: SerializationContext): Record<string, string> {
  const out: Record<string, string> = { service: "conclave-agents" };
  if (
    ctx &&
    "workflowId" in ctx &&
    typeof ctx.workflowId === "string" &&
    ctx.workflowId
  ) {
    out.workflow_id = ctx.workflowId;
  }
  return out;
}

export class LocalAesPayloadCodec implements PayloadCodec {
  private readonly key: Buffer;

  constructor(key?: Buffer) {
    this.key = key ?? loadLocalKey();
  }

  async encode(payloads: Payload[]): Promise<Payload[]> {
    return payloads.map((p) => ({
      metadata: { encoding: ENC_META, "conclave-cipher": MODE_LOCAL },
      data: aesEncrypt(this.key, serializePayload(p)),
    }));
  }

  async decode(payloads: Payload[]): Promise<Payload[]> {
    return payloads.map((p) => {
      const enc = p.metadata?.encoding
        ? Buffer.from(p.metadata.encoding).toString("utf8")
        : "";
      if (enc !== ENC_STR) {
        throw new Error(
          `refusing unencrypted Temporal payload (encoding=${enc || "none"})`,
        );
      }
      return deserializePayload(
        aesDecrypt(this.key, Buffer.from(p.data ?? [])),
      );
    });
  }
}

export class KmsPayloadCodec implements PayloadCodec {
  private readonly kms: KMSClient;
  private readonly keyId: string;
  private readonly dekCache = new Map<
    string,
    { plain: Buffer; expiresAt: number }
  >();

  constructor(
    keyId: string,
    region = process.env.AWS_REGION ?? "us-east-1",
    kms?: KMSClient,
  ) {
    this.keyId = keyId;
    this.kms = kms ?? new KMSClient({ region });
  }

  private getCachedDek(cacheKey: string): Buffer | undefined {
    const hit = this.dekCache.get(cacheKey);
    if (!hit) return undefined;
    if (hit.expiresAt <= Date.now()) {
      this.dekCache.delete(cacheKey);
      return undefined;
    }
    // Refresh LRU order.
    this.dekCache.delete(cacheKey);
    this.dekCache.set(cacheKey, hit);
    return hit.plain;
  }

  private setCachedDek(cacheKey: string, plain: Buffer): void {
    const now = Date.now();
    for (const [k, v] of this.dekCache) {
      if (v.expiresAt <= now) this.dekCache.delete(k);
    }
    while (this.dekCache.size >= DEK_CACHE_MAX) {
      const oldest = this.dekCache.keys().next().value;
      if (oldest === undefined) break;
      this.dekCache.delete(oldest);
    }
    this.dekCache.set(cacheKey, { plain, expiresAt: now + DEK_TTL_MS });
  }

  get cacheSize(): number {
    return this.dekCache.size;
  }

  async encode(
    payloads: Payload[],
    context?: SerializationContext,
  ): Promise<Payload[]> {
    if (payloads.length === 0) return [];
    const encCtx = kmsContextFrom(context);
    const dk = await this.kms.send(
      new GenerateDataKeyCommand({
        KeyId: this.keyId,
        KeySpec: "AES_256",
        EncryptionContext: encCtx,
      }),
    );
    if (!dk.Plaintext || !dk.CiphertextBlob)
      throw new Error("KMS GenerateDataKey returned empty key");
    const plain = Buffer.from(dk.Plaintext);
    const edk = Buffer.from(dk.CiphertextBlob);
    const ctxBytes = Buffer.from(JSON.stringify(encCtx));
    return payloads.map((p) => ({
      metadata: {
        encoding: ENC_META,
        "conclave-cipher": MODE_KMS,
        "conclave-edk": edk,
        "conclave-ctx": ctxBytes,
      },
      data: aesEncrypt(plain, serializePayload(p), ctxBytes),
    }));
  }

  async decode(
    payloads: Payload[],
    context?: SerializationContext,
  ): Promise<Payload[]> {
    const expectedWf =
      context &&
      "workflowId" in context &&
      typeof context.workflowId === "string" &&
      context.workflowId
        ? context.workflowId
        : undefined;
    return Promise.all(
      payloads.map(async (p) => {
        const enc = p.metadata?.encoding
          ? Buffer.from(p.metadata.encoding).toString("utf8")
          : "";
        if (enc !== ENC_STR) {
          throw new Error(
            `refusing unencrypted Temporal payload (encoding=${enc || "none"})`,
          );
        }
        const edkRaw = p.metadata?.["conclave-edk"];
        if (!edkRaw)
          throw new Error("missing KMS data key on encrypted Temporal payload");
        const edkBuf = Buffer.from(edkRaw);
        const ctxRaw = p.metadata?.["conclave-ctx"]
          ? Buffer.from(p.metadata["conclave-ctx"])
          : undefined;
        // N3: Pre-upgrade KMS payloads had no `conclave-ctx` and were encrypted without EncryptionContext.
        let encCtx: Record<string, string> | undefined;
        if (ctxRaw) {
          try {
            encCtx = JSON.parse(ctxRaw.toString("utf8")) as Record<
              string,
              string
            >;
          } catch {
            throw new Error(
              "corrupt KMS encryption context on Temporal payload",
            );
          }
          // M4 + C1: Verify workflow binding when both payload and serialization context carry a workflowId.
          // Temporal Schedules encode action.args with the template workflowId (`conclave-playbook:... -workflow`)
          // and append `-<RFC3339>` when spawning each scheduled execution; permit that exact prefix match
          // while still binding KMS Decrypt and AES-GCM AAD to the original encCtx.
          if (
            expectedWf &&
            encCtx.workflow_id &&
            encCtx.workflow_id !== expectedWf
          ) {
            const isScheduleFired =
              /^conclave-playbook[:\-].*-workflow$/.test(encCtx.workflow_id) &&
              expectedWf.startsWith(`${encCtx.workflow_id}-`);
            if (!isScheduleFired) {
              throw new Error(
                "Temporal payload workflow encryption context mismatch",
              );
            }
          }
        }
        const cacheKey = `${edkBuf.toString("base64")}:${ctxRaw?.toString("utf8") ?? ""}`;
        let plain = this.getCachedDek(cacheKey);
        if (!plain) {
          const dec = await this.kms.send(
            new DecryptCommand(
              encCtx
                ? { CiphertextBlob: edkBuf, EncryptionContext: encCtx }
                : { CiphertextBlob: edkBuf },
            ),
          );
          if (!dec.Plaintext)
            throw new Error("KMS Decrypt returned empty plaintext");
          plain = Buffer.from(dec.Plaintext);
          this.setCachedDek(cacheKey, plain);
        }
        return deserializePayload(
          aesDecrypt(plain, Buffer.from(p.data ?? []), ctxRaw),
        );
      }),
    );
  }
}

let cachedCodec: PayloadCodec | undefined;

export function createPayloadCodec(): PayloadCodec {
  if (cachedCodec) return cachedCodec;
  const kmsKey = process.env.CONCLAVE_TEMPORAL_KMS_KEY_ID?.trim();
  if (!kmsKey && process.env.CONCLAVE_SERVICE_AUTH === "k8s") {
    throw new Error(
      "CONCLAVE_TEMPORAL_KMS_KEY_ID is required in k8s mode so Temporal history is encrypted with KMS",
    );
  }
  cachedCodec = kmsKey
    ? new KmsPayloadCodec(kmsKey)
    : new LocalAesPayloadCodec();
  return cachedCodec;
}

export function createDataConverter(): DataConverter {
  return {
    payloadCodecs: [createPayloadCodec()],
    failureConverterPath: fileURLToPath(
      new URL("./failure-converter.ts", import.meta.url),
    ),
  };
}
