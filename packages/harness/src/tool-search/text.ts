export const clip = (s: string, max: number) => {
  const line = s.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
export const firstLine = (s: string) => clip(s.trim().split(/\r?\n/)[0] ?? "", 200);
