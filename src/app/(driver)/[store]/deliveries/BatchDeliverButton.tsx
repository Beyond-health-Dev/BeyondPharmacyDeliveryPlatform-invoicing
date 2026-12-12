"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import ConfirmModal from "@/components/ConfirmModal";
import { primaryButtonFull } from "@/lib/portalStyles";

export default function BatchDeliverButton({
  storeSlug,
  items,
}: {
  storeSlug: string;
  items: { id: string; revision?: number; patientName: string; deliveryAddress: string; status: string }[];
}) {
  const [review, setReview] = useState<typeof items>([]);
  const [confirmed, setConfirmed] = useState(false);
  const missing = review.some((d) => d.status === "ASSIGNED");
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [showModal, setShowModal] = useState(false);
  const [result, setResult] = useState<number | null>(null);

  const handleConfirm = async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`/api/${storeSlug}/orders/batch-deliver`, {
        method: "POST",
        body: JSON.stringify({
          items: review.map((d) => ({ id: d.id, revision: d.revision })),
          confirmPickup: confirmed,
        }),
        headers: { "Content-Type": "application/json" },
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error(data?.error || "Failed to batch deliver orders");
      }
      const data = await res.json();
      setResult(data.updated);
      setShowModal(false);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  // Keep the receipt mounted after refresh removes the last matching stop.
  if (!items.length && result === null && !showModal && !error) return null;
  return (
    <div className="mb-4">
      {error && <p className="mb-2 text-xs text-danger font-semibold">{error}</p>}
      {result !== null && (
        <p role="status" className="mb-2 text-xs text-navy font-semibold">
          {result} {result === 1 ? "order" : "orders"} marked as delivered.
        </p>
      )}
      {items.length > 500 ? (
        <p>Use search to review up to 500 deliveries at a time.</p>
      ) : (
        items.length > 0 && (
          <button
            onClick={() => {
              setResult(null);
              setReview(items);
              setConfirmed(false);
              setError("");
              setShowModal(true);
            }}
            className={primaryButtonFull}
          >
            Batch Deliver ({items.length})
          </button>
        )
      )}
      <ConfirmModal
        open={showModal}
        title={"Confirm " + review.length + " deliveries"}
        message={
          <>
            <ol>
              {review.map((d) => (
                <li key={d.id} className="py-2 border-b">
                  {d.patientName} · {d.deliveryAddress}{" "}
                  {d.status === "ASSIGNED" && <strong> · No pickup recorded</strong>}
                </li>
              ))}
            </ol>
            {missing && (
              <label className="block py-3">
                <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />{" "}
                I confirm I picked up the listed parcels without a pickup record.
              </label>
            )}
            {error && <p role="alert">{error}</p>}
          </>
        }
        confirmLabel="Complete listed deliveries"
        disabled={missing && !confirmed}
        onConfirm={handleConfirm}
        onCancel={() => setShowModal(false)}
        loading={loading}
      />
    </div>
  );
}
