/** Makes model text safe to speak: no markdown, at most two sentences. */
export function toSpeech(text: string): string {
  const plain = text
    .replace(/[*_`#>|]/g, "")
    .replace(/^\s*(?:[-•]|\d+\.)\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.split(/(?<=[.!?])\s+/).slice(0, 2).join(" ");
}

export interface Turn {
  say: string;
  /** Set when a confirmed reminder call should now be placed. */
  dial?: { reminderCallId: string; phone: string };
  /** Hang up after speaking. */
  end?: boolean;
}
