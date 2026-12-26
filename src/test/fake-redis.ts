/**
 * In-memory stand-in for the few Redis commands the webhook path uses.
 * Expiry times are accepted and ignored.
 */
export function createFakeRedis() {
  const store = new Map<string, string>();

  return {
    store,
    async get(key: string): Promise<string | null> {
      return store.get(key) ?? null;
    },
    async set(
      key: string,
      value: string,
      _mode: "EX",
      _ttlSeconds: number,
      condition: "NX" | "XX",
    ): Promise<"OK" | null> {
      if (condition === "NX" ? store.has(key) : !store.has(key)) return null;
      store.set(key, value);
      return "OK";
    },
    // Two Lua scripts are used: the rate-limit counter and compare-and-delete.
    async eval(script: string, _keyCount: number, key: string, argument: string | number) {
      if (script.includes("INCR")) {
        const count = Number(store.get(key) ?? 0) + 1;
        store.set(key, String(count));
        return [count, Number(argument)];
      }
      if (store.get(key) !== argument) return 0;
      store.delete(key);
      return 1;
    },
  };
}
