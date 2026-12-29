import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export function hashPin(pin: string): string {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${scryptSync(pin, salt, 32).toString("hex")}`;
}

export function verifyPin(pin: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const expected = Buffer.from(hash, "hex");
  return timingSafeEqual(scryptSync(pin, Buffer.from(salt, "hex"), expected.length), expected);
}

const DIGIT_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

/** Accepts keypad digits or digits spoken as words. */
export function spokenDigits(text: string): string {
  return text
    .toLowerCase()
    .replace(/\boh\b/g, "zero")
    .replace(new RegExp(`\\b(${DIGIT_WORDS.join("|")})\\b`, "g"), (word) => String(DIGIT_WORDS.indexOf(word)))
    .replace(/\D/g, "");
}
