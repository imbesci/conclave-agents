import type { PayloadCodec, DataConverter } from "@temporalio/common";
import { fileURLToPath } from "node:url";
import { KmsPayloadCodec } from "./kms/codec.ts";
import { LocalAesPayloadCodec } from "./local.ts";

let cachedCodec: PayloadCodec | undefined;

export function destroyPayloadCodec(): void {
  if (cachedCodec instanceof KmsPayloadCodec) {
    cachedCodec.destroy();
  }
  cachedCodec = undefined;
}

export function createPayloadCodec(): PayloadCodec {
  if (cachedCodec) return cachedCodec;
  const kmsKey = process.env.CONCLAVE_TEMPORAL_KMS_KEY_ID?.trim();
  if (!kmsKey && process.env.CONCLAVE_SERVICE_AUTH === "k8s") {
    throw new Error(
      "CONCLAVE_TEMPORAL_KMS_KEY_ID is required in k8s mode so Temporal history is encrypted with KMS",
    );
  }
  cachedCodec = kmsKey ? new KmsPayloadCodec(kmsKey) : new LocalAesPayloadCodec();
  return cachedCodec;
}

export function createDataConverter(): DataConverter {
  return {
    payloadCodecs: [createPayloadCodec()],
    failureConverterPath: fileURLToPath(new URL("./failure-converter.ts", import.meta.url)),
  };
}
