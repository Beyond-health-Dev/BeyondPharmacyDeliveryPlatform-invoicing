"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export interface Patient {
  id: string;
  name: string;
  phone: string | null;
  address: string;
  city: string;
  postalCode: string;
  matchedAddressId?: string | null;
  matchedAddress?: {
    id: string;
    label: string;
    address: string;
    city: string;
    postalCode: string;
    isDefault: boolean;
  } | null;
}

export function usePatientSearch(storeSlug: string) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Patient[]>([]);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<Patient | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const active = useRef<AbortController | null>(null);
  const run = useCallback(
    async (q: string) => {
      if (q.length < 2) {
        setResults([]);
        return;
      }
      const controller = new AbortController();
      active.current = controller;
      setLoading(true);
      try {
        const res = await fetch(`/api/${storeSlug}/patients?search=${encodeURIComponent(q)}`, {
          signal: controller.signal,
        });
        if (res.ok) {
          const data = await res.json();
          if (!controller.signal.aborted) setResults(data);
        }
      } catch {
        if (!controller.signal.aborted) setResults([]);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    },
    [storeSlug],
  );

  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    active.current?.abort();
    if (selected) return;
    const q = query;
    debounceRef.current = setTimeout(() => run(q), 300);
    return () => {
      active.current?.abort();
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [query, selected, run]);

  const selectPatient = useCallback((p: Patient) => {
    active.current?.abort();
    setLoading(false);
    setSelected(p);
    setQuery(p.name);
    setResults([]);
  }, []);

  const clearPatient = useCallback(() => {
    active.current?.abort();
    setLoading(false);
    setSelected(null);
    setQuery("");
    setResults([]);
  }, []);

  const changeQuery = useCallback((q: string) => {
    active.current?.abort();
    setLoading(false);
    setResults([]);
    setQuery(q);
  }, []);
  return { query, setQuery: changeQuery, results, loading, selected, selectPatient, clearPatient };
}
