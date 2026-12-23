import type { ComponentChildren, JSX } from "preact";
import type { LucideIcon } from "lucide-preact";

export interface EmptyStateProps {
  icon: LucideIcon;
  title: string;
  description: string;
  action?: ComponentChildren;
  compact?: boolean;
  /** 1 when this state is the whole page. */
  headingLevel?: 1 | 2;
}

export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  compact = false,
  headingLevel = 2,
}: EmptyStateProps): JSX.Element {
  const Heading = `h${headingLevel}` as const;
  return (
    <section className={`empty-state ${compact ? "compact" : ""}`.trim()}>
      <span className="empty-icon">
        <Icon aria-hidden="true" size={compact ? 22 : 30} strokeWidth={1.6} />
      </span>
      {/* Focus target for RouteView. */}
      <Heading tabIndex={-1}>{title}</Heading>
      <p>{description}</p>
      {action ? <div className="empty-action">{action}</div> : null}
    </section>
  );
}
