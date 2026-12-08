// Orca (https://github.com/stablyai/orca) integration: when a task is added in the
// office UI, call an Orca bot's webhook so a bot on the user's own computer (Claude
// Code, Codex… on their subscription) wakes up, connects to this office over MCP and
// does the work as the GM and the team.
//
// Orca's contract: POST to <base>/hooks/wh_… with the hook key either in the URL path
// or as `Authorization: Bearer orcawh_…`; the reply is { callId, status } where status
// is queued | ignored | duplicate | paused. A hook can also require a signature; with
// the "standard" sender that is the Standard Webhooks scheme, implemented below.
//
// Config (Vercel env vars, never committed):
//   ORCA_WEBHOOK_URL     the URL from "Copy URL" on the automation's card in Orca
//   ORCA_WEBHOOK_SECRET  optional: the signing secret, if you added one (sender: Standard)

import { createHmac } from "node:crypto";
import type { TaskView } from "../shared/types.js";

export interface DispatchResult {
  ok: boolean;
  status?: string;
  callId?: string;
  error?: string;
}

export function orcaConfigured(): boolean {
  // https only; plain http is allowed for a local test receiver.
  return /^(https:\/\/\S+|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)\/hooks\/wh_[A-Za-z0-9]{16}/.test(
    process.env.ORCA_WEBHOOK_URL ?? "",
  );
}

/** Standard Webhooks signature: base64 HMAC-SHA256 of `${id}.${timestamp}.${body}`. */
function sign(secret: string, id: string, timestamp: number, body: string): string {
  const key = secret.startsWith("whsec_") ? Buffer.from(secret.slice(6), "base64") : Buffer.from(secret, "utf8");
  return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}

/**
 * Wakes the Orca bot for one task. Safe to retry: the webhook id is derived from the
 * task and attempt, so Orca answers "duplicate" instead of starting a second run.
 */
export async function notifyOrca(task: TaskView, mcpUrl: string | undefined, attempt = 1): Promise<DispatchResult> {
  const url = process.env.ORCA_WEBHOOK_URL;
  if (!url || !orcaConfigured()) return { ok: false, error: "Orca مش متوصّل (ORCA_WEBHOOK_URL مش متحدد)." };

  // Kept small and factual: Orca hands the body to the bot as information, not instructions.
  const body = JSON.stringify({
    event: "ai_office.task_created",
    taskId: task.id,
    request: task.request,
    mcpServer: mcpUrl ?? null,
    next: "get_pending_work, then plan_task, submit_deliverable for each subtask, submit_report",
  });
  const id = `msg_${task.id}_${attempt}`;
  const timestamp = Math.floor(Date.now() / 1000);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const secret = process.env.ORCA_WEBHOOK_SECRET;
  if (secret) {
    headers["webhook-id"] = id;
    headers["webhook-timestamp"] = String(timestamp);
    headers["webhook-signature"] = sign(secret, id, timestamp, body);
  }

  try {
    const res = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(10_000) });
    const text = await res.text();
    let json: { callId?: string; status?: string; error?: string } = {};
    try {
      json = JSON.parse(text);
    } catch {
      /* non-JSON error page */
    }
    if (!res.ok) return { ok: false, error: `Orca ردّ بـ ${res.status}${json.error ? `: ${json.error}` : ""}` };
    const status = json.status ?? "queued";
    // "paused" / "ignored" mean the hook exists but won't start a run.
    return { ok: status === "queued" || status === "duplicate", status, callId: json.callId };
  } catch (e) {
    return { ok: false, error: `مقدرتش أوصل لـ Orca: ${(e as Error).message}` };
  }
}
