export const URL_ATTR_KEYS = new Set(["http.url", "url.full"]);
export const PATH_ATTR_KEYS = new Set(["url.path", "http.target"]);
export const ALLOWED_GEN_AI_KEYS = new Set(["gen_ai.tool.name"]);
export const DROP_SPAN_ATTR_KEYS = new Set([
  "url.query",
  "db.statement",
  "db.query.text",
  "http.request.body",
  "http.response.body",
]);
export const DROP_EVENT_ATTR_KEYS = new Set(["exception.message", "exception.stacktrace"]);
export const SAFE_STATUS_DESC_RE = /^(?:HTTP \d{3}|[A-Za-z_][A-Za-z0-9_.]*)$/;
export const EXC_TYPE_PREFIX_RE =
  /^([A-Za-z_][A-Za-z0-9_.]*Error|[A-Za-z_][A-Za-z0-9_.]*Exception|[A-Za-z_][A-Za-z0-9_.]*Violation|[A-Za-z_][A-Za-z0-9_.]*Failure)\s*:/;
