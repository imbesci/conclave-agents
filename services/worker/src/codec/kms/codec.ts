import { DecryptCommand } from "@aws-sdk/client-kms";
import type { PayloadCodec, Payload, SerializationContext } from "@temporalio/common";
import { kmsContextFrom, canonicalContextJson } from "../context.ts";
import { ENC_META, MODE_KMS, ENC_STR } from "../limits.ts";
import { aesEncrypt, serializePayload, deserializePayload, aesDecrypt } from "../payload-bytes.ts";
import { KmsDataKeys } from "./data-keys.ts";

export class KmsPayloadCodec extends KmsDataKeys implements PayloadCodec {
  async encode(payloads: Payload[], context?: SerializationContext): Promise<Payload[]> {
    this.assertAlive();
    if (payloads.length === 0) return [];
    const encCtx = kmsContextFrom(context);
    const ctxJson = canonicalContextJson(encCtx);
    const { plain, edk, ctxBytes } = await this.resolveEncodeDek(encCtx, ctxJson, payloads.length);
    try {
      this.assertAlive();
      return payloads.map((p) => ({
        metadata: {
          encoding: ENC_META,
          "conclave-cipher": MODE_KMS,
          "conclave-edk": edk,
          "conclave-ctx": ctxBytes,
        },
        data: aesEncrypt(plain, serializePayload(p), ctxBytes),
      }));
    } finally {
      plain.fill(0);
    }
  }

  async decode(payloads: Payload[], context?: SerializationContext): Promise<Payload[]> {
    this.assertAlive();
    const expectedWf =
      context && "workflowId" in context && typeof context.workflowId === "string" && context.workflowId
        ? context.workflowId
        : undefined;
    return Promise.all(
      payloads.map(async (p) => {
        this.assertAlive();
        const enc = p.metadata?.encoding ? Buffer.from(p.metadata.encoding).toString("utf8") : "";
        if (enc !== ENC_STR) {
          throw new Error(`refusing unencrypted Temporal payload (encoding=${enc || "none"})`);
        }
        const edkRaw = p.metadata?.["conclave-edk"];
        if (!edkRaw) throw new Error("missing KMS data key on encrypted Temporal payload");
        const edkBuf = Buffer.from(edkRaw);
        const ctxRaw = p.metadata?.["conclave-ctx"] ? Buffer.from(p.metadata["conclave-ctx"]) : undefined;
        let encCtx: Record<string, string> | undefined;
        if (ctxRaw) {
          try {
            encCtx = JSON.parse(ctxRaw.toString("utf8")) as Record<string, string>;
          } catch {
            throw new Error("corrupt KMS encryption context on Temporal payload");
          }
          if (expectedWf && encCtx.workflow_id && encCtx.workflow_id !== expectedWf) {
            const isScheduleFired =
              /^conclave-playbook[:\-].*-workflow$/.test(encCtx.workflow_id) &&
              expectedWf.startsWith(`${encCtx.workflow_id}-`);
            if (!isScheduleFired) {
              throw new Error("Temporal payload workflow encryption context mismatch");
            }
          }
        }
        const cacheKey = `${edkBuf.toString("base64")}:${ctxRaw?.toString("utf8") ?? ""}`;
        let plain = this.getCachedDek(cacheKey);
        if (!plain) {
          this.assertAlive();
          const dec = await this.kms.send(
            new DecryptCommand(
              encCtx ? { CiphertextBlob: edkBuf, EncryptionContext: encCtx } : { CiphertextBlob: edkBuf },
            ),
          );
          this.assertAlive();
          if (!dec.Plaintext) throw new Error("KMS Decrypt returned empty plaintext");
          plain = Buffer.from(dec.Plaintext);
          this.setCachedDek(cacheKey, plain);
        }
        try {
          this.assertAlive();
          return deserializePayload(aesDecrypt(plain, Buffer.from(p.data ?? []), ctxRaw));
        } finally {
          plain.fill(0);
        }
      }),
    );
  }
}
