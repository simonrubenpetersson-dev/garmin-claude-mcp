// Lets plain Node load the worker's treadmill API: *.html as text, extensionless imports, an in-memory KV and a fake intervals.icu.
import { registerHooks } from "node:module";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith(".") && ctx.parentURL && !/\.\w+$/.test(spec)) {
      const u = new URL(spec + ".ts", ctx.parentURL);
      if (existsSync(u)) return { url: u.href, shortCircuit: true };
    }
    return next(spec, ctx);
  },
  load(url, ctx, next) {
    if (url.endsWith(".html")) return { format: "module", shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(fileURLToPath(url), "utf8"))}` };
    return next(url, ctx);
  },
});

export function fakeKv() {
  const m = new Map<string, string>();
  return {
    m,
    put: async (k: string, v: string) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
    get: async (k: string | string[], type?: string) => {
      const one = (x: string) => { const v = m.get(x); return v == null ? null : type === "json" ? JSON.parse(v) : v; };
      if (!Array.isArray(k)) return one(k);
      if (k.length > 100) throw new Error("KV bulk get takes at most 100 keys");
      return new Map(k.map((x) => [x, one(x)]));
    },
    // small pages, so paging is exercised
    list: async ({ prefix, cursor }: { prefix: string; cursor?: string }) => {
      const all = [...m.keys()].filter((k) => k.startsWith(prefix)).sort(), at = Number(cursor ?? 0), end = at + 3;
      return { keys: all.slice(at, end).map((name) => ({ name })), list_complete: end >= all.length, cursor: String(end) };
    },
  };
}

/** Answers intervals.icu calls from `data` (key = last part of the path); a missing key gives a 500. */
export function fakeIcu(data: Record<string, any>) {
  globalThis.fetch = (async (url: any) => {
    const name = new URL(String(url)).pathname.split("/").pop()!;
    return name in data ? new Response(JSON.stringify(data[name])) : new Response("down", { status: 500 });
  }) as any;
}
