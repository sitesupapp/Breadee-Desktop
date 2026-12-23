// One table on the Service Floor Map — the approved Option-D visual language.
//
// 1.0.44 (owner decision): FREE is green, OCCUPIED is red with a currency-neutral
//   receipt marker and elapsed time, CHECK BILL is orange and says so — never the
//   bill TOTAL (the panel is the detail surface). SELECTED: an independent navy ring that composes on top of
//   any status without repainting it; keyboard FOCUS is a lighter navy ring, so
//   focus and selection stay visually distinct.
//
// NEVER COLOUR ALONE: every state also carries a word and/or glyph, so it
// survives a monochrome screen and a colour-blind operator.
//
// Positioned in LOGICAL units inside the scaled plane; the shape is a border
// radius derived from the node's own size, so a circle stays a circle at any
// zoom. An unknown/future shape degrades to a safe rounded rectangle.

import { cn } from "@/components/ui";
import { Glyph } from "@/components/Glyph";
import { shapeLabel, shapeRadiusFraction, type FloorNodeModel } from "@/lib/pos/floorStatus";
import type { DensityLevel } from "@/lib/pos/floorGeometry";

/** Fraction of the shorter side reserved as the minimum tap surface. */
export function nodeTapSizePx(model: FloorNodeModel, scale: number): number {
  return Math.min(model.element.w, model.element.h) * scale;
}

export function FloorTableNode({
  model,
  selected,
  focused,
  density,
  onSelect,
}: {
  model: FloorNodeModel;
  selected: boolean;
  focused: boolean;
  density: DensityLevel;
  onSelect: (id: string) => void;
}) {
  const { element, state } = model;
  const radius = Math.min(element.w, element.h) * shapeRadiusFraction(element.shape);

  // Status treatment, from the fixed `floor` tokens the List and Open Tables also use.
  const open = state === "active_bill" || state === "occupied" || state === "mixed_currency";
  const surface =
    model.missing
      ? "border-line bg-slate-100 text-sub"
      : open
        ? "border-floor-occupied-border bg-floor-occupied text-floor-occupied-ink"
        : state === "check_bill"
          ? "border-floor-check-border bg-floor-check text-floor-check-ink"
          : state === "reserved"
            ? "border-sky-300 bg-sky-50 text-ink"
            : state === "available"
              ? "border-floor-free-border bg-floor-free text-floor-free-ink"
              : "border-line bg-white text-ink";
  const stateWord = {
    available: "free",
    occupied: "occupied",
    active_bill: "occupied",
    check_bill: "check bill",
    mixed_currency: "occupied, mixed currency",
    reserved: "reserved",
    unknown: "state unknown",
  }[state];

  const showSecondary = density !== "far";
  const nameSize = density === "close" ? "text-base" : density === "far" ? "text-[13px]" : "text-sm";

  // Labels stay upright even when the table is rotated: the shape rotates, the
  // content counter-rotates.
  const rotate = element.rotation ? `rotate(${element.rotation}deg)` : undefined;
  const counterRotate = element.rotation ? `rotate(${-element.rotation}deg)` : undefined;

  const ariaLabel = [
    model.name,
    model.missing ? "unavailable" : stateWord,
    model.mergedSources.length > 0 ? `merged with ${model.mergedSources.join(", ")}` : null,
    model.seats != null ? `${model.seats} seats` : null,
    model.elapsedLabel ? `open ${model.elapsedLabel}` : null,
    shapeLabel(element.shape),
  ]
    .filter(Boolean)
    .join(", ");

  const common = "absolute box-border border-2 shadow-sm transition-[box-shadow,transform] overflow-hidden";
  const positioned = {
    left: element.x,
    top: element.y,
    width: element.w,
    height: element.h,
    borderRadius: radius,
    transform: rotate,
    transformOrigin: "center center",
  } as const;

  const ring = selected
    ? "ring-2 ring-floor-select ring-offset-2 ring-offset-canvas"
    : focused
      ? "ring-2 ring-floor-select/45"
      : "";

  const body = (
    <span
      className="flex h-full w-full flex-col items-center justify-center gap-0.5 px-1 text-center leading-tight"
      style={{ transform: counterRotate }}
    >
      <span className={cn("max-w-full truncate font-extrabold", nameSize)}>{model.name}</span>
      {showSecondary && !model.missing && (
        <span className="flex items-center justify-center gap-1 text-[11px] font-semibold opacity-80">
          {state === "check_bill" ? (
            <>
              <Glyph name="print" size={12} />
              <span className="truncate">Check Bill</span>
            </>
          ) : state === "mixed_currency" ? (
            <>
              <Glyph name="info" size={12} />
              <span className="truncate">Mixed</span>
            </>
          ) : open ? (
            <>
              {/* Currency-neutral receipt marker — never a "$" and never the total. */}
              <Glyph name="pay" size={12} />
              {model.elapsedLabel ? <span className="tabular-nums">{model.elapsedLabel}</span> : <span>Open</span>}
            </>
          ) : model.seats != null ? (
            <>
              <Glyph name="seats" size={12} />
              <span className="tabular-nums">{model.seats}</span>
            </>
          ) : null}
        </span>
      )}
      {/* 1.0.31 — merged-state: this table's bill absorbed the listed source tables.
          Data-driven from merge provenance; never a hard-coded number. */}
      {showSecondary && !model.missing && model.mergedSources.length > 0 && (
        <span
          className="max-w-full truncate text-[10px] font-bold"
          title={`Merged with ${model.mergedSources.join(", ")}`}
        >
          +{model.mergedSources.join(" +")}
        </span>
      )}
      {showSecondary && model.missing && (
        <span className="text-[10px] font-semibold uppercase tracking-wide">Unavailable</span>
      )}
    </span>
  );

  // A placement whose table left the map is shown but not interactive: there is
  // nothing to open, and tapping it must not select a table that no longer exists.
  if (model.missing) {
    return (
      <div className={cn(common, surface, "opacity-70")} style={positioned} data-floor-table-id={model.tableId} aria-hidden>
        {body}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onSelect(model.tableId)}
      aria-pressed={selected}
      aria-label={ariaLabel}
      data-floor-table-id={model.tableId}
      className={cn(common, surface, ring, "cursor-pointer focus-visible:outline-none")}
      style={positioned}
    >
      {body}
    </button>
  );
}
