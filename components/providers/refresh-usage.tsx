"use client";

import { useActionState } from "react";
import { refreshUsage } from "@/app/providers/actions";
import { SubmitButton } from "@/components/buttons";
import { cn } from "@/lib/utils";

/**
 * "Refresh now" for a project's usage, with the outcome rendered beside it.
 *
 * This exists because the plain `<form action={refreshUsage}>` it replaces could not say
 * anything. A usage read has failure modes the user is the only one who can fix — a Supabase
 * project with no personal access token stored is the common one — and every one of them
 * re-rendered the same "No readings yet" card, which is a claim about history rather than a
 * report of what just happened. Pressing the button is the moment the reason is known, so it
 * is the moment to show it.
 */
export function RefreshUsage({
  projectId,
  label = "Refresh now",
  variant,
  align = "end",
}: {
  projectId: string;
  label?: string;
  variant?: "outline";
  align?: "start" | "end";
}) {
  const [state, action] = useActionState(refreshUsage, null);

  return (
    <div
      className={cn(
        "grid gap-1.5",
        align === "end" ? "justify-items-end" : "justify-items-start",
      )}
    >
      <form action={action}>
        <input type="hidden" name="project_id" value={projectId} />
        <SubmitButton size="sm" variant={variant} pending="Reading…">
          {label}
        </SubmitButton>
      </form>

      {/*
        An error is the actionable case, so it leads and uses `alert`. A notice is the quiet
        confirmation that a read happened, and uses `status` so it is announced without
        interrupting.
      */}
      {state?.error && (
        <p
          role="alert"
          className={cn(
            "text-destructive max-w-72 text-[0.8125rem] leading-snug",
            align === "end" && "text-right",
          )}
        >
          {state.error}
        </p>
      )}
      {state?.notice && !state.error && (
        <p
          role="status"
          className={cn(
            "text-muted-foreground max-w-72 text-[0.8125rem] leading-snug",
            align === "end" && "text-right",
          )}
        >
          {state.notice}
        </p>
      )}
    </div>
  );
}
