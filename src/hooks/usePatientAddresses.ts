"use client";

import { useCallback, useEffect, useState, useRef } from "react";

export interface SavedAddress {
  id: string;
  label: string;
  address: string;
  city: string;
  postalCode: string;
  isDefault: boolean;
}

export function usePatientAddresses(storeSlug: string, patientId: string | null) {
  const [addresses, setAddresses] = useState<SavedAddress[]>([]);
  const [loading, setLoading] = useState(false);

  const request = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    if (!patientId) {
      setAddresses([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const res = await fetch(`/api/${storeSlug}/patients/${patientId}/addresses`, {
        signal: controller.signal,
      });
      if (res.ok) {
        const data = await res.json();
        if (!controller.signal.aborted) setAddresses(data);
      } else if (!controller.signal.aborted) {
        setAddresses([]);
      }
    } catch {
      if (!controller.signal.aborted) setAddresses([]);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [storeSlug, patientId]);

  useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, [load]);

  return { addresses, loading, refresh: load };
}
