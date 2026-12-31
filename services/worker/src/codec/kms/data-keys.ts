import { KMSClient, GenerateDataKeyCommand } from "@aws-sdk/client-kms";
import {
  DEK_CACHE_MAX,
  DEK_TTL_MS,
  ENCODE_DEK_CACHE_MAX,
  ENCODE_DEK_TTL_MS,
  ENCODE_DEK_MAX_USES,
} from "../limits.ts";

type EncodeDekEntry = {
  plain: Buffer;
  edk: Buffer;
  ctxBytes: Buffer;
  expiresAt: number;
  uses: number;
};

export type KmsCodecOptions = {
  dekCacheMax?: number;
  dekTtlMs?: number;
  encodeDekCacheMax?: number;
  encodeDekTtlMs?: number;
  encodeDekMaxUses?: number;
  now?: () => number;
};

export class KmsDataKeys {
  protected readonly kms: KMSClient;
  private readonly keyId: string;
  private readonly dekCacheMax: number;
  private readonly dekTtlMs: number;
  private readonly encodeDekCacheMax: number;
  private readonly encodeDekTtlMs: number;
  private readonly encodeDekMaxUses: number;
  private readonly now: () => number;
  private readonly dekCache = new Map<string, { plain: Buffer; expiresAt: number }>();
  private readonly encodeDekCache = new Map<string, EncodeDekEntry>();
  private readonly encodeDekInflight = new Map<string, Promise<EncodeDekEntry>>();
  private destroyed = false;

  constructor(
    keyId: string,
    region = process.env.AWS_REGION ?? "us-east-1",
    kms?: KMSClient,
    opts?: KmsCodecOptions,
  ) {
    this.keyId = keyId;
    this.kms = kms ?? new KMSClient({ region });
    this.dekCacheMax = Math.max(1, opts?.dekCacheMax ?? DEK_CACHE_MAX);
    this.dekTtlMs = Math.max(0, opts?.dekTtlMs ?? DEK_TTL_MS);
    this.encodeDekCacheMax = Math.max(1, opts?.encodeDekCacheMax ?? ENCODE_DEK_CACHE_MAX);
    this.encodeDekTtlMs = Math.max(0, opts?.encodeDekTtlMs ?? ENCODE_DEK_TTL_MS);
    this.encodeDekMaxUses = Math.max(1, opts?.encodeDekMaxUses ?? ENCODE_DEK_MAX_USES);
    this.now = opts?.now ?? Date.now;
  }

  protected assertAlive(): void {
    if (this.destroyed) {
      throw new Error("KmsPayloadCodec has been destroyed");
    }
  }

  private hasCachedDek(cacheKey: string): boolean {
    if (this.destroyed || this.dekTtlMs <= 0) return false;
    const hit = this.dekCache.get(cacheKey);
    if (!hit) return false;
    if (hit.expiresAt <= this.now()) {
      hit.plain.fill(0);
      this.dekCache.delete(cacheKey);
      return false;
    }
    return true;
  }

  protected getCachedDek(cacheKey: string): Buffer | undefined {
    if (this.destroyed || this.dekTtlMs <= 0) return undefined;
    const hit = this.dekCache.get(cacheKey);
    if (!hit) return undefined;
    if (hit.expiresAt <= this.now()) {
      hit.plain.fill(0);
      this.dekCache.delete(cacheKey);
      return undefined;
    }
    this.dekCache.delete(cacheKey);
    this.dekCache.set(cacheKey, hit);
    return Buffer.from(hit.plain);
  }

  protected setCachedDek(cacheKey: string, plain: Buffer): void {
    if (this.destroyed || this.dekTtlMs <= 0) return;
    const now = this.now();
    for (const [k, v] of this.dekCache) {
      if (v.expiresAt <= now) {
        v.plain.fill(0);
        this.dekCache.delete(k);
      }
    }
    while (this.dekCache.size >= this.dekCacheMax) {
      const oldest = this.dekCache.keys().next().value;
      if (oldest === undefined) break;
      this.dekCache.get(oldest)?.plain.fill(0);
      this.dekCache.delete(oldest);
    }
    const prev = this.dekCache.get(cacheKey);
    prev?.plain.fill(0);
    this.dekCache.set(cacheKey, {
      plain: Buffer.from(plain),
      expiresAt: now + this.dekTtlMs,
    });
  }

