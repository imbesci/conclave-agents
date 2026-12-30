/**
 * How an agent finds a tool it isn't offered at once.
 *
 * Its prompt names every tool it can load, by domain (`toolDirectory`), and `tool_search` loads them: by what the work
 * is, by exact name, or a whole domain. Pi's own `tool_search` sees only a tool's name, description and parameters. A
 * connector's tools are often described in a few words ("List records"), and what they are for is only in what an admin
 * wrote about the connector, so this one searches that too. It also says when the right tool is already there, and what
 * else there is when nothing matches.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import { searchCatalog } from "@earendil-works/pi-codemode/discovery";
import { defineTool, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";

export const TOOL_SEARCH = "tool_search";

/** What a domain's tools are for: an MCP server or connector, or a group of Conclave's own tools. */
export type ToolDomain = {
  /** Empty when nobody wrote one. */
  description: string;
  /** What people call it, when its id doesn't say. */
  name?: string;
  /** Other words people use for it. Searched, never shown. */
  keywords?: string;
  /** What it is not for. Shown in the directory, never searched. */
  not?: string;
  /** An admin's guidance on using it. */
  instructions?: string;
  /** What to say of its access, e.g. " [read/write, approval-gated]". */
  tag?: string;
};

type Described = Pick<ToolRegistration, "name" | "description" | "parameters">;

export type SearchOutcome = {
  /** Tools to load, best first. */
  load: string[];
  /** Matching tools the model has already. */
  present: string[];
  /** Matching tools that are left out, by name only. */
  more: string[];
  /** Tools that fit as well as one that is there already. They aren't loaded. */
  fits?: string[];
  /** Words that look like tool names and are none. */
  unknown?: string[];
};

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
/** Matches worth looking at besides those that are loaded. */
const EXTRA_MATCHES = 8;
/** A domain asked for by name is loaded whole, up to this many tools. */
const WHOLE_DOMAIN = 12;
const NAMES_PER_DOMAIN = 30;
const NAMES_IN_ALL = 200;

