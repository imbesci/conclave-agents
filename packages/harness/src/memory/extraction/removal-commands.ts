export function normalizeForMatch(s: string): string {
  return s
    .replace(/[\x00-\x1f\x7f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}
const MAX_REMOVAL_CLAUSE_CHARS = 300;
const CLAUSE_DELIM_RE = /(?:[.!?;:\n—–]+|,\s*|\s+--\s+|\s+(?:and|but|then|so)\s+)/gi;
const GO_AHEAD_END_RE = /(?:^|\s)go\s+ahead$/i;
function splitClausesWithSpans(text: string): Array<{ start: number; end: number; text: string }> {
  const spans: Array<{ start: number; end: number; text: string }> = [];
  CLAUSE_DELIM_RE.lastIndex = 0;
  let cur = 0;
  let m: RegExpExecArray | null;
  while ((m = CLAUSE_DELIM_RE.exec(text)) !== null) {
    const sep = m[0].trim().toLowerCase();
    if (sep === "and" && GO_AHEAD_END_RE.test(text.slice(cur, m.index).trimEnd())) {
      continue;
    }
    const seg = text.slice(cur, m.index).trim();
    if (seg) spans.push({ start: cur, end: m.index, text: seg });
    cur = m.index + m[0].length;
  }
  const tail = text.slice(cur).trim();
  if (tail) spans.push({ start: cur, end: text.length, text: tail });
  return spans;
}

export function enclosingClausesForQuote(sourceText: string, quote: string): string[] {
  const cleanSrc = sourceText.replace(/[\x00-\x1f\x7f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g, " ");
  const qTokens = quote
    .replace(/[\x00-\x1f\x7f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!qTokens.length) return [];
  const escaped = qTokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  const re = new RegExp(escaped, "i");
  const hit = re.exec(cleanSrc);
  if (!hit) return [];
  const start = hit.index;
  const end = hit.index + hit[0].length;
  return splitClausesWithSpans(cleanSrc)
    .filter((c) => c.start < end && c.end > start)
    .map((c) => c.text);
}
const REMOVAL_LEAD_RE =
  /^(?:actually|please|hey|ok|okay|well|now|just|also|wait|hmm|never\s*mind|can\s+you|could\s+you|would\s+you|will\s+you|you\s+can|you\s+may|feel\s+free\s+to|go\s+ahead\s+and|please\s+go\s+ahead\s+and|i\s+want\s+you\s+to|i'?d\s+like\s+you\s+to|i\s+need\s+you\s+to|let'?s)[\s,:-]+/i;
const SINGLE_REMOVAL_TAIL_RE =
  /[\s,]+(?:please|thanks|thank\s+you|now|for\s+now|anymore|any\s+more|from\s+(?:my\s+|this\s+|the\s+|our\s+)?(?:memor(?:y|ies)|session|chat|room)|for\s+this\s+(?:session|chat|room)|(?:that\s+)?(?:i|we|you)\s+(?:set|saved|added|created|made)(?:\s+(?:earlier|before|just\s+now))?)[\s.!?]*$/i;
const MEMORY_CUE_TAIL_RE =
  /(?:anymore|any\s+more|from\s+(?:my\s+|this\s+|the\s+|our\s+)?memor(?:y|ies)|for\s+this\s+(?:session|chat|room)|(?:that\s+)?(?:i|we|you)\s+(?:set|saved|added|created|made))/i;
const EXPLICIT_REMOVAL_VERB =
  "remove|delete|drop|clear|forget|undo|erase|wipe|purge|revoke|cancel|disable|turn\\s+off|get\\s+rid\\s+of|scratch|stop\\s+(?:enforcing|remembering)|(?:do\\s+not|don'?t|no\\s+longer)\\s+(?:enforce|remember)";
const AMBIGUOUS_REMOVAL_VERB =
  "ignore|disregard|stop\\s+(?:applying|using|following)|(?:do\\s+not|don'?t|no\\s+longer)\\s+(?:apply|use|follow)|(?:i|we)\\s+(?:do\\s+not|don'?t|no\\s+longer)\\s+(?:want|need)";
const PERSONAL_DET = "(?:my|our|that|this|those|these|your|all(?:\\s+of)?\\s+(?:my|our|those|these|your))";
const GENERIC_DET = "(?:the|any|all(?:\\s+of)?(?:\\s+the)?)";
const PRE_MOD =
  "(?:(?!to\\b|from\\b|in\\b|of\\b|with\\b|for\\b|at\\b|by\\b|into\\b|onto\\b|about\\b|against\\b)[a-z0-9'-]+\\s+){0,6}";
const UNAMBIGUOUS_MEM_NOUN =
  "(?:memory|memories|preference|preferences|directive|directives|reminder|reminders)";
const ANY_MEM_NOUN =
  "(?:rule|rules|memory|memories|preference|preferences|directive|directives|correction|corrections|instruction|instructions|constraint|constraints|setting|settings|reminder|reminders)";
const TOPIC_TAIL =
  "(?:\\s+(?:about|for|on|regarding|around|to|saying|stating)(?:\\s+(?!and\\b|but\\b|instead\\b)[a-z0-9'/-]+){1,8})?";
const REMOVAL_CLAUSE_RE = new RegExp(
  `^(?<verb>${EXPLICIT_REMOVAL_VERB}|${AMBIGUOUS_REMOVAL_VERB})\\s+(?:(?<pdet>${PERSONAL_DET})\\s+|(?<gdet>${GENERIC_DET})\\s+)?${PRE_MOD}(?<noun>${ANY_MEM_NOUN})${TOPIC_TAIL}[\\s.!?]*$`,
  "i",
);
const EXPLICIT_VERB_CHECK_RE = new RegExp(`^(?:${EXPLICIT_REMOVAL_VERB})$`, "i");
const UNAMBIGUOUS_NOUN_CHECK_RE = new RegExp(`^(?:${UNAMBIGUOUS_MEM_NOUN})$`, "i");
const ANAPHORIC_REMOVAL_RE = new RegExp(
  `^(?:${EXPLICIT_REMOVAL_VERB}|ignore|disregard|(?:i|we)\\s+(?:do\\s+not|don'?t|no\\s+longer)\\s+(?:want|need))\\s+(?:that|this|it)(?:\\s+(?:one|rule|memory|preference|directive))?[\\s.!?]*$`,
  "i",
);
function isRemovalClause(clause: string): boolean {
  let norm = (clause ?? "")
    .replace(/[\x00-\x1f\x7f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g, " ")
    .replace(/[\u2018\u2019\u02bc\u2032`]/g, "'")
    .replace(/["\u201c\u201d]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!norm || norm.length > MAX_REMOVAL_CLAUSE_CHARS) return false;
  let prev = "";
  while (prev !== norm) {
    prev = norm;
    norm = norm.replace(REMOVAL_LEAD_RE, "").trim();
  }
  let hasCueTail = false;
  for (let i = 0; i < 5; i += 1) {
    const mTail = SINGLE_REMOVAL_TAIL_RE.exec(norm);
    if (!mTail) break;
    if (MEMORY_CUE_TAIL_RE.test(mTail[0])) hasCueTail = true;
    norm = norm.slice(0, mTail.index).trim();
  }
  const core = norm.replace(/[.!?\s]+$/, "").trim();
  if (!core) return false;
  if (ANAPHORIC_REMOVAL_RE.test(core)) return true;
  const m = REMOVAL_CLAUSE_RE.exec(core);
  if (!m?.groups) return false;
  const isExplicitVerb = EXPLICIT_VERB_CHECK_RE.test(m.groups.verb ?? "");
  const hasPersonalDet = Boolean(m.groups.pdet);
  const noun = (m.groups.noun ?? "").toLowerCase();
  const isUnambiguousNoun = UNAMBIGUOUS_NOUN_CHECK_RE.test(noun);
  const hasMemoryCue = hasPersonalDet || isUnambiguousNoun || hasCueTail;
  if (hasMemoryCue) return true;
  return isExplicitVerb && (noun === "rule" || noun === "correction");
}

export function isMemoryRemovalCommand(text: string): boolean {
  const clean = (text ?? "")
    .replace(/[\x00-\x1f\x7f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return false;
  return splitClausesWithSpans(clean).some((c) => isRemovalClause(c.text));
}
