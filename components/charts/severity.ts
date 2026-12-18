import {
  AlertTriangleIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleHelpIcon,
  type LucideIcon,
} from "lucide-react";
import type { Severity } from "@/lib/usage/severity";

/**
 * How a severity looks, in one table.
 *
 * Every surface that renders severity — the meter, the dashboard band, the chip in the
 * project table, the resource page — reads from here, so the four states look the same
 * everywhere and adding a fifth is one edit.
 *
 * **Severity never travels by colour alone.** Each row carries an icon and a word as well, so
 * the state survives greyscale, colour-vision deficiency and a screen reader. That rule
 * predates this file (Phase 4) and is why `word` is not optional.
 *
 * `track` is a lighter step of `fill`'s own ramp rather than one shared green track: the
 * meter's point is that state reads across the whole bar, and that only holds while the empty
 * part and the full part share a hue.
 */
export const SEVERITY_UI: Record<
  Severity,
  { fill: string; track: string; ink: string; bg: string; border: string; Icon: LucideIcon; word: string }
> = {
  ok: {
    fill: "bg-success",
    track: "bg-meter-track",
    ink: "text-success",
    bg: "bg-success/8",
    border: "border-success/30",
    Icon: CircleCheckIcon,
    word: "Healthy",
  },
  warning: {
    fill: "bg-warning",
    track: "bg-meter-track-warning",
    ink: "text-warning",
    bg: "bg-warning/8",
    border: "border-warning/35",
    Icon: AlertTriangleIcon,
    word: "Watch",
  },
  critical: {
    fill: "bg-destructive",
    track: "bg-meter-track-critical",
    ink: "text-destructive",
    bg: "bg-destructive/8",
    border: "border-destructive/35",
    Icon: CircleAlertIcon,
    word: "At risk",
  },
  unknown: {
    fill: "bg-muted-foreground/50",
    track: "bg-meter-track-unknown",
    ink: "text-muted-foreground",
    bg: "bg-muted/40",
    border: "border-border",
    Icon: CircleHelpIcon,
    word: "Unknown",
  },
};

/** The CSS colour a chart mark should paint with, for inline SVG fills and strokes. */
export const SEVERITY_VAR: Record<Severity, string> = {
  ok: "var(--success)",
  warning: "var(--warning)",
  critical: "var(--destructive)",
  unknown: "var(--muted-foreground)",
};
