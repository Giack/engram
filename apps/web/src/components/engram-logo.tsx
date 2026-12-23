import { cn } from "@/lib/utils";

interface EngramMarkProps {
  className?: string;
  accentClassName?: string;
}

/**
 * Geometric 3-strata "E" memory mark with emerald synaptic node.
 */
export function EngramMark({
  className,
  accentClassName,
}: EngramMarkProps): React.ReactElement {
  return (
    <svg
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      className={cn("size-5 shrink-0", className)}
    >
      <rect
        x="5.5"
        y="6"
        width="3.5"
        height="20"
        rx="1.75"
        fill="currentColor"
      />
      <rect
        x="11.4"
        y="6"
        width="15.1"
        height="3.6"
        rx="1.8"
        fill="currentColor"
      />
      <rect
        x="11.4"
        y="14.2"
        width="8.6"
        height="3.6"
        rx="1.8"
        fill="currentColor"
      />
      <rect
        x="11.4"
        y="22.4"
        width="15.1"
        height="3.6"
        rx="1.8"
        fill="currentColor"
      />
      <circle
        cx="24.5"
        cy="16"
        r="2.1"
        className={cn("fill-emerald-500", accentClassName)}
      />
    </svg>
  );
}

export function EngramLogoBadge({
  className,
}: {
  className?: string;
}): React.ReactElement {
  return (
    <div
      className={cn(
        "flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground",
        className,
      )}
    >
      <EngramMark className="size-4.5" />
    </div>
  );
}
