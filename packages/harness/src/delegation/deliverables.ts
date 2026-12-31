const MAX_DELIVERABLES = 20;
const fileName = (path: string) => path.trim().split("/").at(-1)!.trim();
const sameName = (a: string, b: string) => fileName(a).toLowerCase() === fileName(b).toLowerCase();

export function deliverableNames(raw: readonly string[] | undefined): string[] {
  const names: string[] = [];
  for (const name of (raw ?? []).map((n) =>
    fileName(n.replace(/[\u0000-\u001f\u007f]+/g, " ")).slice(0, 200),
  )) {
    if (name && !names.some((n) => sameName(n, name))) names.push(name);
  }
  return names.slice(0, MAX_DELIVERABLES);
}

export function missingDeliverables(
  wanted: readonly string[] | undefined,
  files: Readonly<Record<string, string>> | undefined,
): string[] {
  const exported = Object.values(files ?? {});
  return (wanted ?? []).filter((name) => !exported.some((file) => sameName(file, name)));
}

export function findFile(listing: string, name: string): string | undefined {
  try {
    const parsed = JSON.parse(listing) as { items?: { files?: { path?: unknown; type?: unknown }[] }[] };
    return (parsed.items?.[0]?.files ?? [])
      .filter((f) => f.type !== "dir" && typeof f.path === "string" && sameName(f.path, name))
      .map((f) => f.path as string)
      .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))[0];
  } catch {
    return undefined;
  }
}

export function exportedNames(resultText: string, artifactIds: readonly string[]): Record<string, string> {
  if (!artifactIds.length) return {};
  try {
    const { items } = JSON.parse(resultText) as { items?: { artifact_id?: unknown; name?: unknown }[] };
    return Object.fromEntries(
      (Array.isArray(items) ? items : []).flatMap(({ artifact_id: id, name }) =>
        typeof id === "string" && typeof name === "string" && name && artifactIds.includes(id)
          ? [[id, name]]
          : [],
      ),
    );
  } catch {
    return {};
  }
}
