/**
 * Decides what a spoken reply means after a read-back. Deliberately strict: only an
 * unmistakable yes can commit, and "yes but make it 150" is not one.
 */
export type Reply = "yes" | "no" | "repeat" | "filler" | "other";

const YES = [
  "yes", "yeah", "yep", "yes please", "yes o", "yes sir", "yes ma", "correct", "confirm",
  "confirmed", "that is correct", "that's correct", "that is right", "that's right",
  "yes correct", "yes that's correct", "yes that is correct", "yes that's right",
  "yes that is right", "yes save", "yes save it", "yes call", "yes call them",
  "yes please call", "save it",
];
const NO = [
  "no", "nope", "no o", "no thanks", "no thank you", "cancel", "cancel it", "stop",
  "don't save", "do not save", "don't save it", "don't call", "no don't", "wrong", "no cancel",
  "no cancel it",
];
const REPEAT = ["repeat", "repeat that", "say that again", "say again", "pardon", "come again", "what did you say"];
const FILLER = ["hmm", "uh", "um", "er", "hello", "what", "sorry"];

export function normaliseSpeech(text: string): string {
  return text
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/[^\p{L}\p{N}' ]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function classifyReply(text: string): Reply {
  const said = normaliseSpeech(text);
  // Keypad fallback for noisy lines: 1 is yes, 2 is no.
  if (said === "1") return "yes";
  if (said === "2") return "no";
  if (YES.includes(said)) return "yes";
  if (NO.includes(said)) return "no";
  if (REPEAT.includes(said)) return "repeat";
  if (said === "" || FILLER.includes(said)) return "filler";
  return "other";
}
