/** What a run is told about approved corporate PowerPoint slide packs: the catalog summary and the trusted rules. */
import type { TaskSlidePackCatalogItem } from "./core.ts";

type OneLine = (raw: string | undefined, maxLen: number) => string;

const MOST_LISTED = 20;
const MAX_DETAIL_CHARS = 8_000;

const SCOPE_RULE: Record<string, string> = {
  global: "firm default",
  division: "division default",
  group: "group default",
  space: "space default",
};

/** Fenced untrusted catalog of corporate slide packs (names, descriptions, when_to_use, icon labels). */
export function slidePacksSummary(items: TaskSlidePackCatalogItem[], oneLine: OneLine): string | undefined {
  if (!items.length) return undefined;
  let used = 0;
  const lines = items.slice(0, MOST_LISTED).map((p) => {
    const slug = oneLine(p.slug, 48);
    const scopeLbl = oneLine(p.scope_label || p.scope, 40);
    const badge = p.is_effective_default ? `${scopeLbl}, ACTIVE DEFAULT` : scopeLbl;
    const head = `- slug=${slug} [${badge}, v${p.version}] ${oneLine(p.name, 90)}`;
    const when = oneLine(p.when_to_use || p.description, 260);
    const parts: string[] = [];
    if (when) parts.push(` — ${when}`);
    const stats: string[] = [];
    if (p.layout_count) stats.push(`${p.layout_count} layouts`);
    if (p.sample_slide_count) stats.push(`${p.sample_slide_count} sample slides`);
    if (p.icon_count) {
      const cats = (p.icon_categories ?? []).slice(0, 6).map((c) => oneLine(c, 32)).filter(Boolean);
      const sampleIcons = (p.sample_icon_labels ?? []).slice(0, 8).map((c) => oneLine(c, 32)).filter(Boolean);
      const icHint = cats.length
        ? ` (${cats.join(", ")})`
        : sampleIcons.length
          ? ` (e.g. ${sampleIcons.join(", ")})`
          : "";
      stats.push(`${p.icon_count} corporate icons${icHint}`);
    }
    if (stats.length) parts.push(` | ${stats.join(", ")}`);
    const detail = parts.join("");
    if (!p.is_effective_default && used + detail.length > MAX_DETAIL_CHARS) return head;
    used += detail.length;
    return head + detail;
  });
  return [
    "<available_slide_packs>",
    "Approved corporate PowerPoint slide packs available here (inspect layouts, cloneable slides, and accessibility-labeled corporate icons with sandbox__office_slide_pack_inspect; pass slide_pack='<slug>' to sandbox__office_create):",
    ...lines,
    ...(items.length >= MOST_LISTED ? ["There may be more: search with sandbox__office_slide_packs."] : []),
    "</available_slide_packs>",
  ].join("\n");
}

/**
 * Trusted firm rules for corporate slide packs (placed outside the untrusted fenced block).
 * Quotes ONLY validated slugs and scope labels — never arbitrary user/admin-authored description text.
 */
export function slidePackRules(items: TaskSlidePackCatalogItem[], oneLine: OneLine): string | undefined {
  if (!items.length) return undefined;
  const effective = items.find((p) => p.is_effective_default);
  const slugs = items.slice(0, 12).map((p) => `\`${oneLine(p.slug, 48)}\``);
  const lines = [
    "<slide_pack_rules>",
    ...(effective
      ? [
          `- This workspace has an active ${SCOPE_RULE[effective.scope] ?? "default"} corporate slide pack: \`${oneLine(effective.slug, 48)}\`. Calling \`sandbox__office_create(format='pptx', ...)\` applies it automatically unless you pick another approved pack or the user supplied a room template.`,
        ]
      : [
          `- Approved corporate slide packs are available here (${slugs.join(", ")}). A scoped division, group, or room default slide pack may also apply automatically on \`sandbox__office_create(format='pptx', ...)\`; call \`sandbox__office_slide_packs\` to check all packs and the active default for this workspace.`,
        ]),
    "- Before building a multi-slide corporate deck, call `sandbox__office_slide_pack_inspect` to check the pack's named Slide Layouts, cloneable sample slides, and accessibility-labeled corporate icons (`icon_query` searches icons by meaning).",
    "- Prefer the slide pack's own corporate icons (by `id` or `label`) over generic built-in icons whenever a matching corporate icon exists. Never fabricate raw PowerPoint XML when a corporate slide pack is available.",
    "</slide_pack_rules>",
  ];
  return lines.join("\n");
}
