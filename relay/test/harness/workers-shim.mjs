// What account.ts needs from `cloudflare:workers` when it runs in node (relay/test/harness/edge.ts).
export class DurableObject {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}
