import type { HTMLAttributes } from "react";
import { cn } from "../../lib/cn.ts";

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  variant?: "chat" | "code" | "success" | "warning" | "danger" | "muted";
}

export function Badge({ className, variant = "muted", ...props }: BadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium tracking-wide",
        variant === "chat" && "bg-terracotta/15 text-terracotta border border-terracotta/30",
        variant === "code" && "bg-amber/15 text-amber border border-amber/30",
        variant === "success" && "bg-sage/15 text-sage border border-sage/30",
        variant === "warning" && "bg-amber/15 text-amber border border-amber/30",
        variant === "danger" && "bg-crimson/15 text-crimson border border-crimson/30",
        variant === "muted" && "bg-surface text-ink-muted border border-border",
        className,
      )}
      {...props}
    />
  );
}
