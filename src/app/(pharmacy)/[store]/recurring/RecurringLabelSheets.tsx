"use client";

import { useRouter } from "next/navigation";
import { useId, useMemo, useRef, useState, useSyncExternalStore, useTransition } from "react";
import Modal from "@/components/ui/Modal";
import { useConfirm } from "@/components/ui/DialogsProvider";
import { button, card, cn, emptyState, input, linkButton, mutedText, sectionTitle } from "@/lib/portalStyles";
import { BANNER_CLASSES, toneBadgeClasses } from "@/lib/statusTheme";
import {
  LABEL_SHEETS,
  WEEKDAY_SHEETS,
  compareLabelProfiles,
  countLabelSheetPeople,
  draftLabelSheetChange,
  draftLabelSheets,
  isLabelSheetChanged,
  isLabelSheetMoved,
  labelPageCount,
  labelSheetAssignments,
  labelSheetFileName,
  labelSheetForDays,
  labelSheetShortTitle,
  labelSheetTitle,
  matchesLabelSearch,
  resetDraftLabelSheets,
  toggleDraftLabelSheet,
  type LabelSheet,
  type LabelSheetDraft,
} from "@/lib/recurringLabels";

// What the card and its Rearrange panel need from each recurring profile.
interface LabelSheetOrder {
  revision?: string;
  id: string;
  patientName: string;
  deliveryAddress: string;
  deliveryCity: string;
  activeDays: number[];
  isActive: boolean;
  // The sheets staff chose; null = automatic, from the delivery days.
  labelSheets: LabelSheet[] | null;
}

// True once the page is running in the browser (false in the server HTML and
// while hydrating). Nothing ever changes it, so there is nothing to subscribe to.
const noSubscription = () => () => {};
function useHydrated() {
  return useSyncExternalStore(
    noSubscription,
    () => true,
    () => false,
  );
}

