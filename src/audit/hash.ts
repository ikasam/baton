// Text hash used for delivery records and provenance matching (spec §1 L2). The text is
// trimmed first: a runtime appends a newline when it submits a prompt, a transcript may or may
// not keep it.

export async function textHash(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text.trim());
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
