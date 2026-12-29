import type { ComponentChildren, JSX } from "preact";
import type { LucideIcon } from "lucide-preact";

export interface IconButtonProps {
  icon: LucideIcon;
  label: string;
  /** Tooltip; the label unless the caller needs other words. */
  title?: string;
  /** Keys that do the same, as the shortcut list writes them: `Ctrl+→`. */
  shortcut?: string;
  onClick?: () => void;
  pressed?: boolean;
  disabled?: boolean;
  className?: string;
  children?: ComponentChildren;
  type?: "button" | "submit";
}

/**
 * The tooltip and `aria-keyshortcuts` of a button, with its keys shown where it
 * has some.
 */
export function shortcutHint(
  title: string,
  keys: string | undefined,
): { title: string; "aria-keyshortcuts": string | undefined } {
  return {
    title: keys ? `${title} (${keys})` : title,
    "aria-keyshortcuts": keys
      ?.replace("Ctrl", "Control")
      .replace("←", "ArrowLeft")
      .replace("→", "ArrowRight"),
  };
}

export function IconButton({
  icon: Icon,
  label,
  title = label,
  shortcut,
  onClick,
  pressed,
  disabled = false,
  className = "",
  children,
  type = "button",
}: IconButtonProps): JSX.Element {
  return (
    <button
      className={`icon-button ${className}`.trim()}
      type={type}
      aria-label={label}
      {...shortcutHint(title, shortcut)}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon aria-hidden="true" size={18} strokeWidth={1.8} />
      {children}
    </button>
  );
}
