import type { JsonValue } from "@earendil-works/chord/json";
import { searchCatalog } from "@earendil-works/pi-codemode/discovery";
import { defineTool, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";

export const TOOL_SEARCH = "tool_search";

export type ToolDomain = {
  description: string;
  name?: string;
  keywords?: string;
  not?: string;
  instructions?: string;
  tag?: string;
};

type Described = Pick<ToolRegistration, "name" | "description" | "parameters">;

export type SearchOutcome = {
  load: string[];
  present: string[];
  more: string[];
  fits?: string[];
  unknown?: string[];
};

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
const EXTRA_MATCHES = 8;
const WHOLE_DOMAIN = 12;
const NAMES_PER_DOMAIN = 30;
const NAMES_IN_ALL = 200;

const clip = (s: string, max: number) => {
  const line = s.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
const firstLine = (s: string) => clip(s.trim().split(/\r?\n/)[0] ?? "", 200);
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
    return { load: absent(whole).slice(0, max), present: present(whole), more: absent(whole).slice(max) };
  }
  const local = exact.length
    ? []
    : all.map((t) => t.name).filter((n) => loose(n.slice(n.indexOf("__") + 2)) === loose(said));
  if (local.length)
    return { load: absent(local).slice(0, limit), present: present(local), more: absent(local).slice(limit) };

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
      load: absent(exact).slice(0, MAX_LIMIT),
      present: present(exact),
      more: [
        ...absent(exact).slice(MAX_LIMIT),
        ...(words.length > likeNames.length || !exact.length
          ? absent(ranked).filter((n) => !exact.includes(n))
          : []),
      ],
      ...(unknown.length ? { unknown } : {}),
    };
  }

  const has = new Map<string, number>();
  for (const term of plain)
    for (const name of search(term, all.length)) has.set(name, (has.get(name) ?? 0) + 1);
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

export function searchReply(
  query: string,
  { load, present, more, fits, unknown }: SearchOutcome,
  describe: (tool: string) => string,
  domains: readonly { name: string; description: string }[],
): string {
  const parts: string[] = [];
  const list = (names: readonly string[]) => names.map((n) => `- ${n}: ${firstLine(describe(n))}`).join("\n");
  if (unknown?.length) parts.push(`There is no tool named ${unknown.map((n) => clip(n, 80)).join(" or ")}.`);
  if (load.length) {
    parts.push(
      `Loaded ${load.length} tool${load.length === 1 ? "" : "s"}. You can call ${load.length === 1 ? "it" : "them"} from your next step:\n${list(load)}`,
    );
  }
  if (present.length)
    parts.push(
      `You have ${present.length === 1 ? "this one" : "these"} already, so just call ${present.length === 1 ? "it" : "them"}:\n${list(present)}`,
    );
  if (fits?.length)
    parts.push(
      `These may fit as well and are not loaded. If one fits better, search for its exact name to load it:\n${list(fits)}`,
    );
  if (more.length)
    parts.push(
      `${load.length || present.length ? "Other" : "Nothing fits well, so nothing was loaded. Weak"} matches (search for the exact names to load any you need): ${more.join(", ")}`,
    );
  if (load.length || present.length) return parts.join("\n\n");
  const rest = domains.map((d) => `- ${d.name}: ${clip(d.description, 160)}`).join("\n");
  return [
    ...(parts.length ? parts : [`No tool matches "${clip(query, 120)}".`]),
    rest
      ? `These domains have tools you can load. Search for a domain's name to load its tools, or say what you want to do in other words:\n${rest}`
      : "There are no other tools to load. Work with the ones you have, and say what is missing if they can't do it.",
  ].join("\n\n");
}

type Api = ToolExecutionApi<JsonValue, never>;

export function toolSearchTool(opts: {
  domainOf: (tool: string) => string | undefined;
  domains: (domain: string) => ToolDomain | undefined;
  searchedBy?: (tool: string) => string | undefined;
  onSearch?: (
    api: Api,
    query: string,
    outcome: SearchOutcome,
    context: Parameters<ToolRegistration["execute"]>[2],
  ) => Promise<void>;
}): ToolRegistration {
  const parameters = obj(
    {
      query: str({
        description:
          'What you want to do, in plain English words ("open vendor invoices"), or exact tool names from the list ("store1__get, store1__export"), or a domain\'s name to load its tools ("diagrams")',
      }),
      limit: opt(
        num({
          description: `Most tools to load when searching by words, up to ${MAX_LIMIT}. Default: ${DEFAULT_LIMIT}`,
        }),
      ),
    },
    { open: true },
  );
  return defineTool<typeof parameters, JsonValue, never>({
    name: TOOL_SEARCH,
    description:
      "Load more of your tools. You start with the common ones; the rest, connected services included, are named under <available_tools> and can be called once this has loaded them. Search by what you want to do, by exact tool names, or by domain. Call it before you conclude that something can't be done, and several times in one turn when you need tools for different things.",
    parameters,
    callers: ["model"],
    replay: "safe",
    execute: async ({ query, limit }, api, context) => {
      const { tools, deferred } = await api.agent(context);
      const searched = <T extends Described>(list: readonly T[]) =>
        list.map((t) => ({ ...t, description: opts.searchedBy?.(t.name) ?? t.description }));
      const outcome = findTools(
        query,
        searched(deferred),
        searched(tools),
        opts.domainOf,
        opts.domains,
        limit,
      );
      const known = new Map([...tools, ...deferred].map((t) => [t.name, t.description]));
      const rest = [...new Set(deferred.flatMap((t) => opts.domainOf(t.name) ?? []))]
        .sort()
        .map((name) => ({
          name,
          description: opts.domains(name)?.description || opts.domains(name)?.name || name,
        }));
      await opts.onSearch?.(api as Api, query, outcome, context);
      return {
        output: [{ type: "text", text: searchReply(query, outcome, (n) => known.get(n) ?? "", rest) }],
        details: { loaded: outcome.load, present: outcome.present },
        ...(outcome.load.length ? { control: { addTools: outcome.load } } : {}),
      };
    },
  }) as ToolRegistration;
}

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
