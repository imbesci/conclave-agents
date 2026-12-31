export const DEFAULT_RUNTIME_CONFIG_TTL_MS = (() => {
  const raw = Number(process.env.CONCLAVE_RUNTIME_CONFIG_CACHE_TTL_MS ?? 5000);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 5000;
})();
export const DEFAULT_PROVIDER_SECRET_TTL_MS = (() => {
  const raw = Number(process.env.CONCLAVE_PROVIDER_SECRET_CACHE_TTL_MS ?? 30000);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 30000;
})();
export const SINGLEFLIGHT_MIN_TIMEOUT_MS = 30000;
export function withCallerTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  onTimeout?: () => void,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      const err = new Error(`${label} timed out after ${timeoutMs}ms`);
      err.name = "TimeoutError";
      reject(err);
    }, timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}
