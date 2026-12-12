"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import {
  card,
  cn,
  emptyState,
  linkButton,
  sectionTitle,
  statusBadgeClasses,
  tableHeader,
  tableRow,
  totalPill,
} from "@/lib/portalStyles";

interface InvoiceItem {
  adjustments?: { amount: number; reason: string }[];
  id: string;
  invoiceNumber: string;
  periodStart: string;
  periodEnd: string;
  totalAmount: number;
  status: string;
  lineItemCount: number;
  createdAt: string;
  generatedBy: string;
  driverName: string | null;
}

// Period dates are stored as UTC midnights; read in the browser's own time
// zone (Pacific) they showed a day early.
function formatPeriodDate(value: string) {
  return new Date(value).toLocaleDateString("en-US", { timeZone: "UTC" });
}

export default function InvoiceList({ invoices, storeSlug }: { invoices: InvoiceItem[]; storeSlug: string }) {
  const router = useRouter();
  const [error, setError] = useState("");
  const correct = async (id: string) => {
    const amount = window.prompt("Adjustment in dollars. Use a negative amount for a credit.");
    if (!amount) return;
    const reason = window.prompt("Reason for correction");
    if (!reason) return;
    try {
      const response = await fetch("/api/" + storeSlug + "/invoices/" + id + "/adjustments", {
        method: "POST",
        body: JSON.stringify({ amount: Number(amount), reason, requestKey: crypto.randomUUID() }),
      });
      if (!response.ok) throw Error();
      setError("");
      router.refresh();
    } catch {
      setError("Correction could not be confirmed. Refresh the invoice before trying again.");
    }
  };
  const downloadPdf = async (invoiceId: string) => {
    try {
      const res = await fetch(`/api/${storeSlug}/invoices/${invoiceId}/pdf`);
      if (res.ok && res.headers.get("content-type")?.includes("pdf")) {
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `invoice-${invoiceId}.pdf`;
        a.click();
        URL.revokeObjectURL(url);
        setError("");
      } else throw Error();
    } catch {
      setError("PDF download failed. Retry the existing invoice.");
    }
  };

  return (
    <div className={`${card} overflow-hidden`}>
      <div className="px-6 py-4 border-b border-hairline">
        <h2 className={sectionTitle}>Generated Invoices</h2>
      </div>
      {error && <p role="alert">{error}</p>}
      {invoices.length === 0 ? (
        <div className={cn(emptyState, "m-4")}>
          No invoices <span className="text-navy">generated</span> yet.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead className={tableHeader}>
              <tr>
                <th className="px-6 py-3">Invoice #</th>
                <th className="px-6 py-3">Driver</th>
                <th className="px-6 py-3">Period</th>
                <th className="px-6 py-3">Items</th>
                <th className="px-6 py-3">Total</th>
                <th className="px-6 py-3">Status</th>
                <th className="px-6 py-3">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-hairline">
              {invoices.map((inv) => (
                <tr key={inv.id} className={tableRow}>
                  <td className="px-6 py-4 text-sm font-semibold text-navy">{inv.invoiceNumber}</td>
                  <td className="px-6 py-4 text-sm text-ink">
                    {inv.driverName ?? <span className="text-muted">Unassigned</span>}
                  </td>
                  <td className="px-6 py-4 text-sm text-ink tabular-nums">
                    {formatPeriodDate(inv.periodStart)} – {formatPeriodDate(inv.periodEnd)}
                  </td>
                  <td className="px-6 py-4 text-sm text-ink tabular-nums">{inv.lineItemCount}</td>
                  <td className="px-6 py-4 text-sm">
                    <span className={totalPill.total}>${inv.totalAmount.toFixed(2)}</span>
                  </td>
                  <td className="px-6 py-4">
                    <span className={statusBadgeClasses(inv.status)}>{inv.status}</span>
                  </td>
                  <td className="px-6 py-4">
                    {inv.adjustments?.map((a, i) => (
                      <p key={i}>
                        {a.reason} · {a.amount.toFixed(2)}
                      </p>
                    ))}
                    {inv.status === "FINALIZED" && (
                      <button className="text-xs mr-3 underline" onClick={() => correct(inv.id)}>
                        Record correction
                      </button>
                    )}
                    <button onClick={() => downloadPdf(inv.id)} className={cn(linkButton, "text-xs")}>
                      Download PDF
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
