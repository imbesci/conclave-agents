import { createRequire } from "node:module";

type AwsCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: Date;
};
type CachedAwsCreds = {
  creds: AwsCredentials;
  refreshAt: number;
};
const AWS_CREDS_REFRESH_MARGIN_MS = 5 * 60000;
const AWS_CREDS_FALLBACK_TTL_MS = 5 * 60000;
let sharedAwsProvider: (() => Promise<AwsCredentials>) | null | undefined;
let cachedAwsCreds: CachedAwsCreds | undefined;
let awsCredsInflight: Promise<AwsCredentials | undefined> | undefined;
function loadSharedAwsCredentialProvider(): (() => Promise<AwsCredentials>) | null {
  if (sharedAwsProvider !== undefined) return sharedAwsProvider;
  try {
    const piAiReq = createRequire(import.meta.resolve("@earendil-works/pi-ai"));
    const mod = piAiReq("@aws-sdk/credential-provider-node") as {
      defaultProvider?: () => () => Promise<AwsCredentials>;
    };
    sharedAwsProvider = typeof mod.defaultProvider === "function" ? mod.defaultProvider() : null;
  } catch {
    sharedAwsProvider = null;
  }
  return sharedAwsProvider;
}
export async function resolveCachedAmbientAwsCredentials(): Promise<AwsCredentials | undefined> {
  const provider = loadSharedAwsCredentialProvider();
  if (!provider) return undefined;
  const now = Date.now();
  if (cachedAwsCreds && now < cachedAwsCreds.refreshAt) {
    return cachedAwsCreds.creds;
  }
  if (awsCredsInflight) return awsCredsInflight;
  const run = async (): Promise<AwsCredentials | undefined> => {
    try {
      const creds = await provider();
      if (!creds?.accessKeyId || !creds?.secretAccessKey) return undefined;
      const expMs = creds.expiration instanceof Date ? creds.expiration.getTime() : undefined;
      const refreshAt =
        expMs !== undefined && Number.isFinite(expMs)
          ? Math.max(Date.now() + 5000, expMs - AWS_CREDS_REFRESH_MARGIN_MS)
          : Date.now() + AWS_CREDS_FALLBACK_TTL_MS;
      cachedAwsCreds = { creds, refreshAt };
      return creds;
    } catch {
      cachedAwsCreds = undefined;
      return undefined;
    } finally {
      if (awsCredsInflight === pending) awsCredsInflight = undefined;
    }
  };
  const pending = run();
  awsCredsInflight = pending;
  return pending;
}
