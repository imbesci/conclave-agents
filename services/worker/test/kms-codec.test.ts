import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import { KmsPayloadCodec } from "../src/codec.ts";

function makeMockKms() {
  let generateCalls = 0;
  let decryptCalls = 0;
  const keysByEdk = new Map<string, { plain: Buffer; ctx: string }>();

  const canonical = (ctx?: Record<string, string>) => {
    if (!ctx) return "";
    const out: Record<string, string> = {};
    for (const k of Object.keys(ctx).sort()) out[k] = ctx[k]!;
    return JSON.stringify(out);
  };

  const client = {
    send: async (cmd: { input?: Record<string, unknown> }) => {
      const inp = cmd.input ?? {};
      if ("KeySpec" in inp) {
        generateCalls += 1;
        const plain = randomBytes(32);
        const edk = Buffer.from(`edk-${generateCalls}-${randomBytes(8).toString("hex")}`);
        keysByEdk.set(edk.toString("base64"), {
          plain,
          ctx: canonical(inp.EncryptionContext as Record<string, string> | undefined),
        });
        return { Plaintext: plain, CiphertextBlob: edk };
      }
      decryptCalls += 1;
      const edkB64 = Buffer.from(inp.CiphertextBlob as Uint8Array).toString("base64");
      const rec = keysByEdk.get(edkB64);
      const wantCtx = canonical(inp.EncryptionContext as Record<string, string> | undefined);
      if (!rec || rec.ctx !== wantCtx) {
        throw new Error("InvalidCiphertextException");
      }
      return { Plaintext: Buffer.from(rec.plain) };
    },
  } as any;

  return {
    client,
    stats: () => ({ generateCalls, decryptCalls }),
  };
}

