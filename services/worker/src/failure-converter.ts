import { DefaultFailureConverter } from "@temporalio/common";

/** Encrypts error messages and stack traces via the configured Temporal PayloadCodec. */
export const failureConverter = new DefaultFailureConverter({ encodeCommonAttributes: true });
