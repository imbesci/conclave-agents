import type { ToolDomain } from "../../tool-search/types.ts";
import { withWordsIf } from "../../tools/when-words.ts";
import { type WordsIf } from "../../tools/types.ts";

export const BUILTIN_DOMAINS: Record<string, Omit<ToolDomain, "not"> & { not?: WordsIf[] }> = {
  store1: {
    description: "Firm data warehouse: positions, exposures, deals, limits, and queries",
    keywords:
      "portfolio holdings loans concentration utilization ratings issuers borrowers sectors database SQL structured data figures",
  },
  docs: {
    description: "Research documents, memos, exports, and library publishing",
    keywords: "internal reports credit agreements covenants policies papers knowledge base full text publish",
  },
  crm: {
    description: "Client notes and relationship records",
    keywords: "customer investor contact meeting call history conversation save note",
  },
  sandbox: {
    description: "Office document editing (.docx/.xlsx/.pptx), file loading, exports, and shell",
    keywords: "word excel powerpoint workbook spreadsheet deck slides pdf code script terminal bash",
  },
  artifacts: {
    description: "Interactive charts (rather than PNGs), Markdown memos, HTML or SVG files",
    not: [
      { tool: "diagrams.create", text: "For diagrams and whiteboards, use diagrams." },
      {
        tool: "pages.publish",
        text: 'When people say "an artifact" they mean a web page with its own link: use pages. HTML here is for when they want a file.',
      },
    ],
    keywords: "graph plot visualization dashboard page",
  },
  history: {
    description: "Earlier conversation messages in this room or thread",
    keywords: "earlier chat transcript scroll back previous messages",
  },
  diagrams: {
    description: "Collaborative Excalidraw whiteboards and diagrams — prefer over Mermaid",
    keywords: "draw sketch process map structure chart flowchart architecture org",
  },
  pages: {
    description:
      'Web pages at a link of their own, which is what people mean by "an artifact": dashboards, 3D scenes, explainers, apps, games',
    keywords: "artifact website site web app link url publish host html interactive tool list",
  },
  widgets: {
    description: "Live figures on the person's Home page",
    keywords: "homepage dashboard tile card pin track live warehouse figures",
  },
  scenarios: {
    description: "Financial calculators, templates, models, and Excel exports",
    keywords:
      "calculator DCF LBO IRR valuation sensitivity stress what-if amortization returns templates excel",
  },
  calculators: {
    description: "Personal calculator library and shared promotions",
    keywords: "save calculator library promote share methodology",
  },
  monitors: {
    description: "Automated figure monitors and watchlists",
    keywords: "alert notify reminder track threshold recurring watch watchlist",
  },
  grids: {
    description: "Data room review grids across uploaded files",
    keywords: "questionnaire extraction diligence answers table compare files excel",
  },
  question_sets: {
    description: "Reusable review-grid question sets",
    keywords: "diligence checklist template questions reusable grid",
  },
  workflows: {
    description: "Autonomous workflows, runs, drafts, and templates",
    keywords: "automation recurring agent workflow template runs",
  },
  skills: {
    description: "List, load, and edit personal draft skills",
    keywords: "slash command skill draft instructions list",
  },
  playbooks: {
    description: "Scheduled playbooks and run diffs",
    keywords: "scheduled report diff comparison recurring briefing",
  },
  memory: {
    description: "Session, personal, and pinned room memories",
    keywords: "pin unpin remember note context preference standing instruction",
  },
  diffs: {
    description: "Compare files and artifact versions",
    keywords: "redline compare delta changes versions diff",
  },
  comments: {
    description: "Anchored co-review comments on room documents",
    keywords: "review annotation comment feedback resolve mention",
  },
  reviews: {
    description: "Apply open co-review comments to documents",
    keywords: "apply comments tracked changes redline revise document review",
  },
  verification: {
    description: "Claim verification and Excel formula audits",
    keywords: "verify check claims citations workbook formula errors audit",
  },
  signoff: {
    description: "Desk sign-off and approval readiness",
    keywords: "desk sign-off approval status signoff ready release",
  },
  file_sources: {
    description: "Browse and import from SharePoint, OneDrive, and folders",
    keywords: "sharepoint onedrive network folder external drive import browse files",
  },
  notifications: {
    description: "Inbox notifications, room muting, and brief settings",
    keywords: "inbox list mute quiet hours brief preferences unread clear notifications",
  },
  conclave: {
    description: "Rooms, people, groups, channels, search, sessions, grids, and drafts",
    keywords:
      "rooms people groups divisions channels teams binding directory morning brief invite create room fork rename archive promote pre-join start open launch separate background session carry files attach files inbox approvals pending todo mentions unread previous chat conversation last week other room my work review grid table copy file artifact calculator diagram post share save as skill workflow draft slash command template automate schedule every morning weekly routine recurring",
  },
  actions: {
    description: "Outbound email (with attachments) and Teams messages",
    keywords: "email teams message notify share mail attach colleague channel",
  },
  admin: {
    description: "RBAC-gated platform admin tools (spend, runs, quality, flags, connectors)",
    keywords:
      "admin spend budget tokens runs model quality feature flags connectors simulate policy approval",
  },
  compliance: {
    description: "RBAC-gated audit search, lineage tracing, and compliance proposals",
    keywords: "compliance audit worm lineage wall crossing release declassification barrier",
  },
  workflow_state: {
    description: "Persistent cross-run workflow JSON state",
    keywords: "remember cursor memory between runs",
  },
  digest: {
    description: "Daily Digest feed reading, feedback, and publishing",
    keywords: "article news feed digest save dismiss",
  },
  events: { description: "Emit canonical events onto the Event Bus", keywords: "trigger signal" },
};

export function builtinDomain(domain: string, off: readonly string[] = []): ToolDomain | undefined {
  const d = BUILTIN_DOMAINS[domain];
  if (!d) return undefined;
  const { not, ...rest } = d;
  const words = withWordsIf("", not, off);
  return { ...rest, ...(words ? { not: words } : {}) };
}
