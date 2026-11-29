// Same-origin JSON calls to the local server. Non-2xx responses carry an ErrorResponse body.
import type { ErrorResponse } from "../core/api.ts";

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function apiGet<T>(path: string): Promise<T> {
  return parse<T>(await fetch(path));
}

export async function apiPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return parse<T>(res);
}

async function parse<T>(res: Response): Promise<T> {
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const err = json as Partial<ErrorResponse> | null;
    throw new ApiError(err?.error ?? `HTTP ${res.status}`, res.status);
  }
  return json as T;
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
