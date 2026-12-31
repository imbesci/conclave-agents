const BEDROCK_REFUSED_RE =
  /AccessDenied|not authorized|don.t have access|ResourceNotFound|could not resolve the foundation model|model identifier is invalid|invalid model identifier|on-demand throughput|end of its life/i;
const BEDROCK_CREDENTIALS_RE =
  /UnrecognizedClient|ExpiredToken|InvalidSignature|security token|could not load credentials/i;

export function isProviderAuthError(detail: unknown): boolean {
  if (detail && typeof detail === "object") {
    const rec = detail as {
      status?: unknown;
      statusCode?: unknown;
      code?: unknown;
      message?: unknown;
      error?: unknown;
    };
    for (const val of [rec.status, rec.statusCode, rec.code]) {
      if (val === 401 || val === 403 || val === "401" || val === "403") return true;
    }
    if (rec.error !== undefined && isProviderAuthError(rec.error)) return true;
    if (typeof rec.message === "string" && isProviderAuthError(rec.message)) return true;
  }
  const said = typeof detail === "string" ? detail : detail == null ? "" : JSON.stringify(detail);
  return /(?:^\s*|(?:http|status|statusCode|code|error)["']?\s*[:=(]?\s*)(401|403)\b/i.test(said);
}

export function failureReason(
  reason: string,
  detail?: unknown,
  model?: { provider: string; name: string },
): string {
  if (reason !== "model_error") return reason;
  const said = typeof detail === "string" ? detail : detail == null ? "" : JSON.stringify(detail);
  if (model?.provider === "amazon-bedrock") {
    if (BEDROCK_REFUSED_RE.test(said))
      return `Amazon Bedrock refused the model "${model.name}". An admin can check its ID or ARN in Admin, Platform, and that Conclave's AWS role may call it. Or pick another model`;
    if (BEDROCK_CREDENTIALS_RE.test(said) || /^\s*40[13]\b/.test(said))
      return `Amazon Bedrock didn't accept Conclave's AWS credentials for the model "${model.name}". An admin has to check them`;
    if (/throttling|too many (?:requests|tokens)/i.test(said))
      return "the model is getting too many requests right now. Try again in a minute, or pick another model";
  }
  const status = /^\s*(\d{3})\b/.exec(said)?.[1];
  if (status === "402" || /requires more credits|insufficient credits/i.test(said))
    return "the model account has run low on credit. An admin can add credit, or you can pick a cheaper model and ask again";
  if (status === "429")
    return "the model is getting too many requests right now. Try again in a minute, or pick another model";
  if (status === "401" || status === "403")
    return "the model provider refused the saved key. An admin can check it in Admin, Platform";
  return "the model returned an error. Try again, or pick another model";
}
