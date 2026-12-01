// Google OAuth (installed-app loopback flow) and the handful of Docs/Drive REST calls we use.
// Refresh token lives in the macOS login Keychain; the OAuth client (not secret for desktop
// apps, but kept out of git anyway) in ~/.config/gvim/client_secret.json.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { DocsDocumentJson } from "../core/fromDocs.ts";
import type { DocsRequest } from "../core/plan.ts";

export const PORT = 7108;
const REDIRECT_URI = `http://127.0.0.1:${PORT}/oauth/callback`;
const SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/documents",
  "https://www.googleapis.com/auth/drive.metadata.readonly",
  // Posting comments (Drive comments.create). drive.file would only cover files gvim created.
  "https://www.googleapis.com/auth/drive",
];
const KEYCHAIN_SERVICE = "gvim-google";
const KEYCHAIN_ACCOUNT = "gvim";

type ClientConfig = { client_id: string; client_secret: string };
type StoredToken = { refresh_token: string; email: string | null };

function clientConfig(): ClientConfig {
  return JSON.parse(readFileSync(`${homedir()}/.config/gvim/client_secret.json`, "utf8"));
}

function readStored(): StoredToken | null {
  try {
    const out = execFileSync(
      "security",
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    return JSON.parse(out.trim());
  } catch {
    return null;
  }
}

function writeStored(token: StoredToken): void {
  execFileSync("security", [
    "add-generic-password",
    "-U",
    "-s",
    KEYCHAIN_SERVICE,
    "-a",
    KEYCHAIN_ACCOUNT,
    "-w",
    JSON.stringify(token),
  ]);
}

function clearStored(): void {
  try {
    execFileSync(
      "security",
      ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT],
      {
        stdio: "ignore",
      },
    );
  } catch {
    // nothing stored
  }
}

let stored: StoredToken | null = readStored();
let access: { token: string; expiresAt: number } | null = null;

export function authStatus(): { authed: boolean; email: string | null } {
  return { authed: stored !== null, email: stored?.email ?? null };
}

export function loginUrl(returnTo: string): string {
  const params = new URLSearchParams({
    client_id: clientConfig().client_id,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    state: returnTo,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

async function tokenRequest(body: Record<string, string>): Promise<Record<string, unknown>> {
  const { client_id, client_secret } = clientConfig();
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id, client_secret, ...body }),
  });
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok) throw new AuthError(`token endpoint: ${JSON.stringify(json)}`);
  return json;
}

export async function finishLogin(code: string): Promise<void> {
  const json = await tokenRequest({
    code,
    grant_type: "authorization_code",
    redirect_uri: REDIRECT_URI,
  });
  const refresh = json.refresh_token as string | undefined;
  if (!refresh) throw new AuthError("Google returned no refresh token");
  let email: string | null = null;
  const idToken = json.id_token as string | undefined;
  const payload = idToken?.split(".")[1];
  if (payload) email = JSON.parse(Buffer.from(payload, "base64url").toString()).email ?? null;
  stored = { refresh_token: refresh, email };
  writeStored(stored);
  access = {
    token: json.access_token as string,
    expiresAt: Date.now() + ((json.expires_in as number) - 60) * 1000,
  };
}

export class AuthError extends Error {}

async function accessToken(): Promise<string> {
  if (access && access.expiresAt > Date.now()) return access.token;
  if (!stored) throw new AuthError("not signed in");
  try {
    const json = await tokenRequest({
      refresh_token: stored.refresh_token,
      grant_type: "refresh_token",
    });
    access = {
      token: json.access_token as string,
      expiresAt: Date.now() + ((json.expires_in as number) - 60) * 1000,
    };
    return access.token;
  } catch (err) {
    // invalid_grant = revoked/expired refresh token: forget it so the UI offers sign-in.
    if (String(err).includes("invalid_grant")) {
      stored = null;
      clearStored();
    }
    throw err;
  }
}

export class GoogleApiError extends Error {
  status: number;
  body: string;
  constructor(status: number, body: string) {
    super(`Google API ${status}: ${body.slice(0, 500)}`);
    this.status = status;
    this.body = body;
  }
}

async function call(url: string, init: RequestInit = {}): Promise<unknown> {
  const token = await accessToken();
  const res = await fetch(url, {
    ...init,
    headers: {
      ...init.headers,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
  });
  const text = await res.text();
  if (!res.ok) throw new GoogleApiError(res.status, text);
  return JSON.parse(text);
}

const DOCS = "https://docs.googleapis.com/v1/documents";

export function getDocument(docId: string): Promise<DocsDocumentJson> {
  return call(
    `${DOCS}/${docId}?includeTabsContent=true&suggestionsViewMode=SUGGESTIONS_INLINE`,
  ) as Promise<DocsDocumentJson>;
}

export async function getRevisionId(docId: string): Promise<string> {
  const json = (await call(`${DOCS}/${docId}?fields=revisionId`)) as { revisionId: string };
  return json.revisionId;
}

export async function batchUpdate(
  docId: string,
  requests: DocsRequest[],
  requiredRevisionId: string,
): Promise<string> {
  return (await batchUpdateWithReplies(docId, requests, requiredRevisionId)).revisionId;
}

export async function batchUpdateWithReplies(
  docId: string,
  requests: DocsRequest[],
  requiredRevisionId: string,
): Promise<{ revisionId: string; replies: Record<string, { footnoteId?: string }>[] }> {
  const json = (await call(`${DOCS}/${docId}:batchUpdate`, {
    method: "POST",
    body: JSON.stringify({ requests, writeControl: { requiredRevisionId } }),
  })) as {
    writeControl: { requiredRevisionId: string };
    replies?: Record<string, { footnoteId?: string }>[];
  };
  return { revisionId: json.writeControl.requiredRevisionId, replies: json.replies ?? [] };
}

// The Drive API can't anchor a comment to text in a Google Doc: Docs shows it in the comments
// panel, unattached. `quote` shows as the grey quoted snippet on the comment card.
export async function createComment(
  docId: string,
  content: string,
  quote?: string,
): Promise<string> {
  const body: Record<string, unknown> = { content };
  if (quote) body.quotedFileContent = { mimeType: "text/plain", value: quote };
  const json = (await call(
    `https://www.googleapis.com/drive/v3/files/${docId}/comments?fields=id&supportsAllDrives=true`,
    { method: "POST", body: JSON.stringify(body) },
  )) as { id: string };
  return json.id;
}

export async function lastModifyingUser(docId: string): Promise<string | null> {
  try {
    const json = (await call(
      `https://www.googleapis.com/drive/v3/files/${docId}?fields=lastModifyingUser(displayName,me)&supportsAllDrives=true`,
    )) as { lastModifyingUser?: { displayName?: string; me?: boolean } };
    const user = json.lastModifyingUser;
    if (!user) return null;
    return user.me ? "you (elsewhere)" : (user.displayName ?? null);
  } catch {
    return null;
  }
}

export function isStaleRevision(err: unknown): boolean {
  return err instanceof GoogleApiError && err.status === 400 && /revision/i.test(err.body);
}

export function isRateLimited(err: unknown): boolean {
  return err instanceof GoogleApiError && err.status === 429;
}
