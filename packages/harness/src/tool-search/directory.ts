import { WHOLE_DOMAIN } from "./matching.ts";
import { NAMES_PER_DOMAIN, NAMES_IN_ALL } from "./replying.ts";
import type { ToolDomain } from "./types.ts";

export function toolDirectory(
  loadable: readonly string[],
  domainOf: (tool: string) => string | undefined,
  domains: (domain: string) => ToolDomain | undefined,
): string[] {
  const byDomain = new Map<string, string[]>();
  for (const name of [...new Set(loadable)].sort()) {
    const domain = domainOf(name);
    if (domain) byDomain.set(domain, [...(byDomain.get(domain) ?? []), name]);
  }
  const sizes = [...byDomain.values()].map((names) => names.length);
  let each = NAMES_PER_DOMAIN;
  while (each > 0 && sizes.reduce((sum, n) => sum + Math.min(n, each), 0) > NAMES_IN_ALL) each--;
  return [...byDomain]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([domain, names]) => {
      const shown = names.slice(0, each);
      const hidden = names.length - shown.length;
      const rest = hidden
        ? `${shown.length ? " and " : ""}${hidden} more, which a search for "${domain}" or for what you want to do finds`
        : "";
      const d = domains(domain);
      return `- ${domain}${called(d)} (${names.length} tool${names.length === 1 ? "" : "s"})${d?.tag ?? ""}: ${sentence(d?.description || d?.name || domain)}${d?.not ? ` ${sentence(d.not)}` : ""} Tools: ${shown.join(", ")}${rest}.${guidance(d)}`;
    });
}

export function domainNotes(
  present: readonly string[],
  told: ReadonlySet<string>,
  domainOf: (tool: string) => string | undefined,
  domains: (domain: string) => ToolDomain | undefined,
): string[] {
  const names = [...new Set(present.flatMap((t) => domainOf(t) ?? []))].filter((d) => !told.has(d)).sort();
  return names.flatMap((name) => {
    const d = domains(name);
    return d && (d.instructions || d.tag)
      ? [`- ${name}${called(d)}${d.tag ?? ""}: ${sentence(d.description || d.name || name)}${guidance(d)}`]
      : [];
  });
}
const sentence = (s: string) => `${s.trim().replace(/\.+$/, "")}.`;
const called = (d: ToolDomain | undefined) => (d?.name ? `, called ${d.name}` : "");
const guidance = (d: ToolDomain | undefined) => (d?.instructions ? ` Guidance: ${d.instructions}` : "");

export function toolsNamedIn(
  text: string,
  tools: Iterable<{ name: string; full: string }>,
  max = WHOLE_DOMAIN,
): string[] {
  const said = text.toLowerCase();
  const has = (what: string) => {
    const word = what.toLowerCase();
    for (let at = said.indexOf(word); at >= 0; at = said.indexOf(word, at + 1)) {
      const before = said[at - 1] ?? " ";
      const after = said.slice(at + word.length, at + word.length + 2);
      if (!/[\w.-]/.test(before) && !/^(?:[\w-]|\.\w)/.test(after)) return true;
    }
    return false;
  };
  const single: string[] = [];
  const whole: { name: string; nth: number }[] = [];
  const seen = new Map<string, number>();
  const all = new Map<string, boolean>();
  for (const { name, full } of tools) {
    const domain = full.split(".")[0]!;
    if (!all.has(domain)) all.set(domain, has(`${domain}.*`) || has(`${domain}__*`));
    if (has(name) || has(full)) single.push(name);
    else if (all.get(domain)) {
      const nth = seen.get(domain) ?? 0;
      seen.set(domain, nth + 1);
      whole.push({ name, nth });
    }
  }
  return [...single, ...whole.sort((a, b) => a.nth - b.nth).map((t) => t.name)].slice(0, max);
}
