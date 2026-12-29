/** Money is always integer kobo (bigint). Only this module converts to and from naira. */
const MAX_NAIRA = 1_000_000_000;

export function nairaToKobo(naira: number): bigint {
  if (!Number.isFinite(naira) || naira <= 0 || naira > MAX_NAIRA) {
    throw new RangeError("amount must be a positive number of naira");
  }
  const kobo = Math.round(naira * 100);
  if (Math.abs(naira * 100 - kobo) > 1e-6) throw new RangeError("amount has more than two decimals");
  return BigInt(kobo);
}

export function formatNaira(kobo: bigint): string {
  const abs = kobo < 0n ? -kobo : kobo;
  const naira = (abs / 100n).toLocaleString("en-NG");
  const rest = abs % 100n;
  return `${kobo < 0n ? "minus " : ""}${naira} naira${rest ? ` ${rest} kobo` : ""}`;
}

export const sumKobo = (amounts: bigint[]): bigint => amounts.reduce((a, b) => a + b, 0n);

/** Half of a balance, rounded down to the kobo. */
export const halfKobo = (kobo: bigint): bigint => kobo / 2n;
