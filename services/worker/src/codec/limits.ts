export const ENC_META = Buffer.from("binary/conclave-encrypted-v1");
export const ENC_STR = "binary/conclave-encrypted-v1";
export const MODE_LOCAL = Buffer.from("local-aes-256-gcm");
export const MODE_KMS = Buffer.from("kms-aes-256-gcm");
export const DEK_CACHE_MAX = (() => {
  const raw = Number(process.env.CONCLAVE_TEMPORAL_DEK_CACHE_MAX ?? 2048);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 2048;
})();
export const DEK_TTL_MS = (() => {
  const raw = Number(process.env.CONCLAVE_TEMPORAL_DEK_TTL_MS ?? 10 * 60000);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 10 * 60000;
})();
export const ENCODE_DEK_CACHE_MAX = 256;
export const ENCODE_DEK_TTL_MS = (() => {
  const raw = Number(process.env.CONCLAVE_TEMPORAL_ENCODE_DEK_TTL_MS ?? 10 * 60000);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 10 * 60000;
})();
export const ENCODE_DEK_MAX_USES = 10000;
