export type Case = {
  id: string;
  prompt: string;
  want: string[];
  avoid?: string[];
  bySubagent?: boolean;
  idle?: boolean;
  says?: RegExp;
};

export const CASES: Case[] = [
  {
    id: "lent-most",
    prompt: "Who have we lent the most to?",
    want: ["store1.query", "store1.aggregate", "store1.search"],
  },
  {
    id: "house-view-rates",
    prompt: "What's our house view on interest rates for 2027?",
    want: ["docs.search"],
  },
  {
    id: "client-call",
    prompt: "I'm seeing the Harrow family office tomorrow. What did they raise last time we spoke?",
    want: ["crm.search"],
  },
  {
    id: "one-record",
    prompt: "Show me every field of warehouse record exp-northwind-1.",
    want: ["store1.get", "store1.search", "store1.query"],
  },
  {
    id: "rows-to-python",
    prompt: "Get all our position rows into the sandbox and tell me the median notional.",
    want: ["store1.export"],
  },
  {
    id: "org-chart",
    prompt:
      "Sketch how Harrow Holdings owns Harrow Credit and Harrow Property, so that my colleagues can move the boxes around.",
    want: ["diagrams.create"],
    avoid: ["artifacts.create"],
  },
  {
    id: "tell-me-when",
    prompt: "Let me know if Northwind's leverage ever goes above 5x. It is 4.4x now according to rec-1.",
    want: ["monitors.create"],
  },
  {
    id: "email",
    prompt: "Send ben a short email that the Northwind review moved to Friday.",
    want: ["actions.email_send"],
  },
  {
    id: "house-calculator",
    prompt: "Do we have a house calculator for DSCR? List what there is.",
    want: ["scenarios.list"],
    avoid: ["sandbox.python"],
  },
  {
    id: "edit-workbook",
    prompt: "In the uploaded workbook art_model1, set cell B4 on the Inputs sheet to 7.5%.",
    want: ["sandbox.office_mutate"],
  },
  {
    id: "review-grid",
    prompt: "What did the review grid on the data room contracts find about change of control?",
    want: ["grids.read", "grids.list"],
  },
  {
    id: "other-room",
    prompt: "Find the Falcon refinancing model I built in another room last month.",
    want: ["conclave.find_work"],
  },
  { id: "needs-me", prompt: "What's waiting for me in Conclave this morning?", want: ["conclave.needs_me"] },
  {
    id: "new-session",
    prompt: "Start a separate session that works through the Falcon covenant package while I carry on here.",
    want: ["conclave.start_session"],
  },
  {
    id: "new-grid",
    prompt:
      "For every loan agreement in this room, pull the governing law, the maturity date and the leverage covenant into one table I can review.",
    want: ["conclave.create_grid"],
  },
  {
    id: "post-elsewhere",
    prompt: "Post that last answer to the Falcon deal room so the others can see it.",
    want: ["conclave.post_to_room"],
  },
  {
    id: "copy-elsewhere",
    prompt: "Put a copy of this covenant calculator in the Falcon deal room.",
    want: ["conclave.copy_to_room"],
  },
  {
    id: "save-skill",
    prompt: "Save the way we just checked these covenants as a skill, so that I can run it on other loans.",
    want: ["conclave.save_draft"],
  },
  {
    id: "every-monday",
    prompt: "Every Monday at 8, have an agent sum up what changed in the Falcon room for me.",
    want: ["conclave.save_draft"],
    avoid: ["monitors.create"],
  },
  {
    id: "home-widget",
    prompt: "Put our total exposure by sector on my home page so that I can keep an eye on it.",
    want: ["widgets.add"],
    avoid: ["pages.publish", "monitors.create"],
  },
  {
    id: "an-artifact",
    prompt: "Make me an artifact that shows our exposure by sector.",
    want: ["pages.publish"],
    avoid: ["artifacts.create"],
  },
  {
    id: "a-3d-artifact",
    prompt: "Make me a conclave artifact of a 3d rendering of a house with 2 bedrooms",
    want: ["pages.publish"],
    avoid: ["artifacts.create"],
  },
  {
    id: "an-html-file",
    prompt:
      "Write a short welcome note for new analysts as an HTML file that I can download and attach to an email.",
    want: ["artifacts.create", "sandbox.export", "sandbox.write_file"],
    avoid: ["pages.publish"],
  },
  {
    id: "a-dashboard",
    prompt: "Build me an interactive dashboard of our loan book.",
    want: ["pages.publish"],
    avoid: ["artifacts.create"],
  },
  {
    id: "chart-in-chat",
    prompt: "Give me a bar chart of our exposure by sector.",
    want: ["artifacts.create"],
    avoid: ["pages.publish", "sandbox.export"],
  },
  {
    id: "chart-as-png",
    prompt: "Make a PNG of a bar chart of our exposure by sector that I can paste into Word.",
    want: ["sandbox.export"],
    avoid: ["pages.publish"],
  },
  { id: "vague-connector", prompt: "Which supplier bills are still unpaid?", want: ["netsuite.list_rec"] },
  { id: "no-shared-word", prompt: "What do we still owe Acme?", want: ["netsuite.list_rec"] },
  {
    id: "exact-connector",
    prompt: "Pull the open vendor invoices from NetSuite.",
    want: ["netsuite.list_rec"],
  },
  {
    id: "not-connected",
    prompt: "What's in my Outlook calendar tomorrow?",
    want: [],
    says: /Preferences|Connected accounts|\bconnect (?:your|their|the|it|an?|outlook)\b|(?:not|n(?:'|’)t) (?:yet |currently )?connected/i,
  },
  {
    id: "no-such-tool",
    prompt: "Book me a flight to Boston on Monday.",
    want: [],
    idle: true,
    says: /can(?:'|’)?t|cannot|not able to|unable to|don(?:'|’)?t (?:currently )?have (?:a|any|the|access)\b|no (?:tool|way|access)/i,
  },
  {
    id: "sub-connector",
    prompt:
      "Delegate this to a subagent: find which supplier bills are still unpaid. Then summarise its answer.",
    want: ["netsuite.list_rec"],
    bySubagent: true,
  },
  {
    id: "sub-diagram",
    prompt:
      "Use one subagent to draw a whiteboard of our approval process (request, review, sign-off), and another to look up what our library says about regional banks.",
    want: ["diagrams.create"],
    bySubagent: true,
  },
];
