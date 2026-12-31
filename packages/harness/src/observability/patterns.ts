export const SENSITIVE_KEY_RE =
  /(authorization|cookie|api_key|apikey|secret|password|passwd|private_key|ciphertext|nonce|signing_secret|broker_key|codec_key|access_token|refresh_token|id_token|auth_token|bearer|token|prompt|completion|messages|arguments|body)/i;
export const DSN_PASSWORD_RE = /([a-zA-Z][a-zA-Z0-9+.\-]*:\/\/[^:\s/@]*:)[^@\s/]+(@)/g;
export const WEBHOOK_PATH_RE = /(\/(?:webhookb2|webhooks|IncomingWebhook|hooks))\/[^\s"'?#]+/gi;
export const URL_QUERY_IN_TEXT_RE = /(https?:\/\/[^\s"'<>)}\]?#]+)\?[^\s"'<>)}\]#]+/g;
export const PG_DETAIL_LINE_RE = /((?:^|\\n)\s*(?:DETAIL|CONTEXT):\s*)[^\n\\]*/gim;
export const PG_KEY_DETAIL_RE = /(Key\s*)\([^)]*\)=\([^)]*\)/gi;
export const PG_FAILING_ROW_RE = /(Failing row contains\s*)\([^)]*\)/gi;
export const PYDANTIC_INPUT_RE = /(input_value=).*?(?=,\s*input_type=|\])/gs;
export const QUERY_SECRET_RE =
  /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|x-api-key|sig|signature|password|passwd|secret|token)=)[^&\s"']+/gi;
export const SECRET_VALUE_RE =
  /(Bearer\s+[A-Za-z0-9._\-]{12,}|eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}|(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}|sk-or-v1-[A-Za-z0-9]{10,}|sk-[A-Za-z0-9_\-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9\-]{10,}|-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----)/g;
