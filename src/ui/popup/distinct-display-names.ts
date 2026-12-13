// SPDX-License-Identifier: MPL-2.0

function comparisonName(name: string, locale: string): string {
  // Removing an invisible character or mapping case can expose a new canonical
  // equivalence (e U+034F U+0301, W U+030A): only a fixed point is a stable key.
  let key = name;
  let previous: string;
  do {
    previous = key;
    // \s also matches the invisible U+FEFF: drop ignorables first, but keep
    // tab and line breaks as spaces before dropping the remaining controls.
    // Turkish and Lithuanian case mappings differ between canonically equivalent
    // forms (I U+0301 and U+00CD), so only normalized text is lowercased.
    key = previous
      .normalize("NFKC")
      .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
      .replace(/\s/gu, " ")
      .replace(/\p{Cc}/gu, "")
      .replace(/ +/gu, " ")
      .trim()
      .normalize("NFKC")
      .toLocaleLowerCase(locale);
  } while (key !== previous);
  return key;
}

interface DisplayTarget {
  id: string;
  scope?: string;
  names: string[];
}

/** Resolve labels against the whole list, independently of filtering and API order. */
export function distinctDisplayNames(
  targets: DisplayTarget[],
  locale: string,
): ReadonlyMap<string, string> {
  const entries = targets.map(({ id, scope, names }) => {
    const name = names.find((candidate) => comparisonName(candidate, locale)) ?? "—";
    const keyFor = (value: string): string =>
      JSON.stringify([scope, comparisonName(value, locale)]);
    return { id, name, key: keyFor(name), keyFor };
  });
  const counts = new Map<string, number>();
  for (const { key } of entries) counts.set(key, (counts.get(key) ?? 0) + 1);

  // Reserve existing names too: a real "Laptop (1)" must not collide with a suffix.
  const reserved = new Set(entries.map(({ key }) => key));
  const nextNumbers = new Map<string, number>();
  const numbers = new Intl.NumberFormat(locale, { useGrouping: false });
  const result = new Map<string, string>();
  // IDs determine order internally only; API ordering must not exchange two targets.
  entries.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  for (const { id, name, key, keyFor } of entries) {
    let distinctName = name;
    if ((counts.get(key) ?? 0) > 1) {
      let number = nextNumbers.get(key) ?? 1;
      do {
        distinctName = `${name} (${numbers.format(number++)})`;
      } while (reserved.has(keyFor(distinctName)));
      nextNumbers.set(key, number);
      reserved.add(keyFor(distinctName));
    }
    result.set(id, distinctName);
  }
  return result;
}
