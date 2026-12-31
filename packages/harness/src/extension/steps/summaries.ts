export function text(s: string) {
  return [{ type: "text" as const, text: s }];
}
export function clipLog(s: string, max = 800): string {
  const clean = s.replace(/\u0000/g, "").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export type StepLogInfo = {
  argsPreview?: string;
  detail?: string;
  error?: string;
};
export function summarizeArgs(tool: string, raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  const a = raw as Record<string, unknown>;
  const parts: string[] = [];
  const strField = (k: string, label?: string, cap = 100) => {
    const v = a[k];
    if (typeof v === "string" && v.trim()) {
      const cleaned = v.replace(/\s+/g, " ").trim();
      parts.push(`${label ?? k}=${cleaned.length > cap ? cleaned.slice(0, cap - 1) + "…" : cleaned}`);
    }
  };
  strField("path");
  strField("output_path", "out");
  strField("artifact_id", "artifact");
  strField("diagram_id", "diagram");
  strField("grid_id", "grid");
  strField("sheet_name", "sheet");
  strField("sheet");
  if (typeof a.page === "number") {
    parts.push(
      typeof a.to_page === "number" && a.to_page !== a.page
        ? `pages=${a.page}-${a.to_page}`
        : `page=${a.page}`,
    );
  }
  if (typeof a.from_section === "number") {
    parts.push(`from_section=${a.from_section}`);
  }
  strField("format");
  strField("render_mode", "mode");
  strField("title");
  strField("slug");
  strField("query");
  strField("record_id", "record");
  strField("doc_id", "doc");
  strField("subject");
  if (Array.isArray(a.to) && a.to.length) {
    parts.push(`to=[${a.to.slice(0, 5).map(String).join(", ")}]`);
  }
  if (Array.isArray(a.operations) && a.operations.length) {
    const ops = a.operations
      .slice(0, 8)
      .map((op) => (op && typeof op === "object" && "op" in op ? String((op as { op: unknown }).op) : "?"));
    const more = a.operations.length > 8 ? `, +${a.operations.length - 8} more` : "";
    parts.push(`ops=[${ops.join(", ")}${more}]`);
  }
  if (tool === "sandbox.exec") {
    strField("command", "cmd", 140);
  } else if (tool === "sandbox.python" && typeof a.code === "string") {
    const firstLine = a.code
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0);
    if (firstLine) parts.push(`code: ${firstLine.slice(0, 120)}`);
  }
  return clipLog(parts.join(" · "), 320);
}
export function summarizeBridgeResult(
  tool: string,
  resultText: string,
  isError: boolean,
): { status: "done" | "failed"; detail?: string; error?: string } {
  if (isError) {
    return { status: "failed", error: clipLog(resultText, 900) };
  }
  try {
    const parsed = JSON.parse(resultText) as { items?: Record<string, unknown>[] };
    const first = Array.isArray(parsed?.items) ? parsed.items[0] : undefined;
    if (first && typeof first === "object") {
      if (tool === "sandbox.python" || tool === "sandbox.exec") {
        const exitCode = Number(first.exit_code ?? 0);
        const timedOut = Boolean(first.timed_out);
        const stderr = typeof first.stderr === "string" ? first.stderr.trim() : "";
        const stdout = typeof first.stdout === "string" ? first.stdout.trim() : "";
        if (timedOut || exitCode !== 0) {
          const msg = stderr || (timedOut ? "Timed out" : stdout) || `Exited with status ${exitCode}`;
          return {
            status: "failed",
            detail: timedOut ? "timed out" : `exit ${exitCode}`,
            error: clipLog(msg, 900),
          };
        }
        return {
          status: "done",
          detail: stdout ? clipLog(`exit 0 · ${stdout}`, 320) : "exit 0",
        };
      }
      if (tool.startsWith("sandbox.office_")) {
        const bits: string[] = [];
        if (Array.isArray(first.sheet_names)) bits.push(`${first.sheet_names.length} sheets`);
        if (typeof first.slide_count === "number") bits.push(`${first.slide_count} slides`);
        if (Array.isArray(first.operations_applied))
          bits.push(`${first.operations_applied.length} ops applied`);
        const calc = first.calculation as { formula_count?: number; errors?: number } | undefined;
        if (calc && typeof calc.formula_count === "number") {
          bits.push(`${calc.formula_count} formulas${calc.errors ? ` (${calc.errors} errors)` : ""}`);
        }
        if (typeof first.output_path === "string" && first.output_path) bits.push(`-> ${first.output_path}`);
        if (bits.length) return { status: "done", detail: clipLog(bits.join(" · "), 320) };
      }
      if (Array.isArray(parsed.items)) {
        return {
          status: "done",
          detail: `${parsed.items.length} ${parsed.items.length === 1 ? "result" : "results"}`,
        };
      }
    }
  } catch {}
  return { status: "done" };
}
