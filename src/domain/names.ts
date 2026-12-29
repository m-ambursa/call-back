export function nameKey(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N} ]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** "Musa" matches "Musa" and "Musa Bello", so the caller is asked which one. */
export function matchByName<T extends { nameKey: string }>(spoken: string, customers: T[]): T[] {
  const wanted = nameKey(spoken).split(" ").filter(Boolean);
  if (wanted.length === 0) return [];
  return customers.filter((c) => {
    const have = c.nameKey.split(" ");
    return wanted.every((token) => have.includes(token));
  });
}
