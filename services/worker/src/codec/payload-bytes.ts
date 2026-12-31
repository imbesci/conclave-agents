import type { Payload } from "@temporalio/common";
import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";

export function serializePayload(p: Payload): Buffer {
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
export function deserializePayload(buf: Buffer): Payload {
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
export function aesEncrypt(key: Buffer, plaintext: Buffer, aad?: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  if (aad) cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ct]);
}
export function aesDecrypt(key: Buffer, blob: Buffer, aad?: Buffer): Buffer {
  if (blob.length < 28) throw new Error("corrupt encrypted Temporal payload");
  const iv = blob.subarray(0, 12);
  const tag = blob.subarray(12, 28);
  const ct = blob.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}
