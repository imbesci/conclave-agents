import type { PayloadCodec, Payload } from "@temporalio/common";
import { ENC_META, MODE_LOCAL, ENC_STR } from "./limits.ts";
import { loadLocalKey } from "./local-key.ts";
import { aesEncrypt, serializePayload, deserializePayload, aesDecrypt } from "./payload-bytes.ts";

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
      const enc = p.metadata?.encoding ? Buffer.from(p.metadata.encoding).toString("utf8") : "";
      if (enc !== ENC_STR) {
        throw new Error(`refusing unencrypted Temporal payload (encoding=${enc || "none"})`);
      }
      return deserializePayload(aesDecrypt(this.key, Buffer.from(p.data ?? [])));
    });
  }
}
