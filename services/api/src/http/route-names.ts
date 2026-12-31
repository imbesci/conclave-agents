export function apiRouteTemplate(method: string, pathname: string): string {
  if (pathname === "/healthz") return "/healthz";
  if (pathname === "/v1/models" || pathname === "/v1/modes") return pathname;
  if (pathname === "/v1/runs" && method === "POST") return "/v1/runs";
  if (pathname === "/v1/runs/activity" && method === "POST") return "/v1/runs/activity";
  if (pathname === "/v1/widgets/refresh" && method === "POST") return pathname;
  if (pathname === "/v1/schedules" && method === "GET") return "/v1/schedules";
  if (pathname === "/v1/schedules/sync" && method === "POST") return "/v1/schedules/sync";
  const parts = pathname.split("/").filter(Boolean);
  if (parts[0] === "v1") {
    if (parts[1] === "runs" && parts.length === 3 && method === "GET") return "/v1/runs/:task_id";
    if (parts[1] === "runs" && parts[3] === "cancel" && parts.length === 4 && method === "POST")
      return "/v1/runs/:task_id/cancel";
    if (parts[1] === "runs" && parts[3] === "steer" && parts.length === 4 && method === "POST")
      return "/v1/runs/:task_id/steer";
    if (parts[1] === "approvals" && parts[3] === "decided" && parts.length === 4 && method === "POST")
      return "/v1/approvals/:approval_id/decided";
    if (parts[1] === "questions" && parts[3] === "answered" && parts.length === 4 && method === "POST")
      return "/v1/questions/:question_id/answered";
    if (parts[1] === "schedules" && parts[3] === "trigger" && parts.length === 4 && method === "POST")
      return "/v1/schedules/:schedule_id/trigger";
    if (parts[1] === "playbooks" && parts[3] === "run" && parts.length === 4 && method === "POST")
      return "/v1/playbooks/:playbook_id/run";
  }
  return "<unmatched>";
}
