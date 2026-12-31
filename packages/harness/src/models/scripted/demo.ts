import { STOP } from "./messages.ts";

export function keywords(prompt: string): string[] {
  const words = prompt.match(/[A-Za-z][A-Za-z0-9-]+/g) ?? [];
  const named = words.filter((w, i) => i > 0 && /^[A-Z]/.test(w) && !STOP.has(w.toLowerCase()));
  const pool = named.length ? named : words.filter((w) => w.length > 3 && !STOP.has(w.toLowerCase()));
  return [...new Set(pool)].slice(0, 4);
}

export function sampleFor(schema: any): any {
  if (!schema || typeof schema !== "object") return "sample";
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  const union = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(union)) return sampleFor(union[0]);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === "object") {
    const props = schema.properties ?? {};
    return Object.fromEntries(((schema.required ?? []) as string[]).map((k) => [k, sampleFor(props[k])]));
  }
  if (type === "array") return Array.from({ length: schema.minItems ?? 0 }, () => sampleFor(schema.items));
  if (type === "number" || type === "integer") return Math.max(0, schema.minimum ?? 0);
  if (type === "boolean") return false;
  if (type === "null") return null;
  return "sample";
}

export const DEMO_LABEL = "DEMO DATA, not real figures";
export const DEMO_NOTICE =
  "Offline demo: no AI model is connected. This is a plain list of what the search returned, not an analysis.";