describe("KmsPayloadCodec DEK caching and AES-GCM IV uniqueness", () => {
  it("reuses encode-side DEK per canonical context with unique 96-bit IVs and seeds local decode cache (0 KMS Decrypt)", async () => {
    const mock = makeMockKms();
    let nowMs = 1_700_000_000_000;
    const codec = new KmsPayloadCodec("arn:aws:kms:us-east-1:123:key/test", "us-east-1", mock.client, {
      encodeDekTtlMs: 10 * 60_000,
      dekTtlMs: 10 * 60_000,
      now: () => nowMs,
    });

    const wfCtx = { type: "workflow" as const, namespace: "default", workflowId: "conclave-task-t_1" };
    const plaintexts = Array.from({ length: 20 }, (_, i) => `{"msg":"payload-${i}"}`);

    const encodedPayloads = [];
    for (const text of plaintexts) {
      const [enc] = await codec.encode(
        [{ metadata: { encoding: Buffer.from("json/plain") }, data: Buffer.from(text) }],
        wfCtx,
      );
      encodedPayloads.push(enc!);
    }

    // 20 encode calls for the same workflowId used exactly ONE KMS GenerateDataKey call!
    expect(mock.stats().generateCalls).toBe(1);
    expect(codec.encodeCacheSize).toBe(1);
    expect(codec.cacheSize).toBe(1);

    // Every single encrypted payload MUST have a unique 12-byte (96-bit) AES-GCM IV!
    const ivs = new Set(encodedPayloads.map((p) => Buffer.from(p.data!).subarray(0, 12).toString("hex")));
    expect(ivs.size).toBe(plaintexts.length);

    // Decoding all 20 locally makes ZERO KMS Decrypt calls because encode() seeded dekCache!
    const decoded = await codec.decode(encodedPayloads, wfCtx);
    expect(mock.stats().decryptCalls).toBe(0);
    expect(decoded.map((p) => Buffer.from(p.data!).toString("utf8"))).toEqual(plaintexts);

    // A separate workflowId gets its own distinct DEK bound to its EncryptionContext.
    const wfCtx2 = { type: "workflow" as const, namespace: "default", workflowId: "conclave-task-t_2" };
    const [enc2] = await codec.encode(
      [{ metadata: { encoding: Buffer.from("json/plain") }, data: Buffer.from('{"msg":"wf2"}') }],
      wfCtx2,
    );
    expect(mock.stats().generateCalls).toBe(2);
    expect(codec.encodeCacheSize).toBe(2);
    await expect(codec.decode([enc2!], wfCtx)).rejects.toThrow(/workflow encryption context mismatch/);

    // A fresh codec instance (simulating another worker pod) decrypts via KMS Decrypt and caches it.
    const remoteCodec = new KmsPayloadCodec("arn:aws:kms:us-east-1:123:key/test", "us-east-1", mock.client);
    const remoteDecoded = await remoteCodec.decode(encodedPayloads, wfCtx);
    expect(remoteDecoded.map((p) => Buffer.from(p.data!).toString("utf8"))).toEqual(plaintexts);
    // Wait: Promise.all in decode may issue concurrent Decrypts on cold cache, then subsequent decodes hit cache.
    const decryptsAfterCold = mock.stats().decryptCalls;
    await remoteCodec.decode(encodedPayloads, wfCtx);
    expect(mock.stats().decryptCalls).toBe(decryptsAfterCold);

    // TTL expiration rotates the encode DEK.
    nowMs += 10 * 60_000 + 1;
    await codec.encode(
      [{ metadata: { encoding: Buffer.from("json/plain") }, data: Buffer.from('{"msg":"after-ttl"}') }],
      wfCtx,
    );
    expect(mock.stats().generateCalls).toBe(3);

    // destroy() clears both caches cleanly.
    codec.destroy();
    expect(codec.cacheSize).toBe(0);
    expect(codec.encodeCacheSize).toBe(0);
  });

  it("rotates encode DEK when maxUses is reached and supports encodeDekTtlMs=0 disable", async () => {
    const mock = makeMockKms();
    const codec = new KmsPayloadCodec("arn:aws:kms:us-east-1:123:key/test", "us-east-1", mock.client, {
      encodeDekTtlMs: 60_000,
      encodeDekMaxUses: 2,
    });
    const wfCtx = { type: "workflow" as const, namespace: "default", workflowId: "conclave-task-t_rot" };
    const mk = (s: string) => [{ metadata: { encoding: Buffer.from("json/plain") }, data: Buffer.from(s) }];

    await codec.encode(mk("a"), wfCtx);
    await codec.encode(mk("b"), wfCtx);
    expect(mock.stats().generateCalls).toBe(1);
    await codec.encode(mk("c"), wfCtx); // exceeds maxUses=2 -> fresh DEK
    expect(mock.stats().generateCalls).toBe(2);

    const noCache = new KmsPayloadCodec("arn:aws:kms:us-east-1:123:key/test", "us-east-1", mock.client, {
      encodeDekTtlMs: 0,
    });
    await noCache.encode(mk("x"), wfCtx);
    await noCache.encode(mk("y"), wfCtx);
    expect(mock.stats().generateCalls).toBe(4);
    expect(noCache.encodeCacheSize).toBe(0);
  });

  it("rejects encode/decode after destroy() and prevents in-flight KMS calls from repopulating caches or encrypting with zeroed keys", async () => {
    const wfCtx = { type: "workflow" as const, namespace: "default", workflowId: "conclave-task-t_destroy" };
    const mk = (s: string) => [{ metadata: { encoding: Buffer.from("json/plain") }, data: Buffer.from(s) }];

    // 1. Direct use-after-destroy rejects for both encode and decode.
    const mock = makeMockKms();
    const codec = new KmsPayloadCodec("arn:aws:kms:us-east-1:123:key/test", "us-east-1", mock.client);
    const [enc] = await codec.encode(mk("secret-payload"), wfCtx);
    codec.destroy();
    await expect(codec.encode(mk("after-destroy"), wfCtx)).rejects.toThrow("KmsPayloadCodec has been destroyed");
    await expect(codec.encode([], wfCtx)).rejects.toThrow("KmsPayloadCodec has been destroyed");
    await expect(codec.decode([enc!], wfCtx)).rejects.toThrow("KmsPayloadCodec has been destroyed");
    expect(codec.cacheSize).toBe(0);
    expect(codec.encodeCacheSize).toBe(0);

    // 2. destroy() while GenerateDataKey is in-flight rejects encode() and never repopulates caches.
    let releaseGenerate!: () => void;
    let markGenerateStarted!: () => void;
    const generateStarted = new Promise<void>((r) => {
      markGenerateStarted = r;
    });
    const slowGenKms = {
      send: async (cmd: { input?: Record<string, unknown> }) => {
        if ("KeySpec" in (cmd.input ?? {})) {
          markGenerateStarted();
          await new Promise<void>((r) => {
            releaseGenerate = r;
          });
          return { Plaintext: randomBytes(32), CiphertextBlob: Buffer.from("edk-slow-gen") };
        }
        return mock.client.send(cmd);
      },
    } as any;
    const genCodec = new KmsPayloadCodec("arn:aws:kms:us-east-1:123:key/test", "us-east-1", slowGenKms);
    const pendingEncode = genCodec.encode(mk("mid-flight"), wfCtx);
    await generateStarted;
    genCodec.destroy();
    releaseGenerate();
    await expect(pendingEncode).rejects.toThrow("KmsPayloadCodec has been destroyed");
    expect(genCodec.cacheSize).toBe(0);
    expect(genCodec.encodeCacheSize).toBe(0);

    // 3. destroy() while Decrypt is in-flight rejects decode() and never repopulates dekCache.
    let releaseDecrypt!: () => void;
    let markDecryptStarted!: () => void;
    const decryptStarted = new Promise<void>((r) => {
      markDecryptStarted = r;
    });
    const slowDecKms = {
      send: async (cmd: { input?: Record<string, unknown> }) => {
        if (!("KeySpec" in (cmd.input ?? {}))) {
          markDecryptStarted();
          await new Promise<void>((r) => {
            releaseDecrypt = r;
          });
        }
        return mock.client.send(cmd);
      },
    } as any;
    const decCodec = new KmsPayloadCodec("arn:aws:kms:us-east-1:123:key/test", "us-east-1", slowDecKms);
    const pendingDecode = decCodec.decode([enc!], wfCtx);
    await decryptStarted;
    decCodec.destroy();
    releaseDecrypt();
    await expect(pendingDecode).rejects.toThrow("KmsPayloadCodec has been destroyed");
    expect(decCodec.cacheSize).toBe(0);

    // 4. Encoded ciphertext produced before destroy() remains decryptable by another codec (never encrypted with zero key).
    const verifier = new KmsPayloadCodec("arn:aws:kms:us-east-1:123:key/test", "us-east-1", mock.client);
    const [verified] = await verifier.decode([enc!], wfCtx);
    expect(Buffer.from(verified!.data!).toString("utf8")).toBe("secret-payload");
  });
});
