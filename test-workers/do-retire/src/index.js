import { DurableObject } from "cloudflare:workers";

// Mirrors an idle-room cleanup: the alarm empties the object only when no socket is
// open, unless a forced expiry asks it to empty the object regardless.
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.instance = crypto.randomUUID();
    this.force = false;
  }

  async status() {
    return {
      instance: this.instance,
      value: (await this.ctx.storage.get("value")) ?? null,
      sockets: this.ctx.getWebSockets().length,
    };
  }

  async fetch(request) {
    const url = new URL(request.url);
    if ((request.headers.get("Upgrade") || "").toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (url.pathname.endsWith("/write")) {
      await this.ctx.storage.put("value", url.searchParams.get("value"));
    } else if (url.pathname.endsWith("/reset")) {
      await this.ctx.storage.deleteAll();
    } else if (url.pathname.endsWith("/expire")) {
      this.force = url.searchParams.has("force");
      await this.ctx.storage.setAlarm(Date.now() + 500);
    }
    return Response.json(await this.status());
  }

  async alarm() {
    if (this.force || this.ctx.getWebSockets().length === 0) await this.ctx.storage.deleteAll();
  }

  webSocketMessage(ws, message) {
    ws.send(message);
  }

  webSocketClose(ws, code, reason) {
    ws.close(code, reason);
  }
}

// Keeps its state in memory and clears storage once at construction.
export class MemoryCounter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.instance = crypto.randomUUID();
    this.hits = 0;
    ctx.blockConcurrencyWhile(() => ctx.storage.deleteAll());
  }

  async fetch() {
    this.hits += 1;
    return Response.json({ instance: this.instance, hits: this.hits });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const namespace = url.pathname.includes("/memory") ? env.MEMORY : env.ROOM;
    const stub = namespace.get(namespace.idFromName(url.searchParams.get("name") || "main"));
    return await stub.fetch(request);
  },
};
