import type { ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/cn.ts";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "secondary" | "ghost" | "outline" | "danger";
  size?: "sm" | "md" | "icon";
}

export function Button({
  className,
  variant = "secondary",
  size = "md",
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(
        "inline-flex items-center justify-center gap-1.5 rounded-lg font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-terracotta disabled:pointer-events-none disabled:opacity-45 cursor-pointer",
        variant === "primary" &&
          "bg-terracotta text-terracotta-fg hover:bg-terracotta-hover shadow-sm",
        variant === "secondary" &&
          "bg-surface text-ink border border-border hover:bg-surface-hover hover:border-border-strong",
        variant === "outline" &&
          "bg-transparent text-ink-muted border border-border hover:text-ink hover:bg-surface-hover",
        variant === "ghost" &&
          "bg-transparent text-ink-muted hover:text-ink hover:bg-surface-hover",
        variant === "danger" &&
          "bg-crimson/15 text-crimson border border-crimson/35 hover:bg-crimson/25",
        size === "sm" && "h-7 px-2.5 text-xs",
        size === "md" && "h-8 px-3 text-xs",
        size === "icon" && "h-8 w-8 p-0",
        className,
      )}
      {...props}
    />
  );
}
