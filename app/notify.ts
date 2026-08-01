// Notification dispatch. Severity is decided by the same economics that decide
// "worth buying" (design.md §5): waking a human is itself a costly action.
// Channels tonight: console + morning queue (stored). Telegram activates by
// itself when TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID land in .env (tomorrow AM).
import type { Notification, Store } from "./store.js";

export async function notify(
  store: Store,
  severity: "wake" | "morning",
  title: string,
  body: string,
  refs?: { incident_id?: string; approval_id?: string },
): Promise<Notification> {
  const n: Notification = {
    id: store.newId("ntf"),
    channel: severity === "wake" ? "console" : "morning_queue",
    severity,
    title,
    body,
    incident_id: refs?.incident_id,
    approval_id: refs?.approval_id,
    at_virtual: store.virtualHhmm(),
    sent_at_real: Date.now(),
  };
  store.state.notifications.push(n);
  const banner = severity === "wake" ? "🔔 WAKE THE HUMAN" : "🌅 morning queue";
  store.event("notify", `${banner} — ${title}`);

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID;
  if (severity === "wake" && token && chat) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chat, text: `${title}\n\n${body}` }),
      });
      if (res.ok) {
        n.channel = "telegram";
        store.event("notify", "pushed to Telegram");
      } else {
        store.event("notify", `Telegram push failed: HTTP ${res.status} (falling back to console)`);
      }
    } catch (e) {
      store.event("notify", `Telegram push failed: ${String(e)} (falling back to console)`);
    }
  }
  store.touch();
  return n;
}