  private getCachedEncodeDek(ctxJson: string, neededUses: number): EncodeDekEntry | undefined {
    if (this.destroyed || this.encodeDekTtlMs <= 0) return undefined;
    const hit = this.encodeDekCache.get(ctxJson);
    if (!hit) return undefined;
    if (hit.expiresAt <= this.now() || hit.uses + neededUses > this.encodeDekMaxUses) {
      hit.plain.fill(0);
      this.encodeDekCache.delete(ctxJson);
      return undefined;
    }
    this.encodeDekCache.delete(ctxJson);
    this.encodeDekCache.set(ctxJson, hit);
    return hit;
  }

  private setCachedEncodeDek(ctxJson: string, entry: EncodeDekEntry): void {
    if (this.destroyed || this.encodeDekTtlMs <= 0) return;
    const now = this.now();
    for (const [k, v] of this.encodeDekCache) {
      if (v.expiresAt <= now) {
        v.plain.fill(0);
        this.encodeDekCache.delete(k);
      }
    }
    while (this.encodeDekCache.size >= this.encodeDekCacheMax) {
      const oldest = this.encodeDekCache.keys().next().value;
      if (oldest === undefined) break;
      this.encodeDekCache.get(oldest)?.plain.fill(0);
      this.encodeDekCache.delete(oldest);
    }
    const prev = this.encodeDekCache.get(ctxJson);
    if (prev && prev !== entry) prev.plain.fill(0);
    this.encodeDekCache.set(ctxJson, entry);
  }

  protected async resolveEncodeDek(
    encCtx: Record<string, string>,
    ctxJson: string,
    payloadCount: number,
  ): Promise<{ plain: Buffer; edk: Buffer; ctxBytes: Buffer }> {
    this.assertAlive();
    const cached = this.getCachedEncodeDek(ctxJson, payloadCount);
    if (cached) {
      cached.uses += payloadCount;
      const decodeKey = `${cached.edk.toString("base64")}:${ctxJson}`;
      if (!this.hasCachedDek(decodeKey)) {
        this.setCachedDek(decodeKey, cached.plain);
      }
      return {
        plain: Buffer.from(cached.plain),
        edk: cached.edk,
        ctxBytes: cached.ctxBytes,
      };
    }

    const generate = async (): Promise<EncodeDekEntry> => {
      this.assertAlive();
      const dk = await this.kms.send(
        new GenerateDataKeyCommand({
          KeyId: this.keyId,
          KeySpec: "AES_256",
          EncryptionContext: encCtx,
        }),
      );
      this.assertAlive();
      if (!dk.Plaintext || !dk.CiphertextBlob) {
        throw new Error("KMS GenerateDataKey returned empty key");
      }
      const plain = Buffer.from(dk.Plaintext);
      const edk = Buffer.from(dk.CiphertextBlob);
      const ctxBytes = Buffer.from(ctxJson, "utf8");
      const entry: EncodeDekEntry = {
        plain,
        edk,
        ctxBytes,
        expiresAt: this.now() + this.encodeDekTtlMs,
        uses: 0,
      };
      this.setCachedDek(`${edk.toString("base64")}:${ctxJson}`, plain);
      if (this.encodeDekTtlMs > 0) {
        this.setCachedEncodeDek(ctxJson, entry);
      }
      return entry;
    };

    let entry: EncodeDekEntry;
    if (this.encodeDekTtlMs <= 0) {
      entry = await generate();
      this.assertAlive();
      entry.uses += payloadCount;
      const copy = Buffer.from(entry.plain);
      entry.plain.fill(0);
      return { plain: copy, edk: entry.edk, ctxBytes: entry.ctxBytes };
    }

    let pending = this.encodeDekInflight.get(ctxJson);
    if (!pending) {
      pending = generate();
      this.encodeDekInflight.set(ctxJson, pending);
      try {
        entry = await pending;
      } finally {
        if (this.encodeDekInflight.get(ctxJson) === pending) {
          this.encodeDekInflight.delete(ctxJson);
        }
      }
    } else {
      entry = await pending;
    }
    this.assertAlive();
    entry.uses += payloadCount;
    return {
      plain: Buffer.from(entry.plain),
      edk: entry.edk,
      ctxBytes: entry.ctxBytes,
    };
  }

  get cacheSize(): number {
    return this.dekCache.size;
  }

  get encodeCacheSize(): number {
    return this.encodeDekCache.size;
  }

  destroy(): void {
    this.destroyed = true;
    for (const entry of this.dekCache.values()) entry.plain.fill(0);
    for (const entry of this.encodeDekCache.values()) entry.plain.fill(0);
    this.dekCache.clear();
    this.encodeDekCache.clear();
    this.encodeDekInflight.clear();
  }
}
