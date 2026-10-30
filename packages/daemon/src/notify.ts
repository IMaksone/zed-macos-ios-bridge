import type { BridgeHub } from "./bridges.js";

/**
 * ntfy push notifications (plan §3: MVP pushes via self-hosted ntfy in the
 * tailnet). Disabled unless ZOR_NTFY_URL is configured.
 */
export class Notifier {
  readonly enabled: boolean;

  constructor(
    private readonly url: string | undefined,
    private readonly topic: string,
  ) {
    this.enabled = typeof url === "string" && url.length > 0;
  }

  async push(
    title: string,
    body: string,
    opts: { tags?: string[]; priority?: string } = {},
  ): Promise<void> {
    if (!this.enabled || !this.url) return;
    try {
      const headers: Record<string, string> = { Title: title };
      if (opts.tags && opts.tags.length > 0) headers["Tags"] = opts.tags.join(",");
      if (opts.priority) headers["Priority"] = opts.priority;
      const res = await fetch(`${this.url.replace(/\/$/, "")}/${this.topic}`, {
        method: "POST",
        headers,
        body,
      });
      if (!res.ok) console.error(`[notify] ntfy responded ${res.status}`);
    } catch (err) {
      console.error(`[notify] push failed: ${String(err)}`);
    }
  }
}

/** Wire hub events → push notifications («ждёт разрешения», «ход завершён»). */
export function attachNotifications(hub: BridgeHub, notifier: Notifier): void {
  hub.onEvent((ev) => {
    if (ev.type === "permission/requested") {
      const title = hub.transcripts.get(ev.sessionId)?.title ?? ev.sessionId.slice(0, 16);
      void notifier.push("Требуется разрешение", `${title} — агент ждёт подтверждения`, {
        tags: ["warning"],
        priority: "high",
      });
      return;
    }
    if (ev.type === "session/status" && ev.status === "idle" && ev.turn) {
      const title = hub.transcripts.get(ev.sessionId)?.title ?? ev.sessionId.slice(0, 16);
      if (ev.turn.ok) {
        void notifier.push("Ход завершён", title, { tags: ["white_check_mark"] });
      } else {
        const reason = ev.turn.cancelled ? "отменён" : "ошибка";
        void notifier.push(
          `Ход ${reason}`,
          `${title}${ev.turn.error ? `: ${ev.turn.error}` : ""}`,
          {
            tags: ["x"],
            priority: "high",
          },
        );
      }
    }
  });
}
