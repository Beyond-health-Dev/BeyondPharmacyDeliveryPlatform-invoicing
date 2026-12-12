"use client";

import { useRouter } from "next/navigation";
import { useState, useEffect } from "react";
import { useConfirm } from "@/components/ui/DialogsProvider";
import { useToast } from "@/components/ui/ToastProvider";
import { cn, dangerLinkButton, input } from "@/lib/portalStyles";

const COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24 hours

interface OrderActionsProps {
  revision: number;
  isInvoiced?: boolean;
  held?: boolean;
  orderId: string;
  currentStatus: string;
  currentDriverId: string | null;
  cancelledAt: string | null;
  storeSlug: string;
  drivers: { id: string; name: string }[];
}

export default function OrderActions({
  orderId,
  revision,
  isInvoiced,
  held,
  currentStatus,
  currentDriverId,
  cancelledAt,
  storeSlug,
  drivers,
}: OrderActionsProps) {
  const router = useRouter();
  const confirm = useConfirm();
  const [nextDriverId, setNextDriverId] = useState(
    () => drivers.find((d) => d.id === currentDriverId)?.id ?? "",
  );
  const toast = useToast();
  const [loading, setLoading] = useState(false);
  const [remaining, setRemaining] = useState("");
  const [canPurge, setCanPurge] = useState(false);

  // Countdown timer for cancelled orders
  useEffect(() => {
    if (currentStatus !== "CANCELLED" || !cancelledAt) return;

    const update = () => {
      const elapsed = Date.now() - new Date(cancelledAt).getTime();
      if (elapsed >= COOLDOWN_MS) {
        setCanPurge(true);
        setRemaining("");
        return false; // stop interval
      }
      const left = COOLDOWN_MS - elapsed;
      const h = Math.floor(left / (1000 * 60 * 60));
      const m = Math.floor((left % (1000 * 60 * 60)) / (1000 * 60));
      setRemaining(`${h}h ${m}m`);
      setCanPurge(false);
      return true; // keep interval
    };

    if (!update()) return;
    const interval = setInterval(() => {
      if (!update()) clearInterval(interval);
    }, 60_000); // update every minute
    return () => clearInterval(interval);
  }, [currentStatus, cancelledAt]);

  const updateOrder = async (data: Record<string, string | boolean | number>): Promise<void> => {
    setLoading(true);
    try {
      const res = await fetch(`/api/${storeSlug}/orders/${orderId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...data, revision }),
      });
      setLoading(false);

      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (data.restart && typeof body.reviewPrice === "number" && data.reviewPrice === undefined) {
          if (
            await confirm({
              message:
                "The current zone price is $" +
                body.reviewPrice.toFixed(2) +
                ". Create the new attempt at this price?",
            })
          )
            await updateOrder({ ...data, reviewPrice: body.reviewPrice });
          return;
        }
        toast.error(body.error || "Failed to update order");
      }

      router.refresh();
    } catch {
      toast.error("Unable to confirm the change. Refresh Orders before retrying.");
    } finally {
      setLoading(false);
    }
  };

  const deleteOrder = async () => {
    if (
      currentStatus !== "CANCELLED" &&
      !(await confirm({ message: "Cancel this delivery and remove it from the driver queue?" }))
    )
      return;
    if (
      currentStatus === "CANCELLED" &&
      canPurge &&
      !(await confirm({
        message: "This will permanently delete the order. This action cannot be undone. Continue?",
        tone: "danger",
      }))
    ) {
      return;
    }

    setLoading(true);
    try {
      const res = await fetch(`/api/${storeSlug}/orders/${orderId}`, {
        method: "DELETE",
        headers: { "If-Match": String(revision) },
      });
      setLoading(false);

      if (!res.ok) {
        const data = await res.json();
        toast.error(data.error || "Failed to delete order");
      }

      router.refresh();
    } catch {
      toast.error("Unable to confirm the change. Refresh Orders before retrying.");
    } finally {
      setLoading(false);
    }
  };

  if (held) return <span>Hold · review in Recurring</span>;
  if (currentStatus === "FAILED") {
    if (!isInvoiced)
      return <span className="text-xs text-muted">Unbilled attempt · retry from driver queue</span>;
    const nextDriver = drivers.find((d) => d.id === nextDriverId);
    return (
      <div className="flex gap-2 items-center">
        <select
          className={cn(input, "max-w-36 text-xs")}
          aria-label="Driver for new attempt"
          disabled={loading}
          value={nextDriver?.id ?? ""}
          onChange={(e) => setNextDriverId(e.target.value)}
        >
          <option value="">Select driver</option>
          {drivers.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </select>
        <button
          disabled={loading || !nextDriver}
          onClick={async () => {
            if (
              nextDriver &&
              (await confirm({
                message:
                  "Create a new billable attempt for today with " +
                  nextDriver.name +
                  "? The original invoice will remain unchanged.",
              }))
            )
              await updateOrder({ status: "ASSIGNED", assignedDriverId: nextDriver.id, restart: true });
          }}
        >
          New attempt
        </button>
      </div>
    );
  }
  // Cancelled order — show countdown or permanent delete button
  if (currentStatus === "CANCELLED") {
    return (
      <div className="flex items-center space-x-2">
        {canPurge ? (
          <button
            onClick={deleteOrder}
            disabled={loading}
            className="text-xs rounded-full border border-hairline bg-blush px-2.5 py-1 font-bold text-danger transition duration-(--hover-ms) hover:bg-blush-hover active:scale-(--press-scale) disabled:opacity-50"
          >
            {loading ? "Deleting..." : "Permanent Delete"}
          </button>
        ) : (
          <span className="text-xs text-muted">Delete in {remaining}</span>
        )}
      </div>
    );
  }

  // No actions for in-progress or completed orders
  if (currentStatus === "DELIVERED" || currentStatus === "PICKED_UP" || currentStatus === "IN_TRANSIT") {
    return null;
  }

  return (
    <div className="flex items-center space-x-2">
      {["PENDING", "ASSIGNED"].includes(currentStatus) && (
        <select
          className={`${input} text-xs py-1`}
          value={currentDriverId || ""}
          disabled={loading}
          onChange={(e) => {
            if (e.target.value) {
              updateOrder({
                assignedDriverId: e.target.value,
                status: "ASSIGNED",
              });
            }
          }}
        >
          <option value="">Assign Driver</option>
          {drivers.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </select>
      )}
      <button onClick={deleteOrder} disabled={loading} className={cn(dangerLinkButton, "text-xs")}>
        Cancel delivery
      </button>
    </div>
  );
}
