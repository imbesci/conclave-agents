const BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "169.254.169.254",
  "fd00:ec2::254",
]);
const OBFUSCATED_IPV4_PART = /^(?:0x[0-9a-f]+|0[0-7]+|[0-9]+)$/i;

export function assertSafeConnectorUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`connector URL must use http:// or https:// (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("connector URL must not contain embedded credentials");
  }
  if (parsed.hash) {
    throw new Error("connector URL must not contain a fragment");
  }
  const host = parsed.hostname
    .toLowerCase()
    .replace(/\.+$/, "")
    .replace(/^\[|\]$/g, "");
  if (!host) throw new Error("connector URL must include a hostname");
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    throw new Error(`connector host ${host} is blocked`);
  }
  if (
    host === "0.0.0.0" ||
    host === "::" ||
    host.startsWith("169.254.") ||
    host.startsWith("fe80:") ||
    host.includes("::ffff:169.254.")
  ) {
    throw new Error(`connector address ${host} is blocked`);
  }
  const parts = host.split(".");
  if (parts.length >= 1 && parts.length <= 4 && parts.every((p) => OBFUSCATED_IPV4_PART.test(p))) {
    const canonical =
      parts.length === 4 && parts.every((p) => /^(?:0|[1-9][0-9]{0,2})$/.test(p) && Number(p) <= 255);
    if (!canonical) {
      throw new Error(`connector host ${host} uses non-canonical IP notation`);
    }
  }
  return parsed;
}
