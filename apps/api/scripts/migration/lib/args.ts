/** Minimal argv parser: `--flag`, `--key value`, `--key=value`. Unknown options are an error. */
export interface ArgSpec {
  booleans: string[];
  strings: string[];
}

export function parseCli(argv: string[], spec: ArgSpec): { flags: Set<string>; values: Map<string, string> } {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const bools = new Set(spec.booleans);
  const strs = new Set(spec.strings);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) throw new Error(`Unexpected argument: ${a}`);
    const eq = a.indexOf('=');
    const key = eq > 0 ? a.slice(0, eq) : a;
    if (bools.has(key)) {
      if (eq > 0) throw new Error(`${key} does not take a value`);
      flags.add(key);
    } else if (strs.has(key)) {
      let v: string | undefined;
      if (eq > 0) v = a.slice(eq + 1);
      else {
        v = argv[i + 1];
        if (v === undefined || v.startsWith('--')) throw new Error(`Missing value for ${key}`);
        i++;
      }
      values.set(key, v);
    } else {
      throw new Error(`Unknown option ${key}`);
    }
  }
  return { flags, values };
}