const clip = (s: string, max: number) => {
  const line = s.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
const firstLine = (s: string) => clip(s.trim().split(/\r?\n/)[0] ?? "", 200);
/** Words of a request that say nothing of what it is about. The first line is what the ranker leaves out itself. */
const FILLER = new Set(
  ("a an and are as at be by for from in is it of on or that the this to with " +
    "about all also am any anything can could did do does find get give had has have help how i into its last like look make me my need new now one our out over please say see should show so some something tell than them then there these they thing tool tools us use using want was we were what when where which who will would you your " +
    "s t ll re ve d m").split(" "), // what is left of "what's", "don't" and "I'll"
);
/** Matches with one word fewer than the best join it up to this many. */
const NEAR_MATCHES = 3;
/** Words weighed one by one, at most. */
const MAX_TERMS = 12;
const loose = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

/**
 * The tools a query is after. `offered` are those the model has already: they take part in the ranking, and when one of
 * them is the best match nothing else is loaded. Each load costs the tool's schema for the rest of the conversation and
 * has the model read its history anew, so a tool that shares only a word or two with the query is named, not loaded.
 */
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

  // Exact names, as `store1__get`, `store1.get`, `mcp__store1__get` or `store1 get`, any number of them.
  const byName = new Map(all.map((t) => [loose(t.name), t.name]));
  const named = (w: string) => byName.get(loose(w)) ?? byName.get(loose(w.replace(/^mcp__/i, "")));
  const words = query.split(/[\s,;`"']+/).filter(Boolean);
  const likeNames = words.filter((w) => /\w(?:__|\.)\w/.test(w));
  const said = query.replace(/\btools?\b/gi, " ");
  const exact = [...new Set([...likeNames.flatMap((w) => named(w) ?? []), ...(likeNames.length ? [] : [named(said) ?? []].flat())])];
  const unknown = likeNames.filter((w) => w.includes("__") && !named(w));

  // Domains by their names alone, as `netsuite`, `netsuite tools`, `netsuite.*` or `netsuite and jira`.
  const whole = exact.length ? [] : inTurn(domainsNamed(query, all, domainOf, domains));
  if (whole.length) {
    const max = Math.max(wanted ? limit : 0, WHOLE_DOMAIN);
    return { load: absent(whole).slice(0, max), present: present(whole), more: absent(whole).slice(max) };
  }
  // What a tool is called in its domain, as `get` or `list_rec`.
  const local = exact.length ? [] : all.map((t) => t.name).filter((n) => loose(n.slice(n.indexOf("__") + 2)) === loose(said));
  if (local.length) return { load: absent(local).slice(0, limit), present: present(local), more: absent(local).slice(limit) };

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
      // Guidance says as often what a service is not for, so it only counts where there is nothing else.
      return { name, description: [d?.description || d?.instructions, d?.name, d?.keywords].filter(Boolean).join(" ") };
    }),
  };
  const search = (q: string, max: number) => searchCatalog(catalog, q, max).map((t) => t.name);
  // The ranker knows plurals only, so a word it doesn't find is tried without its ending: `emailed`, `monitoring`.
  const known = (w: string) => [w, ...stems(w)].find((s) => search(s, 1).length) ?? w;
  const plain = [...new Set(wordsOf(query).filter((w) => !FILLER.has(w) && !/^\p{N}+$/u.test(w)).slice(0, MAX_TERMS).map(known))];
  const ranked = search(plain.join(" "), limit + EXTRA_MATCHES);
  if (exact.length || unknown.length) {
    return {
      load: absent(exact).slice(0, MAX_LIMIT),
      present: present(exact),
      more: [...absent(exact).slice(MAX_LIMIT), ...(words.length > likeNames.length || !exact.length ? absent(ranked).filter((n) => !exact.includes(n)) : [])],
      ...(unknown.length ? { unknown } : {}),
    };
  }

  // How many of the query's words each match has. The ranker orders by that first.
  const has = new Map<string, number>();
  for (const term of plain) for (const name of search(term, all.length)) has.set(name, (has.get(name) ?? 0) + 1);
  const best = has.get(ranked[0] ?? "") ?? 0;
  const atLeast = (n: number) => ranked.filter((name) => (has.get(name) ?? 0) >= n);
  let good: string[] = [];
  if (best >= 2 || plain.length === 1) {
    good = atLeast(best).slice(0, limit);
    if (best > 2 && good.length < NEAR_MATCHES) good = atLeast(best - 1).slice(0, Math.min(limit, NEAR_MATCHES));
  } else if (best === 1) {
    // One word of several is mostly chance: "order a pizza" matches what a tool says of the order of its edits. It counts
    // when it is one of the words that say what a domain is for, and of one domain only.
    const summaries = catalog.namespaces.map((n) => ({ name: n.name, description: n.description, inputSchema: {} }));
    const meant = searchCatalog({ tools: summaries, namespaces: [] }, plain.join(" "), 2);
    if (meant.length === 1) good = atLeast(1).filter((name) => domainOf(name) === meant[0]!.name).slice(0, limit);
  }
  // With the best match there already, what fits as well is described and not loaded.
  const there = good.length > 0 && isOffered.has(good[0]!);
  const load = there ? [] : absent(good);
  const fits = there ? absent(good) : [];
  return { load, present: present(good), more: absent(ranked).filter((n) => !load.includes(n) && !fits.includes(n)), ...(fits.length ? { fits } : {}) };
}

const wordsOf = (s: string) => s.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);

/** What a word may be without `ing` or `ed`. */
function stems(word: string): string[] {
  const stem = /^([a-z]{4,}?)(?:ing|ed)$/.exec(word)?.[1];
  return stem ? [stem, `${stem}e`, ...(stem.at(-1) === stem.at(-2) ? [stem.slice(0, -1)] : [])] : [];
}

/** The tools of each domain that a query names, when it says nothing else. */
function domainsNamed(
  query: string,
  tools: readonly Described[],
  domainOf: (tool: string) => string | undefined,
  domains: (domain: string) => ToolDomain | undefined,
): string[][] {
  const byDomain = new Map<string, string[]>();
  for (const { name } of tools) byDomain.set(domainOf(name)!, [...(byDomain.get(domainOf(name)!) ?? []), name]);
  const labels = [...byDomain.keys()]
    .flatMap((id) => [id, domains(id)?.name ?? ""].map((label) => ({ id, label: wordsOf(label).join(" ") })))
    // A service called "Now" isn't meant by every "now".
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

/** The first of each list, then the second of each, and so on. */
const inTurn = (lists: readonly string[][]) =>
  Array.from({ length: Math.max(0, ...lists.map((l) => l.length)) }, (_, i) => lists.flatMap((l) => l[i] ?? [])).flat();

/** What the model reads of a search. */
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
    parts.push(`Loaded ${load.length} tool${load.length === 1 ? "" : "s"}. You can call ${load.length === 1 ? "it" : "them"} from your next step:\n${list(load)}`);
  }
  if (present.length) parts.push(`You have ${present.length === 1 ? "this one" : "these"} already, so just call ${present.length === 1 ? "it" : "them"}:\n${list(present)}`);
  if (fits?.length) parts.push(`These may fit as well and are not loaded. If one fits better, search for its exact name to load it:\n${list(fits)}`);
  if (more.length) parts.push(`${load.length || present.length ? "Other" : "Nothing fits well, so nothing was loaded. Weak"} matches (search for the exact names to load any you need): ${more.join(", ")}`);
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
  /** What a tool is searched by, when that is less than its description: advice on using it matches what it isn't for. */
  searchedBy?: (tool: string) => string | undefined;
  /** Told of every search, for the activity log and the trace. */
  onSearch?: (api: Api, query: string, outcome: SearchOutcome, context: Parameters<ToolRegistration["execute"]>[2]) => Promise<void>;
}): ToolRegistration {
  const parameters = obj(
    {
      query: str({
        description:
          'What you want to do, in plain English words ("open vendor invoices"), or exact tool names from the list ("store1__get, store1__export"), or a domain\'s name to load its tools ("diagrams")',
      }),
      limit: opt(num({ description: `Most tools to load when searching by words, up to ${MAX_LIMIT}. Default: ${DEFAULT_LIMIT}` })),
    },
    { open: true },
  );
  return defineTool<typeof parameters, JsonValue, never>({
    name: TOOL_SEARCH,
    description:
      "Load more of your tools. You start with the common ones; the rest, connected services included, are named under <available_tools> and can be called once this has loaded them. Search by what you want to do, by exact tool names, or by domain. Call it before you conclude that something can't be done, and several times in one turn when you need tools for different things.",
    parameters,
    // It changes what the model is offered, which means nothing to a script.
    callers: ["model"],
    replay: "safe",
    execute: async ({ query, limit }, api, context) => {
      const { tools, deferred } = await api.agent(context);
      const searched = <T extends Described>(list: readonly T[]) => list.map((t) => ({ ...t, description: opts.searchedBy?.(t.name) ?? t.description }));
      const outcome = findTools(query, searched(deferred), searched(tools), opts.domainOf, opts.domains, limit);
      const known = new Map([...tools, ...deferred].map((t) => [t.name, t.description]));
      const rest = [...new Set(deferred.flatMap((t) => opts.domainOf(t.name) ?? []))]
        .sort()
        .map((name) => ({ name, description: opts.domains(name)?.description || opts.domains(name)?.name || name }));
      await opts.onSearch?.(api as Api, query, outcome, context);
      return {
        output: [{ type: "text", text: searchReply(query, outcome, (n) => known.get(n) ?? "", rest) }],
        details: { loaded: outcome.load, present: outcome.present },
        ...(outcome.load.length ? { control: { addTools: outcome.load } } : {}),
      };
    },
  }) as ToolRegistration;
}

/** The lines on what a conversation can load: one for each domain, with the names of its tools. The same text whichever of
 * them are loaded by now, as a change would make the model read its whole history anew. */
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
  // As many names for each as there is room for, so that no domain takes the room of the others.
  const sizes = [...byDomain.values()].map((names) => names.length);
  let each = NAMES_PER_DOMAIN;
  while (each > 0 && sizes.reduce((sum, n) => sum + Math.min(n, each), 0) > NAMES_IN_ALL) each--;
  return [...byDomain].sort(([a], [b]) => a.localeCompare(b)).map(([domain, names]) => {
    const shown = names.slice(0, each);
    const hidden = names.length - shown.length;
    const rest = hidden ? `${shown.length ? " and " : ""}${hidden} more, which a search for "${domain}" or for what you want to do finds` : "";
    const d = domains(domain);
    return `- ${domain}${called(d)} (${names.length} tool${names.length === 1 ? "" : "s"})${d?.tag ?? ""}: ${sentence(d?.description || d?.name || domain)}${d?.not ? ` ${sentence(d.not)}` : ""} Tools: ${shown.join(", ")}${rest}.${guidance(d)}`;
  });
}

/** What an admin wrote about domains whose tools a conversation has from the start, so has no other way to learn of. */
export function domainNotes(
  present: readonly string[],
  told: ReadonlySet<string>,
  domainOf: (tool: string) => string | undefined,
  domains: (domain: string) => ToolDomain | undefined,
): string[] {
  const names = [...new Set(present.flatMap((t) => domainOf(t) ?? []))].filter((d) => !told.has(d)).sort();
  return names.flatMap((name) => {
    const d = domains(name);
    return d && (d.instructions || d.tag) ? [`- ${name}${called(d)}${d.tag ?? ""}: ${sentence(d.description || d.name || name)}${guidance(d)}`] : [];
  });
}

const sentence = (s: string) => `${s.trim().replace(/\.+$/, "")}.`;
const called = (d: ToolDomain | undefined) => (d?.name ? `, called ${d.name}` : "");
const guidance = (d: ToolDomain | undefined) => (d?.instructions ? ` Guidance: ${d.instructions}` : "");

/** The tools that a text names, as `store1__get` or `store1.get`, or all of a domain as `store1.*` or `store1__*`. Those it names one by
 * one go first, then some of each domain. */
export function toolsNamedIn(text: string, tools: Iterable<{ name: string; full: string }>, max = WHOLE_DOMAIN): string[] {
  const said = text.toLowerCase();
  const has = (what: string) => {
    const word = what.toLowerCase();
    for (let at = said.indexOf(word); at >= 0; at = said.indexOf(word, at + 1)) {
      const before = said[at - 1] ?? " ";
      const after = said.slice(at + word.length, at + word.length + 2);
      // `store1.get.` ends a sentence; `store1.get.all` and `store1.get_all` are other tools.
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
