/** Normalises to E.164. Local Nigerian numbers (0803...) become +234803... */
export function normalisePhone(input: string): string | null {
  const cleaned = input.replace(/[\s\-().]/g, "");
  if (/^0[789]\d{9}$/.test(cleaned)) return `+234${cleaned.slice(1)}`;
  if (/^234[789]\d{9}$/.test(cleaned)) return `+${cleaned}`;
  return /^\+[1-9]\d{7,14}$/.test(cleaned) ? cleaned : null;
}

export const maskPhone = (phone: string): string =>
  phone.length > 8 ? `${phone.slice(0, 4)}•••••${phone.slice(-4)}` : "•••••";

export const lastDigits = (phone: string): string => phone.slice(-4).split("").join(" ");
