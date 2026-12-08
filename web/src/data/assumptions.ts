/**
 * `shared/assumptions.json` in the browser (CLAUDE.md rule 4). Mirrors the pipeline's `config.A()`:
 * throws if the key is missing or its value is still null (unsourced TO_VERIFY), so nothing runs on a guess.
 */
import raw from "../../../shared/assumptions.json";

type Entry = { value: unknown; unit?: string; source?: string };
const table = raw as unknown as Record<string, Entry>;

export function A<T = number>(key: string): T {
  const e = table[key];
  if (!e || key.startsWith("_"))
    throw new Error(`assumption '${key}' not in shared/assumptions.json`);
  if (e.value === null || e.value === undefined)
    throw new Error(`assumption '${key}' is not set yet (${e.source ?? ""})`);
  return e.value as T;
}

/** Keys starting with `prefix`, sorted (e.g. every `losses.*` entry; the same order as the pipeline). */
export function keysWithPrefix(prefix: string): string[] {
  return Object.keys(table)
    .filter((k) => k.startsWith(prefix))
    .sort();
}
