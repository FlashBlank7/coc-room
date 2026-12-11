import { forwardRef, type HTMLAttributes } from "react";
import { cn } from "../../lib/cn";

export const Card = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} className={cn("rounded-xl border border-zinc-800 bg-panel/95 text-ink shadow-xl shadow-black/20", className)} {...props} />
  ),
);
Card.displayName = "Card";