// Preset delivery labels on Avery 5160 sheets: one button for the daily
// deliveries (two or more days a week), one per weekday for everyone else,
// and a panel where staff move people between sheets. The counts come from
// the same rules the PDF route uses.
export default function RecurringLabelSheets({
  storeSlug,
  orders,
  defaultRearrangeOpen = false,
}: {
  storeSlug: string;
  orders: readonly LabelSheetOrder[];
  // Opens the Rearrange panel on load (the style guide's screen).
  defaultRearrangeOpen?: boolean;
}) {
  const router = useRouter();
  const titleId = useId();
  const dayGroupId = useId();
  const counts = useMemo(() => countLabelSheetPeople(orders), [orders]);
  // Moved or given an extra sheet: either way not just on their usual sheet.
  const rearrangedCount = useMemo(
    () => orders.filter((order) => order.isActive !== false && isLabelSheetMoved(order)).length,
    [orders],
  );
  const [pending, setPending] = useState<LabelSheet | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [rearranging, setRearranging] = useState(defaultRearrangeOpen);
  // After a save, until the page has the saved sheets: reopening the panel
  // before then would show the old ones.
  const [refreshing, startRefresh] = useTransition();
  // The panel is a dialog drawn into the page body, which the server HTML
  // never has: opened on load, it waits until the page has hydrated.
  const hydrated = useHydrated();

  const download = async (sheet: LabelSheet) => {
    setPending(sheet);
    setError("");
    setStatus("");
    try {
      const res = await fetch(`/api/${storeSlug}/recurring/labels?sheet=${sheet}`, {
        cache: "no-store",
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setError(body.error || "Couldn't make the label sheet. Please try again.");
        return;
      }
      // An expired session is redirected to the sign-in page, which comes
      // back as a normal page rather than a PDF.
      if (!res.headers.get("Content-Type")?.includes("application/pdf")) {
        setError("Your session may have expired. Reload the page and sign in again.");
        return;
      }
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = labelSheetFileName(storeSlug, sheet);
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatus(`${labelSheetTitle(sheet)} labels downloaded. Print at Actual size (100%).`);
    } catch {
      setError("Network error — the label sheet wasn't downloaded. Please try again.");
    } finally {
      setPending(null);
    }
  };

  const openRearrange = () => {
    if (refreshing) return;
    setError("");
    setStatus("");
    setRearranging(true);
  };

  const finishRearrange = ({ updated, missing }: SaveResult) => {
    setRearranging(false);
    startRefresh(() => router.refresh());
    if (missing > 0) {
      // Removed, deactivated, merged or left with no delivery days since the
      // panel opened. The refresh shows them as they are now.
      const notChanged = `${peopleCount(missing)} could not be changed because they were removed or changed since the panel was opened. The page has been refreshed.`;
      setError(
        updated > 0
          ? `Saved label changes for ${peopleCount(updated)}. ${notChanged}`
          : `No label changes were saved. ${notChanged}`,
      );
    } else {
      setStatus(`Saved label changes for ${peopleCount(updated)}.`);
    }
  };

  const sheetButton = (sheet: LabelSheet, tone: "primary" | "secondary", extra?: string) => {
    const people = counts[sheet];
    const pages = labelPageCount(people);
    return (
      <button
        key={sheet}
        type="button"
        onClick={() => download(sheet)}
        disabled={people === 0 || pending !== null}
        aria-busy={pending === sheet || undefined}
        className={cn(button(tone, "sm"), extra)}
      >
        {pending === sheet ? (
          "Preparing…"
        ) : (
          <>
            {labelSheetTitle(sheet)} <span className="tabular-nums">({people})</span>
            {pages > 1 && <span className="tabular-nums"> · {pages} sheets</span>}
          </>
        )}
      </button>
    );
  };

  return (
    <section aria-labelledby={titleId} className={card}>
      <div className="px-6 py-4 border-b border-hairline flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 id={titleId} className={sectionTitle}>
            Delivery Labels
          </h2>
          <p className={cn(mutedText, "mt-1")}>
            Avery 5160 · 30 per sheet · each person&apos;s labels repeat to fill the page. Print at Actual
            size (100%).
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-3">
          {/* aria-disabled, not disabled, so focus stays here after the panel closes. */}
          <button
            type="button"
            onClick={openRearrange}
            aria-disabled={refreshing || undefined}
            className={cn(button("secondary", "sm"), ARIA_DISABLED)}
          >
            Rearrange labels
          </button>
          {rearrangedCount > 0 && (
            <span className="text-xs text-muted tabular-nums">
              {peopleCount(rearrangedCount)} with label changes
            </span>
          )}
        </div>
      </div>
      <div className="px-6 py-4 space-y-4">
        {error && (
          <p role="alert" className={cn("rounded-row px-3 py-2 text-sm", BANNER_CLASSES.error)}>
            {error}
          </p>
        )}
        {status && (
          <p
            role="status"
            className="inline-block text-xs font-bold text-navy bg-mint px-2.5 py-1 rounded-full"
          >
            {status}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          {sheetButton("daily", "primary")}
          <span className="text-xs text-muted">
            People delivered two or more days a week, unless moved, plus anyone moved here
          </span>
        </div>
        <div>
          <p id={dayGroupId} className="mb-2 text-xs font-semibold text-muted">
            Day sheets: one day a week, plus anyone moved here
          </p>
          <div role="group" aria-labelledby={dayGroupId} className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {WEEKDAY_SHEETS.map((sheet) => sheetButton(sheet, "secondary", "w-full"))}
          </div>
        </div>
      </div>
      {rearranging && hydrated && (
        <RearrangeLabelsPanel
          storeSlug={storeSlug}
          orders={orders}
          onClose={() => setRearranging(false)}
          onSaved={finishRearrange}
        />
      )}
    </section>
  );
}

interface SaveResult {
  updated: number;
  missing: number;
}

// Dims a control that is aria-disabled rather than disabled (it keeps focus).
const ARIA_DISABLED = "aria-disabled:cursor-not-allowed aria-disabled:opacity-50";

function peopleCount(n: number) {
  return `${n} ${n === 1 ? "person" : "people"}`;
}

// Mounted only while open, so every opening starts with a clean draft.
function RearrangeLabelsPanel({
  storeSlug,
  orders,
  onClose,
  onSaved,
}: {
  storeSlug: string;
  orders: readonly LabelSheetOrder[];
  onClose: () => void;
  onSaved: (result: SaveResult) => void;
}) {
  const confirm = useConfirm();
  const idBase = useId();
  const titleId = useId();
  const introId = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  // Mounted when the panel opens. On a touch screen, focusing the search box
  // would open the keyboard over the list, so the panel itself takes focus.
  const [focusSearch] = useState(() => window.matchMedia("(pointer: fine)").matches);
  const [versions] = useState(() => Object.fromEntries(orders.map((o) => [o.id, o.revision])));
  const [draft, setDraft] = useState<LabelSheetDraft>(() => new Map());
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  // The row showing "Keep at least one sheet".
  const [hintFor, setHintFor] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  // Everyone who prints on a sheet, A to Z as the sheets list them. A profile
  // with no valid delivery days prints nowhere, so it has nothing to move.
  const people = useMemo(
    () =>
      orders
        .filter((order) => order.isActive !== false && labelSheetForDays(order.activeDays))
        .sort(compareLabelProfiles),
    [orders],
  );
  const shown = people.filter((person) => matchesLabelSearch(draft, person, query));
  const changes = draft.size;
  // Read out as the search narrows the list.
  const searchResult = !query.trim()
    ? ""
    : shown.length === 0
      ? `No one matches “${query.trim()}”.`
      : `${peopleCount(shown.length)} found.`;

  const pillId = (person: LabelSheetOrder, sheet: LabelSheet) => `${idBase}-${person.id}-${sheet}`;

  const requestClose = async () => {
    if (saving) return;
    if (
      changes > 0 &&
      !(await confirm({
        message: "Discard your label changes?",
        confirmLabel: "Discard changes",
        cancelLabel: "Keep editing",
        tone: "danger",
      }))
    ) {
      return;
    }
    onClose();
  };

  const toggleOpen = (id: string) => {
    if (saving) return;
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setHintFor(null);
  };

  const toggleSheet = (person: LabelSheetOrder, sheet: LabelSheet) => {
    if (saving) return;
    const next = toggleDraftLabelSheet(draft, person, sheet);
    if (!next) {
      setHintFor(person.id);
      return;
    }
    setHintFor(null);
    setDraft(next);
  };

  const reset = (person: LabelSheetOrder) => {
    if (saving) return;
    setDraft(resetDraftLabelSheets(draft, person));
    setHintFor(null);
    // The Reset link goes away; keep focus in the row, on the sheet the
    // person is back on.
    const automatic = labelSheetForDays(person.activeDays);
    if (automatic) document.getElementById(pillId(person, automatic))?.focus();
  };

  const save = async () => {
    if (saving || changes === 0) return;
    setSaving(true);
    setError("");
    try {
      const res = await fetch(`/api/${storeSlug}/recurring/labels/assignments`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ versions, assignments: labelSheetAssignments(draft) }),
      });
      const body = await res.json().catch(() => null);
      // Only the route's own reply counts: an expired session is redirected
      // to the sign-in page, which comes back as a normal page.
      if (res.status === 409) {
        setError(body.error);
        return;
      }
      if (res.status === 401 || (res.ok && body === null)) {
        setError("Your session may have expired. Reload the page and sign in again. Nothing was saved.");
        return;
      }
      // A request the route refused, or a reply that isn't the counts: the
      // route's reasons are technical, and a reload gives the panel fresh data.
      if (res.status < 500 && (!res.ok || typeof body?.updated !== "number")) {
        setError("Couldn't save the label changes. Reload the page and try again.");
        return;
      }
      if (!res.ok) {
        setError(
          typeof body?.error === "string" && body.error
            ? body.error
            : "Couldn't save the label changes. Please try again.",
        );
        return;
      }
      onSaved({ updated: body.updated, missing: typeof body.missing === "number" ? body.missing : 0 });
    } catch {
      setError("Network error — your label changes weren't saved. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      onClose={requestClose}
      dismissible={!saving}
      size="lg"
      labelledBy={titleId}
      describedBy={introId}
      initialFocusRef={focusSearch ? searchRef : undefined}
    >
      <div className="shrink-0 border-b border-hairline px-6 pb-4 pt-2 sm:pt-6">
        <h3 id={titleId} className={sectionTitle}>
          Rearrange labels
        </h3>
        <p id={introId} className={cn(mutedText, "mt-1")}>
          This only changes which label sheet a person prints on, not their delivery days. Everyone starts on
          Daily Deliveries if they are delivered two or more days a week, otherwise on the sheet for their one
          day.
        </p>
        <input
          ref={searchRef}
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            // Escape clears the search first, then closes the panel.
            if (e.key === "Escape" && query) {
              e.preventDefault();
              e.stopPropagation();
              setQuery("");
            }
          }}
          placeholder="Search by name, address, city or sheet…"
          aria-label="Search by name, address, city or sheet"
          className={cn(input, "mt-3")}
        />
        <p aria-live="polite" className="sr-only">
          {searchResult}
        </p>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {shown.length === 0 ? (
          <p className={cn(emptyState, "m-4")}>
            {people.length === 0 ? (
              "No recurring profiles print on a label sheet yet."
            ) : (
              <>
                No one matches <span className="text-navy">&ldquo;{query.trim()}&rdquo;</span>.
              </>
            )}
          </p>
        ) : (
          <ul className="divide-y divide-hairline">
            {shown.map((person) => (
              <RearrangeRow
                key={person.id}
                person={person}
                areaId={`${idBase}-${person.id}`}
                pillId={(sheet) => pillId(person, sheet)}
                sheets={draftLabelSheets(draft, person)}
                change={draftLabelSheetChange(draft, person)}
                changed={isLabelSheetChanged(draft, person.id)}
                busy={saving}
                expanded={expanded.has(person.id)}
                showHint={hintFor === person.id}
                onToggleOpen={() => toggleOpen(person.id)}
                onToggleSheet={(sheet) => toggleSheet(person, sheet)}
                onReset={() => reset(person)}
              />
            ))}
          </ul>
        )}
      </div>

      {error && (
        <p role="alert" className={cn("shrink-0 px-6 py-2 text-sm", BANNER_CLASSES.error)}>
          {error}
        </p>
      )}

      <div className="flex shrink-0 flex-wrap items-center justify-end gap-3 border-t border-hairline px-6 py-4">
        <button type="button" onClick={requestClose} disabled={saving} className={button("secondary")}>
          Cancel
        </button>
        {/* Stays focusable while saving, so keyboard focus isn't lost if it fails. */}
        <button
          type="button"
          onClick={save}
          disabled={changes === 0}
          aria-disabled={saving || undefined}
          aria-busy={saving || undefined}
          className={button("primary")}
        >
          {saving ? (
            "Saving…"
          ) : (
            <>
              Save changes <span className="tabular-nums">({changes})</span>
            </>
          )}
        </button>
      </div>
    </Modal>
  );
}

