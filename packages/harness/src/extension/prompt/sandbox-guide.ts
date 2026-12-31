import { TOOL_SEARCH } from "../../tool-search/types.ts";
export function sandboxGuide(tools: ReadonlySet<string>): string | undefined {
  if (!tools.has("sandbox__python")) return undefined;
  const lines = [
    "<sandbox>",
    "- Python 3.13 with pandas, numpy, pyarrow, duckdb, scipy, statsmodels, numpy-financial, QuantLib, matplotlib, openpyxl, reportlab, pypdf and pdfplumber. There is no network, no `pip install`, no LibreOffice, no python-pptx and no python-docx, so don't look for them.",
  ];
  if (tools.has("sandbox__load_data")) {
    lines.push(
      "- Load uploaded files and artifacts with `sandbox__load_data`. Never retype data you were shown: it is slow, brings errors and loses the source.",
    );
  }
  lines.push(
    "- `import conclave_helpers as ch` first: `ch.inspect_files()` shows every loaded file's schema, `ch.ExcelReport` and `ch.write_excel` build workbooks, `ch.save_bar`, `ch.save_line`, `ch.save_waterfall` and `ch.save_fig` draw a chart as a flat picture. Write 2-3 cohesive scripts rather than many small cells or hand-made styling.",
  );
  if (tools.has("artifacts__create")) {
    lines.push(
      `- Asked for a chart, make it with \`artifacts__create\` and render_mode \`chart\`, not here: that one is interactive and shows in the chat${tools.has(TOOL_SEARCH) ? " (load it with `tool_search` if you don't have it yet)" : ""}. Work the figures out here if you need to. Draw a picture only to put it in a file you are making, when they ask for an image or PNG, or for a kind that tool can't draw, such as a heatmap or histogram.`,
    );
  }
  const makers = ["sandbox__office_create", "sandbox__render_deliverable"].filter((t) => tools.has(t));
  if (makers.length) {
    const pdf = tools.has("sandbox__render_deliverable");
    const inspect = tools.has("sandbox__office_inspect");
    const preview = tools.has("sandbox__office_preview_slides");
    const packs = tools.has("sandbox__office_slide_packs") || tools.has("sandbox__office_slide_pack_inspect");
    lines.push(
      `- Make .pptx, .docx${pdf ? " and .pdf" : ""} files with ${makers.map((t) => `\`${t}\``).join(" or ")}, never by writing their XML, unless the request can't be met that way. For branded or corporate .pptx/.potx decks${packs ? " (discover approved firm, division, group, or room slide packs on demand with `sandbox__office_slide_packs` / `sandbox__office_slide_pack_inspect` — active defaults apply automatically!)" : ""}${inspect ? " or uploaded room templates (inspect them first with `sandbox__office_inspect` to read their layouts, theme colors, sample slides and harvested icons)" : ""}, pass \`slide_pack\`, \`template_artifact_id\`/\`template_path\`, custom \`theme\`/\`brand\` (colors, fonts, logos, footer), corporate/vector \`icon\` fields, \`icon_items\`, \`steps\`, or \`clone_slide\`. Limits: charts in a .pptx are pictures (tables and icons are native vectors/SVGs); a .docx takes no charts or images${pdf ? "; a .pdf is a plain text memo, so use `reportlab` for one with charts, images or styled tables" : ""}.`,
    );
    if (preview) {
      lines.push(
        "- Every PowerPoint created or edited returns an automated geometric/visual `qa` report (`score`, `passed`, `issues`) for the built or edited slides. Inspect `qa` and call `sandbox__office_preview_slides` to visually inspect approximate rendered slide previews before finishing, fixing any overlap, clipping, contrast, or layout issue you introduced with `sandbox__office_mutate` or a revised build.",
      );
    }
  }
  if (tools.has("sandbox__export")) {
    lines.push(
      "- Export a complete first version of a file early with `sandbox__export` (the Office tools export what they make), then improve it and export it again.",
    );
  }
  lines.push("</sandbox>");
  return lines.join("\n");
}
