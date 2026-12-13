// Pairing this computer with Legion by code, and remembering it.
//
// The admin gets a 6-character code in Jira (Legion → Connect a machine). The
// Bridge sends it to Legion Cloud once and gets back its own credential, which
// is saved on this computer (readable only by its user). Later starts use the
// saved credential; nobody copies a secret by hand.

import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** Legion Cloud, unless the setup or LEGION_CLOUD_URL says otherwise. */
export const DEFAULT_CLOUD_URL = "https://legion-a1bce9.eastasia.cloudapp.azure.com";

export type SavedCredential = { cloudUrl: string; credential: string; name: string; pairedAt: string };

/** Swaps a pairing code for this Bridge's credential. Throws with Legion's own explanation. */
export async function pairWithCode(
  cloudUrl: string,
  code: string,
  name?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ credential: string; name: string }> {
  let response: Response;
  try {
    response = await fetchImpl(`${cloudUrl.replace(/\/+$/, "")}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, ...(name ? { name } : {}) }),
    });
  } catch (error) {
    throw new Error(`Couldn't reach Legion at ${cloudUrl}: ${(error as Error).message}`);
  }
  const body = (await response.json().catch(() => ({}))) as { credential?: unknown; name?: unknown; error?: unknown };
  if (!response.ok || typeof body.credential !== "string")
    throw new Error(typeof body.error === "string" ? body.error : `Legion answered ${response.status}.`);
  return { credential: body.credential, name: typeof body.name === "string" ? body.name : (name ?? "Bridge") };
}

export async function loadCredential(path: string): Promise<SavedCredential | undefined> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as Partial<SavedCredential>;
    return typeof value.credential === "string" && typeof value.cloudUrl === "string" ? (value as SavedCredential) : undefined;
  } catch {
    return undefined;
  }
}

export async function saveCredential(path: string, saved: SavedCredential): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(saved, null, 2) + "\n", { mode: 0o600 });
  await chmod(path, 0o600).catch(() => {}); // Windows keeps its own file permissions
}
