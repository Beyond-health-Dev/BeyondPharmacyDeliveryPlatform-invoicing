"use client";

import { useVisiblePoll } from "@/hooks/useVisiblePoll";
import { useCallback, useEffect, useRef, useState } from "react";
import { useConfirm } from "@/components/ui/DialogsProvider";
import { Bell, X } from "lucide-react";
import { notificationMarker, notificationTitle } from "@/lib/statusTheme";

interface Notification {
  incidentKey?: string;
  ownerId?: string;
  owner?: string;
  revision?: number;
  action?: "return" | "withdraw" | "cancel";
  id: string;
  type: string;
  message: string;
  isRead: boolean;
  createdAt: string;
}

const timeFormat = new Intl.DateTimeFormat("en-CA", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "America/Vancouver",
});

export default function NotificationPanel({ storeSlug }: { storeSlug: string }) {
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [dismissError, setDismissError] = useState(false);
  const [pendingIds, setPendingIds] = useState(() => new Set<string>());
  const acknowledged = useRef(new Set<string>());
  const heading = useRef<HTMLHeadingElement>(null);
  const endpoint = "/api/" + storeSlug + "/notifications";

  const confirm = useConfirm();
  const [cursor, setCursor] = useState("");
  const [next, setNext] = useState("");
  const [total, setTotal] = useState(0);
  const latest = useRef<AbortController | null>(null);
  useEffect(() => () => latest.current?.abort(), [endpoint]);
  const fetchNotifications = useCallback(
    async (pollSignal?: AbortSignal) => {
      if (pollSignal && latest.current && !latest.current.signal.aborted) return;
      latest.current?.abort();
      const request = new AbortController();
      latest.current = request;
      const signal = pollSignal ? AbortSignal.any([pollSignal, request.signal]) : request.signal;
      try {
        const response = await fetch(endpoint + "?feed=1&before=" + encodeURIComponent(cursor), {
          cache: "no-store",
          signal,
        });
        if (!response.ok) throw new Error();
        const feed: { items: Notification[]; next: string | null; total: number } = await response.json();
        const items = feed.items;
        if (signal?.aborted) return;
        setNext(feed.next ?? "");
        setTotal(feed.total);
        setNotifications(
          items.map((item) => (acknowledged.current.has(item.id) ? { ...item, isRead: true } : item)),
        );
        setLoadState("ready");
      } catch {
        if (!signal.aborted) setLoadState("error");
        return false;
      } finally {
        if (latest.current === request) latest.current = null;
      }
    },
    [endpoint, cursor],
  );

  useVisiblePoll(fetchNotifications, 30000);

  async function act(row: Notification, action: string) {
    if (pendingIds.has(row.id)) return;
    if (
      action !== "claim" &&
      !(await confirm({
        message:
          row.message +
          " · " +
          (action === "cancel"
            ? "Cancel this unsent stop? Review any replacement in Orders."
            : action === "return"
              ? "Has the parcel been physically returned to the pharmacy? This records the return."
              : "Have you verified with Anchor that this stop is removed, delivery did not occur and the parcel is accounted for? This records your confirmation."),
      }))
    )
      return;
    setPendingIds((s) => new Set(s).add(row.id));
    setDismissError(false);
    try {
      const res = await fetch(endpoint + "/" + row.id, {
        method: "PATCH",
        body: JSON.stringify({ action, previousOwner: row.ownerId, confirmed: true, revision: row.revision }),
      });
      if (!res.ok) throw Error();
      await fetchNotifications();
    } catch {
      setDismissError(true);
    } finally {
      setPendingIds((s) => {
        const next = new Set(s);
        next.delete(row.id);
        return next;
      });
    }
  }
  async function markAsRead(id: string, trigger: HTMLButtonElement) {
    if (pendingIds.has(id)) return;
    setPendingIds((previous) => new Set(previous).add(id));
    setDismissError(false);
    try {
      const response = await fetch(endpoint + "/" + id, { method: "PATCH" });
      if (!response.ok) throw new Error();
      acknowledged.current.add(id);
      if (document.activeElement === trigger) heading.current?.focus({ preventScroll: true });
      setNotifications((previous) =>
        previous.map((item) => (item.id === id ? { ...item, isRead: true } : item)),
      );
    } catch {
      setDismissError(true);
    } finally {
      setPendingIds((previous) => {
        const next = new Set(previous);
        next.delete(id);
        return next;
      });
    }
  }

  const unreadCount = notifications.filter((item) => !item.isRead).length;

  return (
    <section
      className="delivery-panel delivery-activity"
      id="delivery-activity"
      aria-labelledby="delivery-activity-title"
      tabIndex={-1}
    >
      <div className="delivery-panel-heading">
        <h2 id="delivery-activity-title" ref={heading} tabIndex={-1}>
          <Bell size={19} strokeWidth={1.8} aria-hidden="true" /> Activity
        </h2>
        <span className={unreadCount > 0 ? "delivery-unread-count" : "sr-only"} aria-live="polite">
          {unreadCount > 0 ? unreadCount + " new" : "No new notifications"}
        </span>
      </div>
      {(total > 0 || cursor) && (
        <div className="flex gap-3 px-4 py-2 text-sm">
          <strong>{total} unresolved</strong>
          {cursor && <button onClick={() => setCursor("")}>Newest</button>}
          {next && <button onClick={() => setCursor(next)}>Older alerts</button>}
        </div>
      )}
      {loadState === "error" && (
        <div className="delivery-activity-message">
          <p role="status">Couldn’t load activity.</p>
          <button type="button" className="delivery-text-link" onClick={() => void fetchNotifications()}>
            Retry
          </button>
        </div>
      )}
      {dismissError && (
        <p className="delivery-activity-message" role="status">
          Couldn’t update Activity. Refresh and verify the latest status.
        </p>
      )}
      {loadState === "loading" && (
        <p className="delivery-activity-message" role="status">
          Loading activity…
        </p>
      )}
      {loadState === "ready" && notifications.length === 0 && (
        <p className="delivery-activity-message">No recent activity.</p>
      )}
      {notifications.length > 0 && (
        <ul className="delivery-activity-list" aria-label="Latest activity" tabIndex={0}>
          {notifications.map((notification) => {
            const title = notificationTitle(notification.type);
            const pending = pendingIds.has(notification.id);
            return (
              <li key={notification.id} className="delivery-activity-item" data-unread={!notification.isRead}>
                <span
                  className={"delivery-activity-dot " + notificationMarker(notification.type)}
                  aria-hidden="true"
                />
                <div>
                  <h3>
                    {title}
                    {!notification.isRead && <span className="sr-only"> (new)</span>}
                  </h3>
                  <p>{notification.message}</p>
                  {notification.incidentKey && (
                    <div className="flex flex-wrap gap-3 text-xs font-semibold">
                      <span>{notification.owner ? "Assigned to " + notification.owner : "Open"}</span>
                      <button disabled={pending} onClick={() => act(notification, "claim")}>
                        {notification.ownerId ? "Take over" : "Claim"}
                      </button>
                      {notification.action && (
                        <button disabled={pending} onClick={() => act(notification, notification.action!)}>
                          {notification.action === "return"
                            ? "Confirm return"
                            : notification.action === "cancel"
                              ? "Cancel unsent stop"
                              : "Confirm removal"}
                        </button>
                      )}
                    </div>
                  )}
                  <time dateTime={notification.createdAt}>
                    {timeFormat.format(new Date(notification.createdAt))}
                  </time>
                </div>
                {!notification.isRead && (
                  <button
                    type="button"
                    className="delivery-dismiss"
                    aria-disabled={pending}
                    aria-busy={pending}
                    onClick={(event) => void markAsRead(notification.id, event.currentTarget)}
                    title="Dismiss notification"
                    aria-label={"Dismiss notification: " + title}
                  >
                    <X size={15} aria-hidden="true" />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
