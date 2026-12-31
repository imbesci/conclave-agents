import { searchCatalog } from "@earendil-works/pi-codemode/discovery";
import type { Described, ToolDomain, SearchOutcome } from "./types.ts";

export const DEFAULT_LIMIT = 5;
export const MAX_LIMIT = 20;
export const EXTRA_MATCHES = 8;
export const WHOLE_DOMAIN = 12;
const FILLER = new Set(
  (
    "a an and are as at be by for from in is it of on or that the this to with " +
    "about all also am any anything can could did do does find get give had has have help how i into its last like look make me my need new now one our out over please say see should show so some something tell than them then there these they thing tool tools us use using want was we were what when where which who will would you your " +
    "s t ll re ve d m"
  ).split(" "),
);
const NEAR_MATCHES = 3;
const MAX_TERMS = 12;
const loose = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");

type RankCatalogOptions = {
  query: string;
  domainOf: (tool: string) => string | undefined;
  domains: (domain: string) => ToolDomain | undefined;
  wanted: number | undefined;
  limit: number;
  all: Described[];
  present: (names: readonly string[]) => string[];
  absent: (names: readonly string[]) => string[];
};

function rankCatalog({ query, domainOf, domains, wanted, limit, all, present, absent }: RankCatalogOptions) {
  const byName = new Map(all.map((t) => [loose(t.name), t.name]));
  const named = (w: string) => byName.get(loose(w)) ?? byName.get(loose(w.replace(/^mcp__/i, "")));
  const words = query.split(/[\s,;`"']+/).filter(Boolean);
  const likeNames = words.filter((w) => /\w(?:__|\.)\w/.test(w));
  const said = query.replace(/\btools?\b/gi, " ");
  const exact = [
    ...new Set([
      ...likeNames.flatMap((w) => named(w) ?? []),
      ...(likeNames.length ? [] : [named(said) ?? []].flat()),
    ]),
  ];
  const unknown = likeNames.filter((w) => w.includes("__") && !named(w));

  const whole = exact.length ? [] : inTurn(domainsNamed(query, all, domainOf, domains));
  if (whole.length) {
    const max = Math.max(wanted ? limit : 0, WHOLE_DOMAIN);
    return {
      outcome: {
        load: absent(whole).slice(0, max),
        present: present(whole),
        more: absent(whole).slice(max),
      } satisfies SearchOutcome,
    };
  }
  const local = exact.length
    ? []
    : all.map((t) => t.name).filter((n) => loose(n.slice(n.indexOf("__") + 2)) === loose(said));
  if (local.length)
    return {
      outcome: {
        load: absent(local).slice(0, limit),
        present: present(local),
        more: absent(local).slice(limit),
      } satisfies SearchOutcome,
    };

  const names = [...new Set(all.map((t) => domainOf(t.name)!))];
  const catalog = {
    tools: all.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.parameters as Record<string, unknown>,
      namespace: domainOf(t.name)!,
    })),
    namespaces: names.map((name) => {
      const d = domains(name);
      return {
        name,
        description: [d?.description || d?.instructions, d?.name, d?.keywords].filter(Boolean).join(" "),
      };
    }),
  };
  const search = (q: string, max: number) => searchCatalog(catalog, q, max).map((t) => t.name);
  const known = (w: string) => [w, ...stems(w)].find((s) => search(s, 1).length) ?? w;
  const plain = [
    ...new Set(
      wordsOf(query)
        .filter((w) => !FILLER.has(w) && !/^\p{N}+$/u.test(w))
        .slice(0, MAX_TERMS)
        .map(known),
    ),
  ];
  const ranked = search(plain.join(" "), limit + EXTRA_MATCHES);
  if (exact.length || unknown.length) {
    return {
      outcome: {
        load: absent(exact).slice(0, MAX_LIMIT),
        present: present(exact),
        more: [
          ...absent(exact).slice(MAX_LIMIT),
          ...(words.length > likeNames.length || !exact.length
            ? absent(ranked).filter((n) => !exact.includes(n))
            : []),
        ],
        ...(unknown.length ? { unknown } : {}),
      } satisfies SearchOutcome,
    };
  }

  const has = new Map<string, number>();
  for (const term of plain)
    for (const name of search(term, all.length)) has.set(name, (has.get(name) ?? 0) + 1);
  return { catalog, plain, ranked, has };
}

export function findTools(
  query: string,
  deferred: readonly Described[],
  offered: readonly Described[],
  domainOf: (tool: string) => string | undefined,
  domains: (domain: string) => ToolDomain | undefined,
  wanted?: number,
): SearchOutcome {
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(wanted ?? DEFAULT_LIMIT) || DEFAULT_LIMIT));
  const isOffered = new Set(offered.map((t) => t.name));
  const all = [...offered, ...deferred.filter((t) => !isOffered.has(t.name))].filter((t) => domainOf(t.name));
  const present = (names: readonly string[]) => names.filter((n) => isOffered.has(n));
  const absent = (names: readonly string[]) => names.filter((n) => !isOffered.has(n));

  const ranking = rankCatalog({ query, domainOf, domains, wanted, limit, all, present, absent });
  if (ranking.outcome) return ranking.outcome;
  const { catalog, plain, ranked, has } = ranking;
  const best = has.get(ranked[0] ?? "") ?? 0;
  const atLeast = (n: number) => ranked.filter((name) => (has.get(name) ?? 0) >= n);
  let good: string[] = [];
  if (best >= 2 || plain.length === 1) {
    good = atLeast(best).slice(0, limit);
    if (best > 2 && good.length < NEAR_MATCHES)
      good = atLeast(best - 1).slice(0, Math.min(limit, NEAR_MATCHES));
  } else if (best === 1) {
    const summaries = catalog.namespaces.map((n) => ({
      name: n.name,
      description: n.description,
      inputSchema: {},
    }));
    const meant = searchCatalog({ tools: summaries, namespaces: [] }, plain.join(" "), 2);
    if (meant.length === 1)
      good = atLeast(1)
        .filter((name) => domainOf(name) === meant[0]!.name)
        .slice(0, limit);
  }
  const there = good.length > 0 && isOffered.has(good[0]!);
  const load = there ? [] : absent(good);
  const fits = there ? absent(good) : [];
  return {
    load,
    present: present(good),
    more: absent(ranked).filter((n) => !load.includes(n) && !fits.includes(n)),
    ...(fits.length ? { fits } : {}),
  };
}
const wordsOf = (s: string) =>
  s
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter(Boolean);
function stems(word: string): string[] {
  const stem = /^([a-z]{4,}?)(?:ing|ed)$/.exec(word)?.[1];
  return stem ? [stem, `${stem}e`, ...(stem.at(-1) === stem.at(-2) ? [stem.slice(0, -1)] : [])] : [];
}
function domainsNamed(
  query: string,
  tools: readonly Described[],
  domainOf: (tool: string) => string | undefined,
  domains: (domain: string) => ToolDomain | undefined,
): string[][] {
  const byDomain = new Map<string, string[]>();
  for (const { name } of tools)
    byDomain.set(domainOf(name)!, [...(byDomain.get(domainOf(name)!) ?? []), name]);
  const labels = [...byDomain.keys()]
    .flatMap((id) => [id, domains(id)?.name ?? ""].map((label) => ({ id, label: wordsOf(label).join(" ") })))
    .filter(({ label }) => label && label.split(" ").some((w) => !FILLER.has(w)))
    .sort((a, b) => b.label.length - a.label.length);
  const found = new Set<string>();
  let left = ` ${wordsOf(query).join(" ")} `;
  for (const { id, label } of labels) {
    if (!left.includes(` ${label} `)) continue;
    found.add(id);
    left = left.replaceAll(` ${label} `, " ");
  }
  return left.split(" ").some((w) => w && !FILLER.has(w)) ? [] : [...found].map((id) => byDomain.get(id)!);
}
const inTurn = (lists: readonly string[][]) =>
  Array.from({ length: Math.max(0, ...lists.map((l) => l.length)) }, (_, i) =>
    lists.flatMap((l) => l[i] ?? []),
  ).flat();
