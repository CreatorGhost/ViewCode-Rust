// `node --import ./test/harness/register.mjs`: lets the Worker's own sources load in node, where
// `cloudflare:workers` does not exist. Only that one specifier is redirected (to a stand-in base
// class); everything else resolves as usual.
import { register } from "node:module";

register("data:text/javascript," + encodeURIComponent(`
export async function resolve(specifier, context, next) {
  if (specifier === "cloudflare:workers") return { url: ${JSON.stringify(new URL("./workers-shim.mjs", import.meta.url).href)}, shortCircuit: true };
  return next(specifier, context);
}`));