function RearrangeRow({
  person,
  areaId,
  pillId,
  sheets,
  change,
  changed,
  busy,
  expanded,
  showHint,
  onToggleOpen,
  onToggleSheet,
  onReset,
}: {
  person: LabelSheetOrder;
  areaId: string;
  pillId: (sheet: LabelSheet) => string;
  sheets: LabelSheet[];
  // Moved off their usual sheet, or given an extra one.
  change: "moved" | "extra" | null;
  changed: boolean;
  // A save is in flight: the controls look inactive (clicks are ignored).
  busy: boolean;
  expanded: boolean;
  showHint: boolean;
  onToggleOpen: () => void;
  onToggleSheet: (sheet: LabelSheet) => void;
  onReset: () => void;
}) {
  const days = person.activeDays.map((day) => labelSheetShortTitle(WEEKDAY_SHEETS[day])).join(", ");
  const usual = labelSheetForDays(person.activeDays);
  const nameId = `${areaId}-name`;
  const pillsLabelId = `${areaId}-pills`;

  return (
    <li className="px-6 py-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 break-words">
          <p id={nameId} className="font-semibold text-navy">
            {person.patientName}
          </p>
          <p className="text-sm text-muted">
            {person.deliveryAddress}, {person.deliveryCity}
          </p>
          <p className="text-xs text-muted">Delivers {days}</p>
          <p className="mt-2 flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-semibold text-muted">Labels:</span>
            {sheets.map((sheet) => (
              <span key={sheet} className={toneBadgeClasses("cream")}>
                {labelSheetTitle(sheet)}
              </span>
            ))}
            {change === "moved" && <span className={toneBadgeClasses("blue")}>Moved</span>}
            {change === "extra" && <span className={toneBadgeClasses("blue")}>Extra sheet</span>}
            {changed && <span className={toneBadgeClasses("butter")}>Not saved</span>}
          </p>
        </div>
        <button
          type="button"
          onClick={onToggleOpen}
          aria-expanded={expanded}
          aria-controls={areaId}
          aria-disabled={busy || undefined}
          aria-label={`Change label sheets for ${person.patientName}`}
          className={cn(button("secondary", "sm"), ARIA_DISABLED, "shrink-0")}
        >
          Change
        </button>
      </div>
      {expanded && (
        <div id={areaId} className="mt-3">
          <p id={pillsLabelId} className="mb-2 text-xs font-semibold text-muted">
            Print this person&apos;s labels on (tap to add or remove):
          </p>
          <div
            role="group"
            aria-labelledby={`${nameId} ${pillsLabelId}`}
            className="grid grid-cols-4 gap-1.5"
          >
            {LABEL_SHEETS.map((sheet) => (
              <button
                key={sheet}
                id={pillId(sheet)}
                type="button"
                onClick={() => onToggleSheet(sheet)}
                aria-pressed={sheets.includes(sheet)}
                aria-disabled={busy || undefined}
                aria-label={labelSheetTitle(sheet)}
                className={cn(
                  "selectable inline-flex min-w-0 items-center justify-center gap-1.5 rounded-full px-2 py-2 text-xs font-semibold active:scale-(--press-scale)",
                  ARIA_DISABLED,
                )}
              >
                <span className="select-dot" aria-hidden="true" />
                {labelSheetShortTitle(sheet)}
              </button>
            ))}
          </div>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <p aria-live="polite" className="text-xs font-semibold text-navy">
              {showHint ? "Keep at least one sheet" : ""}
            </p>
            {change && usual && (
              // The padding widens the tap area; the margin keeps the layout.
              <button
                type="button"
                onClick={onReset}
                aria-disabled={busy || undefined}
                aria-label={`Use delivery days (${labelSheetShortTitle(usual)}) for ${person.patientName}`}
                className={cn(linkButton, "-m-2 p-2 text-xs")}
              >
                Use delivery days ({labelSheetShortTitle(usual)})
              </button>
            )}
          </div>
        </div>
      )}
    </li>
  );
}
